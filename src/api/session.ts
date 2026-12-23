// src/api/session.ts
import { Env } from "../types";
import { getSession } from "../auth/middleware";
import { verifyJWT } from "../auth/jwt";
import {
  AssetBindMode,
  AssetDescriptor,
  CommitNode,
  InstantiatedDAG,
  MediaArtifact,
  Modality,
  PerceptualCacheEntry,
  SessionAssetLedgerItem,
  SourceRefEntry,
  UnifiedProtocolEnvelope
} from "../orchestration/types";
import { extractHandoverBundleFromStepOutputs, HANDOVER_KEY_MEDIA } from "../orchestration/slicing";
import { safeDecodeURIComponent, readJsonWithSizeLimit } from "../lib/utils";

export class StorageUnavailableError extends Error {
  constructor(message = "权威状态存储服务暂时不可用，请稍后重试。") {
    super(message);
    this.name = "StorageUnavailableError";
  }
}

export class SessionDeletedError extends Error {
  constructor(message = "该会话已被永久删除，禁止恢复或继续写入。") {
    super(message);
    this.name = "SessionDeletedError";
  }
}

export class AssetConflictError extends Error {
  constructor(message = "资产标识或暂存状态冲突，拒绝覆盖已有资产。") {
    super(message);
    this.name = "AssetConflictError";
  }
}

export function inferGeneratedAssetExtension(
  mimeType?: string | null,
  modality?: string | null
): string {
  const mime = (mimeType || "").toLowerCase().split(";")[0].trim();
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") return "wav";
  if (mime === "audio/mpeg" || mime === "audio/mp3") return "mp3";
  if (mime === "audio/ogg") return "ogg";
  if (mime === "audio/webm") return "webm";
  if (mime === "image/jpeg" || mime === "image/jpg") return "jpg";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/png") return "png";
  if (mime === "text/plain") return "txt";
  if (modality === "audio") return "wav";
  if (modality === "text_doc" || modality === "text") return "txt";
  return "png";
}

export interface AuthoritativeBranchSummary {
  branch_id: string;
  topic: string;
  is_active: boolean;
  head_commit_id: string;
  head_revision?: number;
  dominant_modalities: string[];
  has_summary: boolean;
  last_summary: string;
  lineage_asset_ids: string[];
}

export interface AuthoritativeSessionSnapshot {
  session_id: string;
  active_branch_id: string;
  version: number;
  deleted: boolean;
  occupancy_phase: "EXECUTING" | "AWAITING_COMMIT" | null;
  active_run_id: string | null;
  active_client_op_id?: string | null;
  awaiting_commit: {
    run_id: string;
    exec_owner: string;
    can_retry_commit: boolean;
    message?: string;
  } | null;
  branches: Record<string, AuthoritativeBranchSummary>;
  branch_catalog: AuthoritativeBranchSummary[];
  commits: Record<string, CommitNode>;
  commit_order: string[];
  session_asset_ledger: SessionAssetLedgerItem[];
  perceptual_cache: Record<string, PerceptualCacheEntry>;
  committed_r2_keys: Set<string>;
}

export type VerifyAssetAccessResult =
  | { status: "allowed" }
  | { status: "denied_unowned"; reason: string }
  | { status: "storage_unavailable"; reason: string };

export type CommitTurnResult =
  | { ok: true; snapshot: AuthoritativeSessionSnapshot; idempotentReplay?: boolean }
  | {
      ok: false;
      code:
        | "version_conflict"
        | "session_deleted"
        | "already_taken_over"
        | "conflicting_payload"
        | "asset_unavailable"
        | "invalid_credentials"
        | "storage_error";
      retryable: boolean;
      message: string;
    };

function safeJsonParse<T>(raw: any, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== "string") return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function computeScopedPerceptKey(params: {
  userId: string;
  sessionId: string;
  sourceDigest: string;
  roleId: string;
  modelId: string;
  taskScope: string;
  promptDigest: string;
}): Promise<string> {
  return sha256Hex(
    `${params.userId}::${params.sessionId}::${params.sourceDigest}::${params.roleId}::${params.modelId}::${params.taskScope}::${params.promptDigest}`
  );
}

/**
 * Computes an integrity digest for an instantiated DAG plan covering full execution semantics.
 */
export async function computePlanHash(
  dag: InstantiatedDAG,
  envelope?: UnifiedProtocolEnvelope
): Promise<string> {
  const instructionDigest = envelope?.instruction_payload
    ? await sha256Hex(envelope.instruction_payload)
    : "";
  const slices = await Promise.all(
    (dag.reasoning_trace?.inherited_context_slices || []).map(async (s) => ({
      branch_id: s.branch_id,
      commit_id: s.commit_id || "",
      summary_digest: await sha256Hex(s.summary || "")
    }))
  );
  const nodes = await Promise.all(
    (dag.nodes || []).map(async (n) => ({
      node_id: n.node_id || n.role.role_id,
      role_id: n.role.role_id,
      ...(n.role.original_media ? { original_media: n.role.original_media } : {}),
      stage_group: n.stage_group || "synthesis_output",
      depends_on: n.depends_on || [],
      selected_model_id: n.selected_model?.model_id || "",
      standby_model_ids: (n.standby_models || []).map((m) => m.model_id),
      ...(n.selected_model?.browser_revision
        ? { selected_browser_model: [n.selected_model.endpoint, n.selected_model.browser_revision] }
        : {}),
      ...((n.standby_models || []).some((m) => m.browser_revision)
        ? {
            standby_browser_models: n.standby_models
              .filter((m) => m.browser_revision)
              .map((m) => [m.model_id, m.endpoint, m.browser_revision])
          }
        : {}),
      custom_prompt: n.custom_prompt || "",
      focus_hint: n.focus_hint || "",
      compensation_prompt: n.compensation_prompt || "",
      cached_output_digest: n.cached_output ? await sha256Hex(n.cached_output) : "",
      claimed_assets: (n.claimed_assets || []).map((a) => ({
        asset_id: a.asset_id,
        bind_mode: a.bind_mode || "RAW_MEDIA",
        r2_key: a.r2_key || "",
        source_digest: a.source_digest || ""
      })),
      is_reducer: !!n.is_reducer,
      perceptual_cache_hit: !!n.perceptual_cache_hit,
      task_scope: n.task_scope || "objective_full"
    }))
  );
  const canonical = {
    plan_schema: "v2",
    template_id: dag.template?.template_id || "",
    topology_mode: dag.topology_mode || "standard",
    target_branch_id: dag.reasoning_trace?.target_branch_id || "main",
    intent_state: dag.reasoning_trace?.intent_state || null,
    instruction_digest: instructionDigest,
    constraint_context: envelope?.constraint_context || null,
    inherited_context_slices: slices,
    nodes
  };
  return sha256Hex(JSON.stringify(canonical));
}

export async function computeTailResultHash(params: {
  finalOutput: string;
  generatedMedia: MediaArtifact[];
}): Promise<string> {
  const canonicalMedia = (params.generatedMedia || []).map((m) => ({
    asset_id: m.asset_id,
    r2_key: m.r2_key,
    source_digest: m.source_digest
  }));
  return sha256Hex(
    JSON.stringify({
      final_output: params.finalOutput || "",
      generated_media: canonicalMedia
    })
  );
}

export function normalizeUploadModality(value: unknown): Modality | null {
  if (value == null || value === "") return "image";
  if (value === "pdf") return "text_doc";
  if (value === "image" || value === "audio" || value === "text_doc" || value === "text")
    return value;
  return null;
}

export async function registerPresignedAssetTicket(
  env: Env,
  params: {
    assetId: string;
    userId: string;
    filename?: string;
    modality: string;
    mimeType?: string;
    fileSize?: number;
    r2Key: string;
    origin?: "upload" | "generated";
  }
): Promise<void> {
  if (!env?.DB) {
    throw new StorageUnavailableError("数据库不可用，无法登记上传凭据。");
  }
  const modality = normalizeUploadModality(params.modality);
  if (!modality) throw new TypeError("invalid_modality");
  await env.DB.prepare(
    `INSERT INTO session_assets
     (asset_id, session_id, user_id, branch_id, commit_id, filename, modality, mime_type, file_size, r2_key, source_digest, origin, introduced_round, status, summary_snippet)
     VALUES (?, '__UNBOUND__', ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, 0, 'UPLOADED', '')
     ON CONFLICT(user_id, asset_id) DO NOTHING`
  )
    .bind(
      params.assetId,
      params.userId,
      params.filename || params.assetId,
      modality,
      params.mimeType || "application/octet-stream",
      Math.max(0, Math.floor(params.fileSize || 0)),
      params.r2Key,
      params.origin || "upload"
    )
    .run();
}

export const DEFAULT_EXECUTING_LEASE_SECONDS = 180;
export const AWAITING_COMMIT_LEASE_SECONDS = 900;

export function parseUtcTimestampMs(ts?: string | null): number | null {
  if (!ts || typeof ts !== "string") return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T") + "Z";
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function isOccupancyLockActive(
  occupancyPhase?: string | null,
  lockExpiresAt?: string | null
): boolean {
  if (!occupancyPhase) return false;
  const expMs = parseUtcTimestampMs(lockExpiresAt);
  if (expMs === null) return true;
  return expMs > Date.now();
}

export async function acquireSessionExecutionLock(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    runId: string;
    clientOpId: string;
    leaseSeconds?: number;
  }
): Promise<
  | { ok: true }
  | {
      ok: false;
      reason: "session_busy";
      occupancyPhase: string | null;
      activeRunId: string | null;
      activeClientOpId: string | null;
      awaitingCommit: boolean;
    }
> {
  if (!env?.DB || !params.userId || !params.sessionId) {
    throw new StorageUnavailableError();
  }
  await ensureActiveSessionState(env, params.userId, params.sessionId);

  const leaseSec = Math.max(30, params.leaseSeconds ?? DEFAULT_EXECUTING_LEASE_SECONDS);
  const lockExpiresAt = new Date(Date.now() + leaseSec * 1000).toISOString();

  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `UPDATE chat_session_states
       SET active_run_id = ?,
           active_client_op_id = ?,
           occupancy_phase = 'EXECUTING',
           lock_expires_at = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND session_id = ?
         AND deleted_at IS NULL
         AND (
           occupancy_phase IS NULL
           OR (lock_expires_at IS NOT NULL AND datetime(lock_expires_at) <= datetime('now'))
         )`
    ).bind(params.runId, params.clientOpId, lockExpiresAt, params.userId, params.sessionId),
    // Atomically abort any stale expired PENDING runs ONLY when Statement 0 actually won the lock
    env.DB.prepare(
      `UPDATE dag_run_plans
       SET commit_state = 'ABORTED',
           status = 'ABORTED',
           failure_status = 409,
           failure_code = 'session_lock_expired',
           failure_message = '上次运行占用租约已过期，已自动清理。',
           client_commit_nonce_hash = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND session_id = ? AND commit_state = 'PENDING' AND run_id != ?
         AND changes() = 1
         AND EXISTS (
           SELECT 1 FROM chat_session_states s
           WHERE s.user_id = ? AND s.session_id = ? AND s.active_run_id = ? AND s.deleted_at IS NULL
         )`
    ).bind(
      params.userId,
      params.sessionId,
      params.runId,
      params.userId,
      params.sessionId,
      params.runId
    )
  ]);

  if (batchRes?.[0]?.meta?.changes && batchRes[0].meta.changes > 0) {
    return { ok: true };
  }

  const stateRow = await env.DB.prepare(
    "SELECT deleted_at, active_run_id, active_client_op_id, occupancy_phase FROM chat_session_states WHERE user_id = ? AND session_id = ?"
  )
    .bind(params.userId, params.sessionId)
    .first<{
      deleted_at: string | null;
      active_run_id: string | null;
      active_client_op_id: string | null;
      occupancy_phase: string | null;
    }>();

  if (stateRow?.deleted_at) {
    throw new SessionDeletedError();
  }

  const phase = stateRow?.occupancy_phase || "EXECUTING";
  return {
    ok: false,
    reason: "session_busy",
    occupancyPhase: phase,
    activeRunId: stateRow?.active_run_id || null,
    activeClientOpId: stateRow?.active_client_op_id || null,
    awaitingCommit: phase === "AWAITING_COMMIT"
  };
}

// A late browser heartbeat cannot resurrect a run or reset an awaiting commit,
// and total execution lifetime is capped at 30 minutes (> 900s handover TTL).
export async function renewActiveRunLease(
  env: Env,
  userId: string,
  sessionId: string,
  runId: string
): Promise<boolean> {
  const expiresAt = new Date(Date.now() + DEFAULT_EXECUTING_LEASE_SECONDS * 1000).toISOString();
  const result = await env.DB.prepare(
    `UPDATE chat_session_states SET lock_expires_at = ?, updated_at = CURRENT_TIMESTAMP
     WHERE user_id = ? AND session_id = ? AND active_run_id = ?
       AND deleted_at IS NULL AND occupancy_phase = 'EXECUTING'
       AND datetime(lock_expires_at) > datetime('now')
       AND EXISTS (
         SELECT 1 FROM dag_run_plans
         WHERE user_id = ? AND session_id = ? AND run_id = ? AND commit_state = 'PENDING'
           AND (created_at IS NULL OR datetime(created_at) > datetime('now', '-30 minutes'))
       )`
  )
    .bind(expiresAt, userId, sessionId, runId, userId, sessionId, runId)
    .run();
  return !!result.meta.changes;
}

export async function handleRenewSessionRun(
  request: Request,
  env: Env,
  sessionId: string
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });
  try {
    const parsedBody = await readJsonWithSizeLimit<{ run_id?: string }>(request, 64 * 1024);
    if (!parsedBody.ok) {
      return Response.json(
        { error: parsedBody.status === 413 ? "payload_too_large" : "invalid_request" },
        { status: parsedBody.status }
      );
    }
    const body = parsedBody.data;
    if (typeof body?.run_id !== "string" || !body.run_id || body.run_id.length > 128) {
      return Response.json({ error: "invalid_run_id" }, { status: 400 });
    }
    const id = decodeURIComponent(sessionId);
    if (!id || id.length > 128)
      return Response.json({ error: "invalid_session_id" }, { status: 400 });
    const renewed = await renewActiveRunLease(env, session.userId, id, body.run_id);
    return renewed
      ? new Response(null, { status: 204 })
      : Response.json({ error: "run_not_executing" }, { status: 409 });
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof URIError)
      return Response.json({ error: "invalid_request" }, { status: 400 });
    console.warn("[Session] Execution lease renewal unavailable:", error);
    return Response.json({ error: "storage_unavailable" }, { status: 503 });
  }
}

export async function markSessionAwaitingCommit(
  env: Env,
  userId: string,
  sessionId: string,
  runId: string,
  clientCommitToken?: string
): Promise<boolean> {
  if (!env?.DB || !userId || !sessionId || !runId) return false;
  const lockExpiresAt = new Date(Date.now() + AWAITING_COMMIT_LEASE_SECONDS * 1000).toISOString();
  try {
    const nonceHash = clientCommitToken ? await sha256Hex(clientCommitToken) : null;
    const batch = await env.DB.batch([
      env.DB.prepare(
        `UPDATE dag_run_plans
         SET status = 'AWAITING_COMMIT',
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND session_id = ? AND run_id = ? AND commit_state = 'PENDING'
           AND (? IS NULL OR (exec_owner = 'BROWSER_TAIL' AND client_commit_nonce_hash = ?))
           AND EXISTS (
             SELECT 1 FROM chat_session_states
             WHERE user_id = ? AND session_id = ? AND active_run_id = ? AND deleted_at IS NULL
               AND datetime(lock_expires_at) > datetime('now')
           )`
      ).bind(userId, sessionId, runId, nonceHash, nonceHash, userId, sessionId, runId),
      env.DB.prepare(
        `UPDATE chat_session_states
         SET occupancy_phase = 'AWAITING_COMMIT',
             active_run_id = ?,
             lock_expires_at = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND session_id = ?
           AND deleted_at IS NULL AND active_run_id = ?
           AND datetime(lock_expires_at) > datetime('now')
           AND changes() = 1`
      ).bind(runId, lockExpiresAt, userId, sessionId, runId)
    ]);
    return batch[0]?.meta.changes === 1 && batch[1]?.meta.changes === 1;
  } catch (err) {
    console.error("[SessionState] markSessionAwaitingCommit failed:", err);
    return false;
  }
}

export async function finishRunWithoutCommit(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    runId: string;
    outcome: "FAILED" | "ABORTED";
    expectedOccupancyPhase?: string;
    browserCancellation?: { planHash: string; handshakeId: string } | { nonceHash: string };
    failureStatus?: number | null;
    failureCode?: string | null;
    failureMessage?: string | null;
  }
): Promise<{ success: boolean; sessionChanges: number; planChanges: number }> {
  if (!env?.DB || !params.userId || !params.sessionId || !params.runId) {
    return { success: false, sessionChanges: 0, planChanges: 0 };
  }
  try {
    const cancel = params.browserCancellation;
    if (cancel && params.expectedOccupancyPhase !== "EXECUTING") {
      return { success: false, sessionChanges: 0, planChanges: 0 };
    }
    const handshake = cancel && "handshakeId" in cancel ? cancel : null;
    const cancelGuard = handshake
      ? `AND plan_hash = ? AND EXISTS (
           SELECT 1 FROM dag_handshakes
           WHERE handshake_id = ? AND user_id = ? AND session_id = ?
             AND status = 'ISSUED' AND datetime(expires_at) > datetime('now')
         )`
      : cancel && "nonceHash" in cancel
        ? "AND exec_owner = 'BROWSER_TAIL' AND client_commit_nonce_hash = ?"
        : "";
    const cancelArgs = handshake
      ? [handshake.planHash, handshake.handshakeId, params.userId, params.sessionId]
      : cancel && "nonceHash" in cancel
        ? [cancel.nonceHash]
        : [];
    const sessionUpdateSql = params.expectedOccupancyPhase
      ? `UPDATE chat_session_states
         SET active_run_id = NULL,
             active_client_op_id = NULL,
             occupancy_phase = NULL,
             lock_expires_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND session_id = ? AND active_run_id = ? AND occupancy_phase = ?
           AND changes() = 1`
      : `UPDATE chat_session_states
         SET active_run_id = NULL,
             active_client_op_id = NULL,
             occupancy_phase = NULL,
             lock_expires_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND session_id = ? AND active_run_id = ?`;

    const planUpdateSql = params.expectedOccupancyPhase
      ? `UPDATE dag_run_plans
         SET commit_state = ?,
             status = ?,
             failure_status = COALESCE(?, failure_status),
             failure_code = COALESCE(?, failure_code),
             failure_message = COALESCE(?, failure_message),
             client_commit_nonce_hash = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND session_id = ? AND run_id = ? AND commit_state = 'PENDING'
           AND EXISTS (
             SELECT 1 FROM chat_session_states
             WHERE user_id = ? AND session_id = ? AND active_run_id = ? AND occupancy_phase = ?
               AND deleted_at IS NULL
           ) ${cancelGuard}`
      : `UPDATE dag_run_plans
         SET commit_state = ?,
             status = ?,
             failure_status = COALESCE(?, failure_status),
             failure_code = COALESCE(?, failure_code),
             failure_message = COALESCE(?, failure_message),
             client_commit_nonce_hash = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND session_id = ? AND run_id = ? AND commit_state = 'PENDING'`;

    const planStmt = params.expectedOccupancyPhase
      ? env.DB.prepare(planUpdateSql).bind(
          params.outcome,
          params.outcome,
          params.failureStatus ?? null,
          params.failureCode ?? null,
          params.failureMessage ?? null,
          params.userId,
          params.sessionId,
          params.runId,
          params.userId,
          params.sessionId,
          params.runId,
          params.expectedOccupancyPhase,
          ...cancelArgs
        )
      : env.DB.prepare(planUpdateSql).bind(
          params.outcome,
          params.outcome,
          params.failureStatus ?? null,
          params.failureCode ?? null,
          params.failureMessage ?? null,
          params.userId,
          params.sessionId,
          params.runId
        );

    const sessionStmt = params.expectedOccupancyPhase
      ? env.DB.prepare(sessionUpdateSql).bind(
          params.userId,
          params.sessionId,
          params.runId,
          params.expectedOccupancyPhase
        )
      : env.DB.prepare(sessionUpdateSql).bind(params.userId, params.sessionId, params.runId);

    const statements = [planStmt, sessionStmt];
    if (handshake) {
      statements.push(
        env.DB.prepare(
          `UPDATE dag_handshakes SET status = 'ABORTED'
           WHERE handshake_id = ? AND user_id = ? AND session_id = ? AND status = 'ISSUED'
             AND changes() = 1`
        ).bind(handshake.handshakeId, params.userId, params.sessionId)
      );
    }
    const batchResults = await env.DB.batch(statements);
    const planChanges = Number(batchResults[0]?.meta?.changes ?? 0);
    const sessionChanges = Number(batchResults[1]?.meta?.changes ?? 0);

    return {
      success: params.expectedOccupancyPhase
        ? planChanges > 0 && sessionChanges > 0
        : sessionChanges > 0 || planChanges > 0,
      sessionChanges,
      planChanges
    };
  } catch (err) {
    console.error("[SessionState] finishRunWithoutCommit failed:", err);
    return { success: false, sessionChanges: 0, planChanges: 0 };
  }
}

/**
 * Restores server-authoritative frozen round inputs & mounted historical bindings
 * by baseCommitId before entering runOrchestrationPipeline.
 */
export async function restoreFrozenInputsForBaseCommit(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    baseCommit: CommitNode;
    snapshot: AuthoritativeSessionSnapshot;
    targetLanguage?: string;
    outputStyle?: string;
  }
): Promise<{
  instructionPayload: string;
  roundIndex: number;
  constraintContext: {
    target_language: "auto" | "zh" | "en";
    output_style: "concise" | "detailed" | "creative";
  };
  assetsManifest: AssetDescriptor[];
  frozenResolvedPlan: {
    intent_state: any;
    target_branch_id?: string;
    source_branch_ids?: string[];
    inherited_context_slices?: any[];
    mounted_asset_bindings?: any[];
  };
}> {
  const { userId, sessionId, baseCommit, snapshot } = params;
  const ledgerById = new Map(snapshot.session_asset_ledger.map((a) => [a.asset_id, a]));

  const enrichAssetFromLedger = (
    rawAsset: Partial<AssetDescriptor> & { asset_id: string }
  ): AssetDescriptor => {
    const ledger = ledgerById.get(rawAsset.asset_id);
    const modality =
      ((rawAsset.modality || ledger?.modality || "text_doc") as any) === "pdf"
        ? "text_doc"
        : rawAsset.modality || ledger?.modality || "text_doc";
    return {
      asset_id: rawAsset.asset_id,
      modality,
      mime_type: rawAsset.mime_type || ledger?.mime_type || "application/octet-stream",
      file_size: Number(rawAsset.file_size ?? ledger?.file_size ?? 0),
      r2_key: rawAsset.r2_key || ledger?.r2_key,
      in_memory_text: rawAsset.in_memory_text || ledger?.in_memory_text,
      consumed: false,
      source_digest:
        rawAsset.source_digest || ledger?.source_digest || ledger?.r2_key || rawAsset.asset_id,
      is_new: false,
      filename: rawAsset.filename || ledger?.filename || rawAsset.asset_id,
      origin: rawAsset.origin || ledger?.origin || "upload",
      branch_id: rawAsset.branch_id || ledger?.branch_id || baseCommit.branch_id,
      introduced_round:
        rawAsset.introduced_round ?? ledger?.introduced_round ?? baseCommit.round_index,
      introduced_commit_id:
        rawAsset.introduced_commit_id ?? ledger?.introduced_commit_id ?? baseCommit.commit_id,
      bind_mode: rawAsset.bind_mode || "RAW_MEDIA",
      summary_snippet: rawAsset.summary_snippet || ledger?.summary_snippet,
      cached_perceptual_text: rawAsset.cached_perceptual_text || ledger?.cached_perceptual_text
    };
  };

  let planRow: any = null;
  if (env?.DB && baseCommit.commit_id) {
    planRow = await env.DB.prepare(
      `SELECT dag_json, envelope_json, resolved_envelope_json
       FROM dag_run_plans
       WHERE user_id = ? AND run_id = ? AND session_id = ?`
    )
      .bind(userId, baseCommit.commit_id, sessionId)
      .first<any>()
      .catch(() => null);
  }

  const origEnv = planRow
    ? safeJsonParse<UnifiedProtocolEnvelope | null>(planRow.envelope_json, null)
    : null;
  const resolvedEnv = planRow
    ? safeJsonParse<UnifiedProtocolEnvelope | null>(planRow.resolved_envelope_json, null)
    : null;
  const baseDag = planRow ? safeJsonParse<InstantiatedDAG | null>(planRow.dag_json, null) : null;

  if (origEnv && baseDag) {
    const trace = baseDag.reasoning_trace || ({} as any);
    const traceBindings = Array.isArray(trace.mounted_asset_bindings)
      ? trace.mounted_asset_bindings
      : [];
    const manifestSource =
      resolvedEnv?.assets_manifest && resolvedEnv.assets_manifest.length > 0
        ? resolvedEnv.assets_manifest
        : origEnv.assets_manifest || [];

    const hydratedManifest: AssetDescriptor[] = [];
    for (const a of manifestSource) {
      if (!a || a.asset_id === "virtual-text-asset") continue;
      hydratedManifest.push(enrichAssetFromLedger(a));
    }

    // Also synthesize any bound ledger assets that were recalled into mounted_asset_bindings
    const seenIds = new Set(hydratedManifest.map((a) => a.asset_id));
    for (const b of traceBindings) {
      if (!b || b.bind_mode === "DROP" || seenIds.has(b.asset_id)) continue;
      const ledgerItem = ledgerById.get(b.asset_id);
      if (ledgerItem) {
        hydratedManifest.push(enrichAssetFromLedger({ ...ledgerItem, bind_mode: b.bind_mode }));
        seenIds.add(b.asset_id);
      }
    }

    const effectiveBindings =
      traceBindings.length > 0
        ? traceBindings
        : hydratedManifest.map((a) => ({
            asset_id: a.asset_id,
            bind_mode: (a.bind_mode || "RAW_MEDIA") as AssetBindMode
          }));

    return {
      instructionPayload: origEnv.instruction_payload || baseCommit.user_prompt || "",
      roundIndex: Number(origEnv.round_index || baseCommit.round_index || 1),
      constraintContext: {
        target_language:
          (origEnv.constraint_context?.target_language as any) ||
          (params.targetLanguage as any) ||
          "auto",
        output_style:
          (origEnv.constraint_context?.output_style as any) ||
          (params.outputStyle as any) ||
          "concise"
      },
      assetsManifest: hydratedManifest,
      frozenResolvedPlan: {
        intent_state: trace.intent_state ?? baseCommit.intent_op ?? null,
        target_branch_id: trace.target_branch_id || baseCommit.branch_id,
        source_branch_ids: trace.source_branch_ids || baseCommit.evidence_source_branches || [],
        inherited_context_slices: trace.inherited_context_slices || [],
        mounted_asset_bindings: effectiveBindings
      }
    };
  }

  // Fallback for pre-0025 migrated commits without dag_run_plans rows
  const fallbackBindings: Array<{ asset_id: string; bind_mode: Exclude<AssetBindMode, "DROP"> }> =
    [];
  const seenFallback = new Set<string>();
  for (const m of baseCommit.mounted_assets || []) {
    if (!m?.asset_id || seenFallback.has(m.asset_id)) continue;
    seenFallback.add(m.asset_id);
    fallbackBindings.push({ asset_id: m.asset_id, bind_mode: m.bind_mode || "RAW_MEDIA" });
  }
  for (const introId of baseCommit.introduced_asset_ids || []) {
    if (!introId || seenFallback.has(introId)) continue;
    seenFallback.add(introId);
    fallbackBindings.push({ asset_id: introId, bind_mode: "RAW_MEDIA" });
  }

  const fallbackManifest: AssetDescriptor[] = [];
  for (const b of fallbackBindings) {
    const ledgerItem = ledgerById.get(b.asset_id);
    if (ledgerItem) {
      fallbackManifest.push(enrichAssetFromLedger({ ...ledgerItem, bind_mode: b.bind_mode }));
    }
  }

  const fallbackSlices: Array<{
    branch_id: string;
    topic: string;
    commit_id?: string;
    revision?: number;
    summary: string;
    relation: "active" | "recalled" | "evidence";
  }> = [];
  const parentCommit = baseCommit.parents?.[0]
    ? snapshot.commits[baseCommit.parents[0]]
    : undefined;
  if (parentCommit?.output_summary) {
    fallbackSlices.push({
      branch_id: baseCommit.branch_id,
      topic: snapshot.branches[baseCommit.branch_id]?.topic || "前序任务产物",
      commit_id: parentCommit.commit_id,
      revision: parentCommit.revision,
      summary: parentCommit.output_summary,
      relation: "active"
    });
  }
  for (const srcBranch of baseCommit.evidence_source_branches || []) {
    const br = snapshot.branches[srcBranch];
    if (br?.last_summary) {
      const headCommit = br.head_commit_id ? snapshot.commits[br.head_commit_id] : undefined;
      fallbackSlices.push({
        branch_id: srcBranch,
        topic: br.topic || "历史分支",
        commit_id: br.head_commit_id || undefined,
        revision: headCommit?.revision ?? br.head_revision,
        summary: br.last_summary,
        relation: "evidence"
      });
    }
  }

  return {
    instructionPayload: baseCommit.user_prompt || "",
    roundIndex: Number(baseCommit.round_index || 1),
    constraintContext: {
      target_language: (params.targetLanguage as any) || "auto",
      output_style: (params.outputStyle as any) || "concise"
    },
    assetsManifest: fallbackManifest,
    frozenResolvedPlan: {
      intent_state: baseCommit.intent_op ?? null,
      target_branch_id: baseCommit.branch_id,
      source_branch_ids: baseCommit.evidence_source_branches || [],
      inherited_context_slices: fallbackSlices,
      mounted_asset_bindings: fallbackBindings
    }
  };
}

/**
 * Ensures an active (non-deleted) chat_session_states row exists for (userId, sessionId).
 * Fails closed on deleted sessions or DB errors.
 */
export async function ensureActiveSessionState(
  env: Env,
  userId: string,
  sessionId: string
): Promise<void> {
  if (!env?.DB || !userId || !sessionId) {
    throw new StorageUnavailableError();
  }
  const existing = await env.DB.prepare(
    "SELECT deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
  )
    .bind(userId, sessionId)
    .first<{ deleted_at: string | null }>();

  if (existing?.deleted_at) {
    throw new SessionDeletedError();
  }
  if (!existing) {
    await env.DB.prepare(
      `INSERT INTO chat_session_states (session_id, user_id, active_branch_id, version, deleted_at)
       VALUES (?, ?, 'main', 1, NULL)
       ON CONFLICT(user_id, session_id) DO NOTHING`
    )
      .bind(sessionId, userId)
      .run();
  }
}

/**
 * Loads the server-authoritative Git tree, asset ledger, and scoped L1 perceptual cache.
 * Fail-closed on DB errors or tombstoned (deleted) sessions.
 */
type HistoryGeneratedAssetPlanRow = {
  run_id: string;
  base_commit_id: string | null;
  expected_base_revision: number | null;
  asset_ids: string | null;
  tail_media: string | null;
  handover_media: string | null;
};

function prepareHistoryGeneratedAssetIdsQuery(env: Env, userId: string, sessionId: string) {
  return env.DB.prepare(
    `SELECT run_id,
            base_commit_id,
            expected_base_revision,
            CASE WHEN json_valid(tail_result_json) THEN json_extract(tail_result_json, '$.generatedAssetIds') END AS asset_ids,
            CASE WHEN json_valid(tail_result_json) THEN json_extract(tail_result_json, '$.generatedMedia') END AS tail_media,
            CASE WHEN json_valid(step_outputs_json) THEN json_extract(step_outputs_json, ?) END AS handover_media
     FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND commit_state = 'COMMITTED'`
  ).bind(`$.${HANDOVER_KEY_MEDIA}`, userId, sessionId);
}

function buildHistoryGeneratedAssetIds(
  snapshot: AuthoritativeSessionSnapshot,
  planRows: HistoryGeneratedAssetPlanRow[]
): Record<string, string[]> {
  const permittedIds = new Set(
    snapshot.session_asset_ledger
      .filter((asset) => asset.origin === "generated")
      .map((asset) => asset.asset_id)
  );
  const result = new Map<string, string[]>();
  const seenPlanRunIds = new Set<string>();
  const mediaIds = (json: string | null): string[] => {
    const media = safeJsonParse<MediaArtifact[]>(json, []);
    return Array.isArray(media)
      ? media
          .map((asset) => asset?.asset_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
  };
  for (const row of planRows) {
    seenPlanRunIds.add(row.run_id);
    const saved = safeJsonParse<string[] | null>(row.asset_ids, null);
    if (Array.isArray(saved)) {
      const ids = [
        ...new Set(saved.filter((id) => typeof id === "string" && permittedIds.has(id)))
      ];
      result.set(row.run_id, ids);
      continue;
    }

    // Legacy row without explicit generatedAssetIds: prefer this run's own tail/handover media first.
    const ownMedia = [...mediaIds(row.tail_media), ...mediaIds(row.handover_media)];
    const runCommitId = row.base_commit_id || row.run_id;
    const runRevision = row.base_commit_id ? Number(row.expected_base_revision || 1) + 1 : 1;
    const matchedCommit = snapshot.commits[runCommitId];
    const commitMatchesRunRevision =
      !!matchedCommit && Number(matchedCommit.revision || 1) === runRevision;

    const candidates = [
      ...ownMedia,
      ...(commitMatchesRunRevision ? matchedCommit.generated_asset_ids || [] : [])
    ];
    const ids = [...new Set(candidates.filter((id) => permittedIds.has(id)))];
    if (ids.length > 0 || commitMatchesRunRevision) {
      result.set(row.run_id, ids);
    }
  }
  for (const commit of Object.values(snapshot.commits)) {
    if (result.has(commit.commit_id) || seenPlanRunIds.has(commit.commit_id)) continue;
    // Only backfill commit-level media when no plan row exists and commit is still at revision 1.
    if (Number(commit.revision || 1) !== 1) continue;
    const ids = (commit.generated_asset_ids || []).filter((id) => permittedIds.has(id));
    if (ids.length) result.set(commit.commit_id, ids);
  }
  return Object.fromEntries(result);
}

async function loadAuthoritativeSessionStateInternal(
  env: Env,
  userId: string,
  sessionId: string,
  options?: {
    lookupPendingRunId?: string;
    includeInlineDocumentText?: boolean;
    includeHistoryMedia?: boolean;
  }
): Promise<{
  snapshot: AuthoritativeSessionSnapshot;
  historyMedia?: Record<string, string[]>;
  assetHasInlineText: Set<string>;
}> {
  if (!env?.DB || !sessionId || !userId) {
    throw new StorageUnavailableError();
  }
  const includeInlineDocumentText = options?.includeInlineDocumentText !== false;
  const includeHistoryMedia = Boolean(options?.includeHistoryMedia);
  const lookupPendingRunId = options?.lookupPendingRunId;

  const assetSelectSql = includeInlineDocumentText
    ? "SELECT * FROM session_assets WHERE user_id = ? AND session_id = ? AND status = 'COMMITTED' ORDER BY introduced_round ASC, created_at ASC"
    : "SELECT asset_id, filename, modality, mime_type, file_size, introduced_round, commit_id, branch_id, r2_key, text_r2_key, source_digest, origin, status, summary_snippet, CASE WHEN in_memory_text IS NOT NULL AND in_memory_text != '' THEN 1 ELSE 0 END AS has_inline_text FROM session_assets WHERE user_id = ? AND session_id = ? AND status = 'COMMITTED' ORDER BY introduced_round ASC, created_at ASC";

  const statements = [
    env.DB.prepare(
      "SELECT active_branch_id, version, deleted_at, active_run_id, active_client_op_id, occupancy_phase, lock_expires_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    ).bind(userId, sessionId),
    env.DB.prepare("SELECT * FROM session_branches WHERE user_id = ? AND session_id = ?").bind(
      userId,
      sessionId
    ),
    env.DB.prepare(
      "SELECT * FROM session_commits WHERE user_id = ? AND session_id = ? ORDER BY round_index ASC, created_at ASC"
    ).bind(userId, sessionId),
    env.DB.prepare(assetSelectSql).bind(userId, sessionId),
    env.DB.prepare(
      "SELECT * FROM asset_perceptual_cache WHERE user_id = ? AND session_id = ? ORDER BY updated_at DESC"
    ).bind(userId, sessionId)
  ];
  if (includeHistoryMedia) {
    statements.push(prepareHistoryGeneratedAssetIdsQuery(env, userId, sessionId));
  }

  // Execute all read-only session state queries in a single D1 batch roundtrip (and single SQLite snapshot).
  const batchResults = await env.DB.batch<any>(statements);
  const stateRow = (batchResults[0]?.results?.[0] ?? null) as {
    active_branch_id: string;
    version: number;
    deleted_at: string | null;
    active_run_id?: string | null;
    active_client_op_id?: string | null;
    occupancy_phase?: string | null;
    lock_expires_at?: string | null;
  } | null;

  if (stateRow?.deleted_at) {
    throw new SessionDeletedError();
  }

  const activeBranchId = stateRow?.active_branch_id || "main";
  const version = Number(stateRow?.version || 1);
  const lockActive = isOccupancyLockActive(stateRow?.occupancy_phase, stateRow?.lock_expires_at);
  // Only the exact result lookup may see an expired, still committable run.
  // Ordinary state reads and lock acquisition retain the original lease semantics.
  const lateCommit =
    !!lookupPendingRunId &&
    stateRow?.active_run_id === lookupPendingRunId &&
    stateRow.occupancy_phase === "AWAITING_COMMIT";
  const occupancyPhase: "EXECUTING" | "AWAITING_COMMIT" | null =
    (lockActive || lateCommit) &&
    (stateRow?.occupancy_phase === "EXECUTING" || stateRow?.occupancy_phase === "AWAITING_COMMIT")
      ? stateRow.occupancy_phase
      : null;
  const activeRunId = occupancyPhase ? stateRow?.active_run_id || null : null;

  let awaitingCommit: AuthoritativeSessionSnapshot["awaiting_commit"] = null;
  if (occupancyPhase === "AWAITING_COMMIT" && activeRunId) {
    const pendingPlan = await env.DB.prepare(
      "SELECT exec_owner, commit_state, tail_result_hash FROM dag_run_plans WHERE user_id = ? AND run_id = ? AND session_id = ?"
    )
      .bind(userId, activeRunId, sessionId)
      .first<{ exec_owner: string; commit_state: string; tail_result_hash?: string | null }>()
      .catch(() => null);
    if (pendingPlan && pendingPlan.commit_state === "PENDING") {
      awaitingCommit = {
        run_id: activeRunId,
        exec_owner: String(pendingPlan.exec_owner || "CLOUD"),
        can_retry_commit:
          pendingPlan.exec_owner !== "BROWSER_TAIL" ? !!pendingPlan.tail_result_hash : false
      };
    }
  }

  const branchRows = batchResults[1] || { results: [] };
  const commitRows = batchResults[2] || { results: [] };
  const assetRows = batchResults[3] || { results: [] };
  const cacheRows = batchResults[4] || { results: [] };
  const historyPlanRows = includeHistoryMedia
    ? ((batchResults[5]?.results || []) as HistoryGeneratedAssetPlanRow[])
    : [];

  const branches: Record<string, AuthoritativeBranchSummary> = {};
  const branchCatalog: AuthoritativeBranchSummary[] = [];
  for (const r of branchRows.results || []) {
    const summaryStr = String(r.last_summary || "");
    const br: AuthoritativeBranchSummary = {
      branch_id: r.branch_id,
      topic: r.topic || "主线任务",
      is_active: r.branch_id === activeBranchId,
      head_commit_id: r.head_commit_id || "",
      dominant_modalities: safeJsonParse<string[]>(r.dominant_modalities, []),
      has_summary: summaryStr.trim().length > 0,
      last_summary: summaryStr,
      lineage_asset_ids: safeJsonParse<string[]>(r.lineage_asset_ids, [])
    };
    branches[r.branch_id] = br;
    branchCatalog.push(br);
  }

  const commits: Record<string, CommitNode> = {};
  const commitOrder: string[] = [];
  for (const c of commitRows.results || []) {
    const sourceRefs = safeJsonParse<SourceRefEntry[]>(c.source_refs_json, []);
    const node: CommitNode = {
      commit_id: c.commit_id,
      parents: c.parent_commit_id ? [c.parent_commit_id] : [],
      branch_id: c.branch_id,
      evidence_source_branches: Array.from(
        new Set(sourceRefs.map((s) => s.branch_id).filter((b) => b && b !== c.branch_id))
      ),
      source_refs: sourceRefs,
      round_index: Number(c.round_index || 1),
      revision: Number(c.revision || 1),
      intent_op: c.intent_op || null,
      user_prompt: c.user_prompt || "",
      mounted_assets: safeJsonParse<any[]>(c.mounted_assets_json, []),
      introduced_asset_ids: safeJsonParse<string[]>(c.introduced_asset_ids_json, []),
      generated_asset_ids: safeJsonParse<string[]>(c.generated_asset_ids_json, []),
      template_id: c.template_id || undefined,
      output_summary: c.output_summary || "",
      timestamp: Number(c.created_at || Date.now())
    };
    commits[c.commit_id] = node;
    commitOrder.push(c.commit_id);
  }
  for (const br of branchCatalog) {
    if (br.head_commit_id && commits[br.head_commit_id]) {
      br.head_revision = commits[br.head_commit_id].revision;
    }
  }

  const perceptualCache: Record<string, PerceptualCacheEntry> = {};
  const objectiveByDigest = new Map<string, PerceptualCacheEntry>();
  for (const pc of cacheRows.results || []) {
    const entry: PerceptualCacheEntry = {
      source_digest: pc.source_digest,
      modality: pc.modality === "audio" ? "audio" : "image",
      role_id: pc.role_id,
      model_id: pc.model_id,
      task_scope: pc.task_scope === "focused_or_custom" ? "focused_or_custom" : "objective_full",
      prompt_digest: pc.prompt_digest || "default",
      percept_key: pc.percept_key,
      extracted_text: pc.extracted_text || "",
      summary_snippet: pc.summary_snippet || "",
      updated_at: Number(pc.updated_at || Date.now())
    };
    perceptualCache[pc.percept_key] = entry;
    if (entry.task_scope === "objective_full" && !objectiveByDigest.has(entry.source_digest)) {
      perceptualCache[entry.source_digest] = entry;
      objectiveByDigest.set(entry.source_digest, entry);
    }
  }

  const sessionAssetLedger: SessionAssetLedgerItem[] = [];
  const committedR2Keys = new Set<string>();
  const assetHasInlineText = new Set<string>();
  for (const a of assetRows.results || []) {
    if (a.status !== "COMMITTED") continue;
    if (a.r2_key) committedR2Keys.add(a.r2_key);
    if (a.text_r2_key) committedR2Keys.add(a.text_r2_key);
    if (
      (typeof a.in_memory_text === "string" && a.in_memory_text.length > 0) ||
      Number(a.has_inline_text) === 1
    ) {
      assetHasInlineText.add(a.asset_id);
    }
    const cachedHit = a.source_digest ? objectiveByDigest.get(a.source_digest) : undefined;
    sessionAssetLedger.push({
      asset_id: a.asset_id,
      filename: a.filename || a.asset_id,
      modality: (a.modality || "image") as any,
      mime_type: a.mime_type || "application/octet-stream",
      file_size: Number(a.file_size || 0),
      introduced_round: Number(a.introduced_round || 1),
      introduced_commit_id: a.commit_id || undefined,
      branch_id: a.branch_id || activeBranchId,
      r2_key: a.r2_key || undefined,
      text_r2_key: a.text_r2_key || undefined,
      in_memory_text:
        includeInlineDocumentText && typeof a.in_memory_text === "string"
          ? a.in_memory_text
          : undefined,
      source_digest: a.source_digest || a.r2_key || a.asset_id,
      origin: (a.origin || "upload") as any,
      summary_snippet: cachedHit?.summary_snippet || a.summary_snippet || "",
      cached_perceptual_text: cachedHit?.extracted_text || undefined
    });
  }

  const snapshot: AuthoritativeSessionSnapshot = {
    session_id: sessionId,
    active_branch_id: activeBranchId,
    version,
    deleted: false,
    occupancy_phase: occupancyPhase,
    active_run_id: activeRunId,
    active_client_op_id: activeRunId ? stateRow?.active_client_op_id : null,
    awaiting_commit: awaitingCommit,
    branches,
    branch_catalog: branchCatalog,
    commits,
    commit_order: commitOrder,
    session_asset_ledger: sessionAssetLedger,
    perceptual_cache: perceptualCache,
    committed_r2_keys: committedR2Keys
  };

  return {
    snapshot,
    historyMedia: includeHistoryMedia
      ? buildHistoryGeneratedAssetIds(snapshot, historyPlanRows)
      : undefined,
    assetHasInlineText
  };
}

export async function loadAuthoritativeSessionState(
  env: Env,
  userId: string,
  sessionId: string,
  lookupPendingRunId?: string
): Promise<AuthoritativeSessionSnapshot> {
  const { snapshot } = await loadAuthoritativeSessionStateInternal(env, userId, sessionId, {
    lookupPendingRunId,
    includeInlineDocumentText: true,
    includeHistoryMedia: false
  });
  return snapshot;
}

/**
 * Strips heavy inline document text from public /state HTTP JSON responses to minimize payload size.
 */
export function buildPublicSessionSnapshot(
  snapshot: AuthoritativeSessionSnapshot,
  assetHasInlineText?: Set<string>
) {
  return {
    ...snapshot,
    committed_r2_keys: Array.from(snapshot.committed_r2_keys),
    session_asset_ledger: snapshot.session_asset_ledger.map(
      ({ in_memory_text, text_r2_key: _tr2, ...rest }) => ({
        ...rest,
        has_text_body: !!(in_memory_text || _tr2 || assetHasInlineText?.has(rest.asset_id))
      })
    )
  };
}

/**
 * Hydrates persisted Shift-Left text_doc body from R2 when missing inline on mounted asset descriptors.
 * Uses batched D1 `IN` queries (chunked <= 80 params to stay within D1's 100-param limit)
 * and bounded concurrent R2 fetches (max concurrency 4).
 */
export async function hydrateDocumentTextBodies(
  env: Env,
  userId: string,
  sessionId: string,
  assets: Array<AssetDescriptor | SessionAssetLedgerItem>
): Promise<void> {
  if (!assets || assets.length === 0) return;

  const targets: Array<AssetDescriptor | SessionAssetLedgerItem> = [];
  for (const a of assets) {
    if (a.modality !== "text_doc" && (a.modality as string) !== "text") continue;
    if ((a.modality as string) === "text" && a.asset_id === "virtual-text-asset") continue;
    if (a.in_memory_text && a.in_memory_text.trim().length > 0) continue;
    const bindMode = "bind_mode" in a ? a.bind_mode : undefined;
    if (bindMode === "DROP") continue;
    targets.push(a);
  }
  if (targets.length === 0) return;

  // Batched D1 lookup: 1 query per 80 assets (2 fixed params + 80 asset_id params = 82 <= 100)
  const uniqueAssetIds = Array.from(new Set(targets.map((a) => a.asset_id).filter(Boolean)));
  const rowByAssetId = new Map<
    string,
    { asset_id: string; in_memory_text: string | null; text_r2_key: string | null }
  >();
  const CHUNK_SIZE = 80;
  for (let offset = 0; offset < uniqueAssetIds.length; offset += CHUNK_SIZE) {
    const chunk = uniqueAssetIds.slice(offset, offset + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await env.DB.prepare(
      `SELECT asset_id, in_memory_text, text_r2_key FROM session_assets
       WHERE user_id = ? AND session_id = ? AND status = 'COMMITTED' AND asset_id IN (${placeholders})`
    )
      .bind(userId, sessionId, ...chunk)
      .all<{ asset_id: string; in_memory_text: string | null; text_r2_key: string | null }>();
    for (const row of res.results || []) {
      rowByAssetId.set(row.asset_id, row);
    }
  }

  // Fill inline DB text first, collect remaining R2 keys needing fetch
  const r2Tasks: Array<{ asset: AssetDescriptor | SessionAssetLedgerItem; r2Key: string }> = [];
  for (const a of targets) {
    const row = rowByAssetId.get(a.asset_id);
    if (row?.in_memory_text && row.in_memory_text.trim().length > 0) {
      a.in_memory_text = row.in_memory_text;
      continue;
    }
    if (row?.text_r2_key && env.R2) {
      const expectedPrefix = `tmp/${userId}/`;
      if (
        !row.text_r2_key.startsWith(expectedPrefix) ||
        row.text_r2_key.includes("..") ||
        row.text_r2_key.includes("\\")
      ) {
        throw new Error(`安全违规：拒绝读取未授权的文档正文对象 (${a.asset_id})`);
      }
      r2Tasks.push({ asset: a, r2Key: row.text_r2_key });
    }
  }

  // Bounded concurrent R2 hydration (concurrency limit = 4)
  if (r2Tasks.length > 0 && env.R2) {
    const CONCURRENCY = 4;
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, r2Tasks.length) }, async () => {
      while (nextIdx < r2Tasks.length) {
        const cur = r2Tasks[nextIdx++];
        const r2Obj = await env.R2.get(cur.r2Key);
        if (r2Obj) {
          cur.asset.in_memory_text = await r2Obj.text();
        }
      }
    });
    await Promise.all(workers);
  }

  for (const a of targets) {
    if (!a.in_memory_text) {
      const row = rowByAssetId.get(a.asset_id);
      if (row && !row.text_r2_key && !row.in_memory_text) {
        console.warn(
          `[SessionState] Skipping legacy text_doc asset without stored body (${a.asset_id}) to avoid permanent 503.`
        );
        continue;
      }
      throw new Error(
        `历史文档【${a.filename || a.asset_id}】正文不可用或已过期，请重新上传后再继续处理。`
      );
    }
  }
}

/**
 * Atomically binds presigned/uploaded R2 tickets from '__UNBOUND__' into (userId, sessionId).
 * Also re-mints fresh server UUIDs for newly submitted Shift-Left inline documents (no R2 key)
 * so client-chosen asset_ids can never collide with existing rows.
 */
export async function claimSessionUploads(
  env: Env,
  userId: string,
  sessionId: string,
  assets: AssetDescriptor[],
  roundIndex: number
): Promise<
  { ok: true } | { ok: false; httpStatus: 403 | 409 | 503; code: string; reason: string }
> {
  if (!env?.DB) {
    return {
      ok: false,
      httpStatus: 503,
      code: "storage_unavailable",
      reason: "资产所有权数据库不可用，请稍后重试。"
    };
  }
  if (!assets || assets.length === 0) return { ok: true };

  const safePrefix = `tmp/${userId}/`;

  for (const asset of assets) {
    // Assign canonical digest for Shift-Left inline documents before downstream hashing
    if (
      (asset.modality === "text_doc" || asset.modality === "text") &&
      asset.in_memory_text &&
      asset.asset_id !== "virtual-text-asset"
    ) {
      asset.source_digest = await sha256Hex(asset.in_memory_text);
    }

    if (!asset.r2_key) {
      // Shift-Left inline document (no R2 object): mint fresh server asset_id on initial ingestion when colliding with another session or an already committed asset
      if (asset.is_new === true && asset.asset_id !== "virtual-text-asset") {
        const collision = await env.DB.prepare(
          "SELECT session_id, status FROM session_assets WHERE user_id = ? AND asset_id = ?"
        )
          .bind(userId, asset.asset_id)
          .first<{ session_id: string; status: string }>();
        if (collision && (collision.session_id !== sessionId || collision.status === "COMMITTED")) {
          asset.asset_id = crypto.randomUUID();
        }
      }
      continue;
    }

    if (!asset.r2_key.startsWith(safePrefix)) {
      return {
        ok: false,
        httpStatus: 403,
        code: "asset_ownership_violation",
        reason: `禁止读取越权路径对象: ${asset.r2_key}`
      };
    }

    if (asset.is_new === true) {
      // Conditional atomic claim strictly from '__UNBOUND__' -> target sessionId for the matching userId & r2_key
      const updateRes = await env.DB.prepare(
        `UPDATE session_assets
         SET session_id = ?,
             source_digest = COALESCE(source_digest, ?),
             introduced_round = ?
         WHERE user_id = ?
           AND asset_id = ?
           AND r2_key = ?
           AND session_id = '__UNBOUND__'`
      )
        .bind(
          sessionId,
          asset.source_digest || asset.r2_key,
          Math.max(1, roundIndex || 1),
          userId,
          asset.asset_id,
          asset.r2_key
        )
        .run();

      if (!updateRes.meta?.changes || updateRes.meta.changes === 0) {
        // Inspect authoritative state: only allow idempotent claim by the SAME (userId, sessionId, assetId, r2Key)
        const existing = await env.DB.prepare(
          "SELECT asset_id, session_id, user_id, r2_key, status FROM session_assets WHERE user_id = ? AND (r2_key = ? OR asset_id = ?)"
        )
          .bind(userId, asset.r2_key, asset.asset_id)
          .first<{
            asset_id: string;
            session_id: string;
            user_id: string;
            r2_key: string;
            status: string;
          }>();

        if (!existing) {
          return {
            ok: false,
            httpStatus: 403,
            code: "asset_ownership_violation",
            reason: `未登记的临时上传对象，拒绝未经预签/直传登记直接认领: ${asset.r2_key}`
          };
        }
        if (
          existing.session_id !== sessionId ||
          existing.asset_id !== asset.asset_id ||
          existing.r2_key !== asset.r2_key
        ) {
          return {
            ok: false,
            httpStatus: existing.session_id === "__UNBOUND__" ? 403 : 409,
            code: "asset_ownership_violation",
            reason: `安全违规：资产对象已被占用或属于其他会话 (${existing.session_id})`
          };
        }
      }
    } else {
      // Historical reference: verify strictly COMMITTED in this (userId, sessionId) with matching asset_id
      const existing = await env.DB.prepare(
        "SELECT asset_id, session_id, status FROM session_assets WHERE user_id = ? AND r2_key = ?"
      )
        .bind(userId, asset.r2_key)
        .first<{ asset_id: string; session_id: string; status: string }>();

      if (
        !existing ||
        existing.session_id !== sessionId ||
        existing.status !== "COMMITTED" ||
        (asset.asset_id && existing.asset_id !== asset.asset_id)
      ) {
        return {
          ok: false,
          httpStatus: 403,
          code: "asset_ownership_violation",
          reason: `安全违规：拒绝跨会话、未提交或标识不匹配地引用历史资产 (${asset.r2_key})`
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Discriminated fail-closed R2 asset ownership check before any R2 read or cache lookup.
 */
export async function verifySessionAssetR2Access(
  env: Env,
  userId: string,
  sessionId: string,
  asset: AssetDescriptor
): Promise<VerifyAssetAccessResult> {
  if (!asset.r2_key) return { status: "allowed" };

  const safePrefix = `tmp/${userId}/`;
  if (!asset.r2_key.startsWith(safePrefix)) {
    return { status: "denied_unowned", reason: "禁止访问跨账户 R2 路径对象" };
  }
  if (!env?.DB) {
    return { status: "storage_unavailable", reason: "资产归属数据库不可用" };
  }

  try {
    const row = await env.DB.prepare(
      "SELECT user_id, session_id, status, asset_id FROM session_assets WHERE user_id = ? AND (r2_key = ? OR text_r2_key = ?)"
    )
      .bind(userId, asset.r2_key, asset.r2_key)
      .first<{ user_id: string; session_id: string; status: string; asset_id: string }>();

    if (!row) {
      return { status: "denied_unowned", reason: "资产对象未在当前会话登记授权" };
    }
    if (asset.asset_id && row.asset_id !== asset.asset_id) {
      return { status: "denied_unowned", reason: "资产标识与对象归属记录不匹配" };
    }
    if (row.session_id === sessionId) {
      if (row.status === "COMMITTED" || asset.is_new === true || row.status === "STAGING") {
        return { status: "allowed" };
      }
      return { status: "denied_unowned", reason: "历史资产尚未提交，拒绝读取" };
    }
    if (row.session_id === "__UNBOUND__" && asset.is_new === true && row.status === "UPLOADED") {
      return { status: "allowed" };
    }
    return { status: "denied_unowned", reason: `禁止跨会话读取资产 (${row.session_id})` };
  } catch (err) {
    console.error("[SessionState] verifySessionAssetR2Access DB failure:", err);
    return { status: "storage_unavailable", reason: "资产归属验证存储服务不可用" };
  }
}

export async function claimBrowserMedia(
  env: Env,
  userId: string,
  sessionId: string,
  runId: string,
  step: number,
  ticket: unknown,
  modality: "image" | "audio"
): Promise<MediaArtifact | null> {
  if (typeof ticket !== "string" || ticket.length > 128) return null;
  const row = await env.DB.prepare(
    "SELECT r2_key, modality, session_id, browser_run_id, browser_step, status, file_size FROM session_assets WHERE user_id=? AND asset_id=?"
  )
    .bind(userId, ticket)
    .first<{
      r2_key: string;
      modality: string;
      session_id: string;
      browser_run_id: string | null;
      browser_step: number | null;
      status: string;
      file_size: number;
    }>();
  const replay =
    row?.session_id === sessionId && row.browser_run_id === runId && row.browser_step === step;
  if (
    !row ||
    (!replay && (row.session_id !== "__UNBOUND__" || row.status !== "UPLOADED")) ||
    row.modality !== modality ||
    !row.r2_key.startsWith("tmp/" + userId + "/") ||
    row.file_size <= 0 ||
    row.file_size > 25 * 1024 * 1024
  )
    return null;
  const object = await env.R2.get(row.r2_key);
  if (!object || object.size !== row.file_size) {
    try {
      await (object as any)?.body?.cancel?.();
    } catch {}
    return null;
  }

  const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10];
  const isMagicValid = (head: Uint8Array, len: number): boolean => {
    if (modality === "image") {
      return len >= 8 && PNG_MAGIC.every((v, i) => head[i] === v);
    }
    return (
      len >= 12 &&
      String.fromCharCode(head[0], head[1], head[2], head[3]) === "RIFF" &&
      String.fromCharCode(head[8], head[9], head[10], head[11]) === "WAVE"
    );
  };

  let source_digest: string;
  if (object.body && typeof object.body.getReader === "function") {
    // Single-stream 12-byte magic verification + streaming SHA-256 on the exact same R2 object version (zero TOCTOU)
    const reader = object.body.getReader();
    const headerBuf = new Uint8Array(12);
    let headerLen = 0;
    let magicChecked = false;
    let totalBytes = 0;

    const DigestStreamCtor = (crypto as any).DigestStream;
    const digestStream =
      typeof DigestStreamCtor === "function" ? new DigestStreamCtor("SHA-256") : null;
    const digestWriter = digestStream ? digestStream.getWriter() : null;
    const fallbackChunks: Uint8Array[] = [];

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > row.file_size) {
          await reader.cancel().catch(() => {});
          if (digestWriter) await digestWriter.abort().catch(() => {});
          return null;
        }

        if (headerLen < 12) {
          const take = Math.min(12 - headerLen, value.byteLength);
          headerBuf.set(value.subarray(0, take), headerLen);
          headerLen += take;
          if (headerLen >= 12) {
            magicChecked = true;
            if (!isMagicValid(headerBuf, headerLen)) {
              await reader.cancel().catch(() => {});
              if (digestWriter) await digestWriter.abort().catch(() => {});
              return null;
            }
          }
        }

        if (digestWriter) {
          await digestWriter.write(value);
        } else {
          fallbackChunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }

    if (!magicChecked && !isMagicValid(headerBuf, headerLen)) {
      if (digestWriter) await digestWriter.abort().catch(() => {});
      return null;
    }
    if (totalBytes !== row.file_size) {
      if (digestWriter) await digestWriter.abort().catch(() => {});
      return null;
    }

    let digestBuf: ArrayBuffer;
    if (digestWriter && digestStream) {
      await digestWriter.close();
      digestBuf = await digestStream.digest;
    } else {
      const merged = new Uint8Array(totalBytes);
      let off = 0;
      for (const ch of fallbackChunks) {
        merged.set(ch, off);
        off += ch.byteLength;
      }
      digestBuf = await crypto.subtle.digest("SHA-256", merged);
    }
    source_digest = Array.from(new Uint8Array(digestBuf), (v) =>
      v.toString(16).padStart(2, "0")
    ).join("");
  } else {
    const bytes = await object.arrayBuffer();
    const head = new Uint8Array(bytes);
    if (!isMagicValid(head, head.byteLength)) return null;
    source_digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (v) =>
      v.toString(16).padStart(2, "0")
    ).join("");
  }
  const mime_type = modality === "image" ? "image/png" : "audio/wav";
  if (!replay) {
    const claim = await env.DB.prepare(
      "UPDATE OR IGNORE session_assets SET session_id=?,browser_run_id=?,browser_step=?,origin='generated',status='STAGING',mime_type=?,source_digest=? WHERE user_id=? AND asset_id=? AND session_id='__UNBOUND__' AND status='UPLOADED' AND EXISTS (SELECT 1 FROM dag_run_plans WHERE user_id=? AND session_id=? AND run_id=? AND commit_state='PENDING')"
    )
      .bind(
        sessionId,
        runId,
        step,
        mime_type,
        source_digest,
        userId,
        ticket,
        userId,
        sessionId,
        runId
      )
      .run();
    if (!claim.meta.changes) return null;
  }
  return {
    asset_id: ticket,
    r2_key: row.r2_key,
    file_size: row.file_size,
    modality,
    mime_type,
    source_digest,
    filename: `${ticket}.${modality === "image" ? "png" : "wav"}`
  };
}

export async function registerStagingGeneratedAsset(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    assetId: string;
    modality: "image" | "audio" | "text_doc";
    mimeType: string;
    r2Key?: string;
    textR2Key?: string;
    fileSize?: number;
  }
): Promise<void> {
  if (!env?.DB) throw new StorageUnavailableError();
  const ext = inferGeneratedAssetExtension(params.mimeType, params.modality);
  const res = await env.DB.prepare(
    `INSERT INTO session_assets
     (asset_id, session_id, user_id, branch_id, commit_id, filename, modality, mime_type, file_size, r2_key, text_r2_key, origin, introduced_round, status, summary_snippet)
     SELECT ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 'generated', 0, 'STAGING', ''
     WHERE EXISTS (
       SELECT 1 FROM chat_session_states s
       WHERE s.user_id = ? AND s.session_id = ? AND s.deleted_at IS NULL
     )`
  )
    .bind(
      params.assetId,
      params.sessionId,
      params.userId,
      `${params.assetId}.${ext}`,
      params.modality,
      params.mimeType,
      Math.max(0, Math.floor(params.fileSize || 0)),
      params.r2Key || "",
      params.textR2Key || null,
      params.userId,
      params.sessionId
    )
    .run();

  if (!res.meta?.changes || res.meta.changes === 0) {
    throw new SessionDeletedError("会话已删除或不存在，中止写入临时对象。");
  }
}

export async function stageOversizedUploadedDocumentText(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    assetId: string;
    filename: string;
    mimeType: string;
    textR2Key: string;
    sourceDigest: string;
    fileSize: number;
    introducedRound: number;
  }
): Promise<void> {
  if (!env?.DB) throw new StorageUnavailableError();
  const res = await env.DB.prepare(
    `INSERT INTO session_assets
     (asset_id, session_id, user_id, branch_id, commit_id, filename, modality, mime_type, file_size, r2_key, source_digest, text_r2_key, origin, introduced_round, status, summary_snippet)
     SELECT ?, ?, ?, NULL, NULL, ?, 'text_doc', ?, ?, '', ?, ?, 'upload', ?, 'STAGING', ?
     WHERE EXISTS (
       SELECT 1 FROM chat_session_states s
       WHERE s.user_id = ? AND s.session_id = ? AND s.deleted_at IS NULL
     )
     ON CONFLICT(user_id, asset_id) DO UPDATE SET
       filename = excluded.filename,
       mime_type = excluded.mime_type,
       file_size = excluded.file_size,
       source_digest = excluded.source_digest,
       text_r2_key = excluded.text_r2_key,
       introduced_round = excluded.introduced_round,
       status = 'STAGING',
       summary_snippet = excluded.summary_snippet
     WHERE session_assets.user_id = excluded.user_id
       AND session_assets.session_id = excluded.session_id
       AND session_assets.origin = 'upload'
       AND (
         (session_assets.status = 'UPLOADED' AND session_assets.text_r2_key IS NULL)
         OR (
           session_assets.status = 'STAGING'
           AND session_assets.text_r2_key = excluded.text_r2_key
           AND session_assets.source_digest = excluded.source_digest
         )
       )`
  )
    .bind(
      params.assetId,
      params.sessionId,
      params.userId,
      params.filename || params.assetId,
      params.mimeType || "text/plain",
      Math.max(0, Math.floor(params.fileSize || 0)),
      params.sourceDigest,
      params.textR2Key,
      Math.max(1, Math.floor(params.introducedRound || 1)),
      params.filename || params.assetId,
      params.userId,
      params.sessionId
    )
    .run();

  if (!res.meta?.changes || res.meta.changes === 0) {
    const stateRow = await env.DB.prepare(
      "SELECT deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
      .bind(params.userId, params.sessionId)
      .first<{ deleted_at: string | null }>();
    if (!stateRow || stateRow.deleted_at) {
      throw new SessionDeletedError("会话已删除或不存在，中止写入大文档暂存对象。");
    }
    throw new AssetConflictError("大文档暂存记录与既有资产冲突，拒绝覆盖写入。");
  }
}

/**
 * Computes canonical request digest for first-submit idempotency verification.
 */
export async function computeClientOpRequestDigest(params: {
  instructionPayload: string;
  assets: AssetDescriptor[];
  isReRun: boolean;
  baseCommitId?: string;
  reRouteMode?: string;
  chosenTemplateId?: string;
  chosenRoleModels?: Record<string, string>;
  customRolePrompts?: Record<string, string>;
  customNodePrompt?: string;
  resolvedClarificationTargetBranchId?: string;
}): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      instruction: params.instructionPayload || "",
      assets: (params.assets || []).map((a) => ({
        id: a.asset_id,
        digest: a.source_digest || "",
        r2: a.r2_key || "",
        is_new: !!a.is_new
      })),
      is_rerun: !!params.isReRun,
      base_commit_id: params.baseCommitId || "",
      reroute: params.reRouteMode || "normal",
      tpl: params.chosenTemplateId || "",
      models: params.chosenRoleModels || null,
      prompts: params.customRolePrompts || null,
      node_prompt: params.customNodePrompt || "",
      clarify_target: params.resolvedClarificationTargetBranchId || ""
    })
  );
}

/**
 * Atomically registers client_op_id & persists the frozen DAG plan BEFORE pre-deduction & dispatch.
 * Throws StorageUnavailableError on D1 error (fail-closed, never silently continues!).
 */
function stripDagSecretsForPersistence(dag: InstantiatedDAG): InstantiatedDAG {
  const stripModel = <T extends { auth_secret?: string | null }>(m: T): T =>
    m && m.auth_secret ? { ...m, auth_secret: null } : m;
  return {
    ...dag,
    nodes: (dag.nodes || []).map((n) => ({
      ...n,
      selected_model: n.selected_model ? stripModel(n.selected_model) : n.selected_model,
      standby_models: Array.isArray(n.standby_models) ? n.standby_models.map(stripModel) : [],
      score_details:
        n.score_details && typeof n.score_details === "object" && n.score_details.model
          ? { ...n.score_details, model: stripModel(n.score_details.model) }
          : n.score_details
    }))
  };
}

async function hydrateDagModelSecrets(env: Env, dag: InstantiatedDAG): Promise<InstantiatedDAG> {
  if (!env?.DB || !Array.isArray(dag.nodes) || dag.nodes.length === 0) return dag;
  try {
    const res = await env.DB.prepare("SELECT model_id, auth_secret FROM models").all<{
      model_id: string;
      auth_secret?: string | null;
    }>();
    const secretMap = new Map<string, string | null>();
    for (const row of res.results || []) {
      secretMap.set(row.model_id, row.auth_secret || null);
    }
    const hydrateModel = <T extends { model_id: string; auth_secret?: string | null }>(m: T): T =>
      secretMap.has(m.model_id) ? { ...m, auth_secret: secretMap.get(m.model_id) ?? null } : m;
    for (const node of dag.nodes) {
      if (node.selected_model) {
        node.selected_model = hydrateModel(node.selected_model);
      }
      if (Array.isArray(node.standby_models)) {
        node.standby_models = node.standby_models.map(hydrateModel);
      }
      if (
        node.score_details &&
        typeof node.score_details === "object" &&
        node.score_details.model
      ) {
        node.score_details.model = hydrateModel(node.score_details.model);
      }
    }
  } catch (err) {
    console.warn("[Session] Failed to hydrate model secrets from models table:", err);
  }
  return dag;
}

export async function registerAndFreezeDagRunPlan(
  env: Env,
  params: {
    runId: string;
    userId: string;
    sessionId: string;
    clientOpId: string;
    requestDigest: string;
    planHash: string;
    dag: InstantiatedDAG;
    originalEnvelope: UnifiedProtocolEnvelope;
    resolvedEnvelope: UnifiedProtocolEnvelope;
    isReRun: boolean;
    baseCommitId?: string;
    expectedParentCommitId: string | null;
    expectedBaseRevision: number | null;
  }
): Promise<
  | { outcome: "created"; runId: string }
  | { outcome: "op_conflict" }
  | {
      outcome: "already_completed";
      runId: string;
      snapshot: AuthoritativeSessionSnapshot;
      finalOutput: string;
    }
  | { outcome: "in_progress"; runId: string }
  | {
      outcome: "failed_terminal";
      runId: string;
      failureStatus?: number;
      failureCode?: string;
      failureMessage?: string;
    }
> {
  if (!env?.DB) throw new StorageUnavailableError();

  await ensureActiveSessionState(env, params.userId, params.sessionId);

  const insertRes = await env.DB.prepare(
    `INSERT INTO dag_run_plans
     (run_id, user_id, session_id, client_op_id, request_digest, plan_hash, dag_json, envelope_json, resolved_envelope_json, step_outputs_json,
      is_rerun, base_commit_id, expected_parent_commit_id, expected_base_revision, exec_owner, commit_state, status, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 'CLOUD', 'PENDING', 'RUNNING', CURRENT_TIMESTAMP
     WHERE EXISTS (
       SELECT 1 FROM chat_session_states s
       WHERE s.user_id = ? AND s.session_id = ? AND s.deleted_at IS NULL
     )
     ON CONFLICT(user_id, session_id, client_op_id) DO NOTHING`
  )
    .bind(
      params.runId,
      params.userId,
      params.sessionId,
      params.clientOpId,
      params.requestDigest,
      params.planHash,
      JSON.stringify(stripDagSecretsForPersistence(params.dag)),
      JSON.stringify(params.originalEnvelope),
      JSON.stringify(params.resolvedEnvelope),
      params.isReRun ? 1 : 0,
      params.baseCommitId || null,
      params.expectedParentCommitId,
      params.expectedBaseRevision,
      params.userId,
      params.sessionId
    )
    .run();

  if (insertRes.meta?.changes && insertRes.meta.changes > 0) {
    return { outcome: "created", runId: params.runId };
  }

  // Either session was just deleted, or client_op_id collided
  const sRow = await env.DB.prepare(
    "SELECT deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
  )
    .bind(params.userId, params.sessionId)
    .first<{ deleted_at: string | null }>();
  if (sRow?.deleted_at) {
    throw new SessionDeletedError();
  }

  const existing = await env.DB.prepare(
    "SELECT run_id, request_digest, commit_state, tail_result_json, failure_status, failure_code, failure_message FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND client_op_id = ?"
  )
    .bind(params.userId, params.sessionId, params.clientOpId)
    .first<any>();

  if (!existing) {
    throw new StorageUnavailableError("冻结运行计划登记异常，请重试。");
  }
  if (existing.request_digest !== params.requestDigest) {
    return { outcome: "op_conflict" };
  }
  if (existing.commit_state === "COMMITTED") {
    const snap = await loadAuthoritativeSessionState(env, params.userId, params.sessionId);
    const parsedTail = safeJsonParse<any>(existing.tail_result_json, {});
    return {
      outcome: "already_completed",
      runId: existing.run_id,
      snapshot: snap,
      finalOutput: parsedTail?.finalOutput || ""
    };
  }
  if (existing.commit_state === "FAILED" || existing.commit_state === "ABORTED") {
    return {
      outcome: "failed_terminal" as any,
      runId: existing.run_id,
      failureStatus: Number(existing.failure_status || 409),
      failureCode: String(existing.failure_code || "run_aborted"),
      failureMessage: String(
        existing.failure_message || "该操作已失败或被中止，请使用新请求重新发起。"
      )
    };
  }
  return { outcome: "in_progress", runId: existing.run_id };
}

export async function loadAndVerifyDagRunPlan(
  env: Env,
  userId: string,
  runId: string,
  expectedPlanHash: string,
  expectedSessionId: string
): Promise<{
  dag: InstantiatedDAG;
  envelope: UnifiedProtocolEnvelope;
  resolvedEnvelope: UnifiedProtocolEnvelope;
  stepOutputs: Record<string, string>;
  isReRun: boolean;
  baseCommitId?: string;
  expectedParentCommitId: string | null;
  expectedBaseRevision: number | null;
  execOwner: string;
  commitState: string;
  clientCommitNonceHash: string | null;
  tailResultJson: any | null;
  tailResultHash: string | null;
} | null> {
  if (!env?.DB || !runId || !userId) return null;

  const sRow = await env.DB.prepare(
    "SELECT deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
  )
    .bind(userId, expectedSessionId)
    .first<{ deleted_at: string | null }>();
  if (sRow?.deleted_at) {
    return null;
  }

  const row = await env.DB.prepare(
    `SELECT user_id, session_id, plan_hash, dag_json, envelope_json, resolved_envelope_json, step_outputs_json,
            is_rerun, base_commit_id, expected_parent_commit_id, expected_base_revision,
            exec_owner, commit_state, client_commit_nonce_hash, tail_result_json, tail_result_hash
     FROM dag_run_plans
     WHERE user_id = ? AND run_id = ? AND session_id = ?`
  )
    .bind(userId, runId, expectedSessionId)
    .first<any>();

  if (!row) return null;
  if (expectedPlanHash && row.plan_hash !== expectedPlanHash) return null;

  const dag = safeJsonParse<InstantiatedDAG | null>(row.dag_json, null);
  const envelope = safeJsonParse<UnifiedProtocolEnvelope | null>(row.envelope_json, null);
  const resolvedEnvelope =
    safeJsonParse<UnifiedProtocolEnvelope | null>(row.resolved_envelope_json, null) || envelope;
  if (!dag || !envelope || !resolvedEnvelope) return null;
  await hydrateDagModelSecrets(env, dag);

  return {
    dag,
    envelope,
    resolvedEnvelope,
    stepOutputs: safeJsonParse<Record<string, string>>(row.step_outputs_json, {}),
    isReRun: Number(row.is_rerun || 0) === 1,
    baseCommitId: row.base_commit_id || undefined,
    expectedParentCommitId: row.expected_parent_commit_id || null,
    expectedBaseRevision:
      row.expected_base_revision !== null && row.expected_base_revision !== undefined
        ? Number(row.expected_base_revision)
        : null,
    execOwner: String(row.exec_owner || "CLOUD"),
    commitState: String(row.commit_state || "PENDING"),
    clientCommitNonceHash: row.client_commit_nonce_hash || null,
    tailResultJson: safeJsonParse<any>(row.tail_result_json, null),
    tailResultHash: row.tail_result_hash || null
  };
}

export async function persistDagStepOutputs(
  env: Env,
  runId: string,
  userId: string,
  stepOutputs: Record<string, string>
): Promise<void> {
  if (!env?.DB || !runId || !userId) return;
  await env.DB.prepare(
    "UPDATE dag_run_plans SET step_outputs_json = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND run_id = ?"
  )
    .bind(JSON.stringify(stepOutputs), userId, runId)
    .run();
}

export async function acquireBrowserTailCredential(
  env: Env,
  userId: string,
  sessionId: string,
  runId: string
): Promise<string> {
  if (!env?.DB || !runId || !userId) throw new StorageUnavailableError();
  const token = `${crypto.randomUUID()}.${crypto.randomUUID()}`;
  const nonceHash = await sha256Hex(token);
  const res = await env.DB.prepare(
    `UPDATE dag_run_plans
     SET exec_owner = 'BROWSER_TAIL',
         client_commit_nonce_hash = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE user_id = ? AND run_id = ? AND session_id = ? AND commit_state = 'PENDING'
       AND EXISTS (
         SELECT 1 FROM chat_session_states s
         WHERE s.user_id = ? AND s.session_id = ? AND s.deleted_at IS NULL
       )`
  )
    .bind(nonceHash, userId, runId, sessionId, userId, sessionId)
    .run();
  if (!res.meta?.changes || res.meta.changes === 0) {
    throw new Error("无法锁定浏览器尾节点交付凭据（运行已被接管、提交或删除）。");
  }
  return token;
}

export async function claimCloudFailoverOwnership(
  env: Env,
  userId: string,
  sessionId: string,
  runId: string
): Promise<boolean> {
  if (!env?.DB || !runId || !userId) return false;
  const res = await env.DB.prepare(
    `UPDATE dag_run_plans
     SET exec_owner = 'CLOUD_FAILOVER',
         client_commit_nonce_hash = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE user_id = ? AND run_id = ? AND session_id = ?
       AND exec_owner = 'BROWSER_TAIL'
       AND commit_state = 'PENDING'`
  )
    .bind(userId, runId, sessionId)
    .run();
  return !!(res.meta?.changes && res.meta.changes > 0);
}

export const HANDSHAKE_CLAIM_LEASE_SECONDS = 120;
export const MAX_HANDSHAKE_CLAIM_ATTEMPTS = 3;

export async function claimContinuationHandshake(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    handshakeId: string;
    leaseSeconds?: number;
  }
): Promise<
  | { ok: true; claimToken: string }
  | { ok: false; reason: "in_progress" | "attempts_exceeded" | "unavailable" }
> {
  if (!env?.DB) throw new StorageUnavailableError();
  const claimToken = crypto.randomUUID();
  const leaseSec = Math.max(30, params.leaseSeconds ?? HANDSHAKE_CLAIM_LEASE_SECONDS);
  const claimExpiresAt = new Date(Date.now() + leaseSec * 1000).toISOString();

  const updateRes = await env.DB.prepare(
    `UPDATE dag_handshakes
     SET claim_token = ?,
         claim_expires_at = ?,
         claim_attempts = COALESCE(claim_attempts, 0) + 1
     WHERE handshake_id = ? AND user_id = ? AND session_id = ?
       AND status = 'ISSUED'
       AND datetime(expires_at) > datetime('now')
       AND COALESCE(claim_attempts, 0) < ?
       AND (claim_expires_at IS NULL OR datetime(claim_expires_at) <= datetime('now'))`
  )
    .bind(
      claimToken,
      claimExpiresAt,
      params.handshakeId,
      params.userId,
      params.sessionId,
      MAX_HANDSHAKE_CLAIM_ATTEMPTS
    )
    .run();

  if (updateRes.meta?.changes && updateRes.meta.changes > 0) {
    return { ok: true, claimToken };
  }

  const row = await env.DB.prepare(
    `SELECT status, expires_at, claim_expires_at, COALESCE(claim_attempts, 0) AS claim_attempts
     FROM dag_handshakes
     WHERE handshake_id = ? AND user_id = ? AND session_id = ?`
  )
    .bind(params.handshakeId, params.userId, params.sessionId)
    .first<{
      status: string;
      expires_at: string;
      claim_expires_at: string | null;
      claim_attempts: number;
    }>();

  const expMs = parseUtcTimestampMs(row?.expires_at);
  if (!row || row.status !== "ISSUED" || (expMs !== null && expMs <= Date.now())) {
    return { ok: false, reason: "unavailable" };
  }
  if (Number(row.claim_attempts) >= MAX_HANDSHAKE_CLAIM_ATTEMPTS) {
    return { ok: false, reason: "attempts_exceeded" };
  }
  const claimExpMs = parseUtcTimestampMs(row.claim_expires_at);
  if (claimExpMs !== null && claimExpMs > Date.now()) {
    return { ok: false, reason: "in_progress" };
  }
  return { ok: false, reason: "unavailable" };
}

export async function renewContinuationHandshakeClaim(
  env: Env,
  params: {
    userId: string;
    handshakeId: string;
    claimToken: string;
    leaseSeconds?: number;
  }
): Promise<boolean> {
  if (!env?.DB) return false;
  const leaseSec = Math.max(30, params.leaseSeconds ?? HANDSHAKE_CLAIM_LEASE_SECONDS);
  const claimExpiresAt = new Date(Date.now() + leaseSec * 1000).toISOString();
  const res = await env.DB.prepare(
    `UPDATE dag_handshakes
     SET claim_expires_at = ?
     WHERE handshake_id = ? AND user_id = ?
       AND status = 'ISSUED'
       AND claim_token = ?
       AND claim_expires_at IS NOT NULL
       AND datetime(claim_expires_at) > datetime('now')
       AND datetime(expires_at) > datetime('now')`
  )
    .bind(claimExpiresAt, params.handshakeId, params.userId, params.claimToken)
    .run();
  return !!(res.meta?.changes && res.meta.changes > 0);
}

export async function releaseContinuationHandshakeClaim(
  env: Env,
  params: {
    userId: string;
    handshakeId: string;
    claimToken: string;
  }
): Promise<boolean> {
  if (!env?.DB) return false;
  const res = await env.DB.prepare(
    `UPDATE dag_handshakes
     SET claim_token = NULL,
         claim_expires_at = NULL
     WHERE handshake_id = ? AND user_id = ?
       AND status = 'ISSUED'
       AND claim_token = ?`
  )
    .bind(params.handshakeId, params.userId, params.claimToken)
    .run();
  return !!(res.meta?.changes && res.meta.changes > 0);
}

export async function abortClaimedContinuationHandshake(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    runId?: string;
    handshakeId: string;
    claimToken: string;
    outcome: "FAILED" | "ABORTED";
    failureStatus: number;
    failureCode: string;
    failureMessage: string;
  }
): Promise<boolean> {
  if (!env?.DB) return false;
  try {
    const statements: D1PreparedStatement[] = [
      env.DB.prepare(
        `UPDATE dag_handshakes
         SET status = 'ABORTED',
             claim_token = NULL,
             claim_expires_at = NULL
         WHERE handshake_id = ? AND user_id = ? AND session_id = ?
           AND status = 'ISSUED'
           AND claim_token = ?
           AND claim_expires_at IS NOT NULL
           AND datetime(claim_expires_at) > datetime('now')`
      ).bind(params.handshakeId, params.userId, params.sessionId, params.claimToken)
    ];

    if (params.runId) {
      statements.push(
        env.DB.prepare(
          `UPDATE dag_run_plans
           SET commit_state = ?,
               status = ?,
               failure_status = ?,
               failure_code = ?,
               failure_message = ?,
               client_commit_nonce_hash = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE user_id = ? AND session_id = ? AND run_id = ?
             AND commit_state = 'PENDING'
             AND changes() = 1`
        ).bind(
          params.outcome,
          params.outcome,
          params.failureStatus,
          params.failureCode,
          params.failureMessage,
          params.userId,
          params.sessionId,
          params.runId
        )
      );
      statements.push(
        env.DB.prepare(
          `UPDATE chat_session_states
           SET active_run_id = NULL,
               active_client_op_id = NULL,
               occupancy_phase = NULL,
               lock_expires_at = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE user_id = ? AND session_id = ? AND active_run_id = ? AND deleted_at IS NULL
             AND EXISTS (
               SELECT 1 FROM dag_run_plans p
               WHERE p.user_id = ? AND p.session_id = ? AND p.run_id = ?
                 AND p.commit_state IN ('FAILED', 'ABORTED')
             )`
        ).bind(
          params.userId,
          params.sessionId,
          params.runId,
          params.userId,
          params.sessionId,
          params.runId
        )
      );
    }

    const batchRes = await env.DB.batch(statements);
    return !!(batchRes?.[0]?.meta?.changes && batchRes[0].meta.changes > 0);
  } catch (err) {
    console.error("[SessionState] abortClaimedContinuationHandshake failed:", err);
    return false;
  }
}

/**
 * Records per-stage idempotent compute billing reservation inside D1 with trigger enforcement.
 */
export async function reservePhaseCredits(
  env: Env,
  userId: string,
  runId: string,
  phase: string,
  operationId: string,
  amount: number,
  handshakeId?: string,
  takeoverSessionId?: string,
  resumeSessionId?: string,
  handshakeClaimToken?: string
): Promise<"reserved" | "insufficient_quota" | "conflict"> {
  try {
    const result = await env.DB.prepare(
      "INSERT INTO phase_reservations (user_id, run_id, phase, operation_id, amount, handshake_id, takeover_session_id, resume_session_id, resume_lock_expires_at, handshake_claim_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, run_id, phase, operation_id) DO NOTHING"
    )
      .bind(
        userId,
        runId,
        phase,
        operationId,
        amount,
        handshakeId ?? null,
        takeoverSessionId ?? null,
        resumeSessionId ?? null,
        resumeSessionId
          ? new Date(Date.now() + DEFAULT_EXECUTING_LEASE_SECONDS * 1000).toISOString()
          : null,
        handshakeClaimToken ?? null
      )
      .run();
    return result.meta.changes ? "reserved" : "conflict";
  } catch (err) {
    const message = String(err) + String((err as Error)?.cause);
    if (message.includes("insufficient_quota")) return "insufficient_quota";
    if (
      /handshake_unavailable|ownership_unavailable|phase_closed|continuation_unavailable/.test(
        message
      )
    )
      return "conflict";
    throw err;
  }
}

interface BillingPhaseParams {
  userId: string;
  runId: string;
  phase: string;
  actualCost: number;
  reservedCredits: number;
  templateNameZh?: string;
  detailLabel?: string;
}

export async function settleRunBillingPhase(
  env: Env,
  params: BillingPhaseParams,
  fromQueue = false
): Promise<boolean> {
  if (!env?.DB) return false;
  const { userId, runId, phase, actualCost, reservedCredits } = params;
  const key = [userId, runId, phase] as const;
  const pending = fromQueue
    ? "EXISTS (SELECT 1 FROM pending_billing_settlements WHERE user_id = ? AND run_id = ? AND phase = ?)"
    : "1";
  const gateArgs = fromQueue ? key : [];
  try {
    const statements = [
      env.DB.prepare(
        `INSERT INTO run_billing_settlements (user_id, run_id, phase, amount, reserved_credits)
         SELECT ?, ?, ?, ?, ? WHERE ${pending}`
      ).bind(...key, actualCost, reservedCredits, ...gateArgs)
    ];
    const refundDelta = reservedCredits - actualCost;
    const detailText = params.detailLabel || `执行模板: ${params.templateNameZh}`;
    if (refundDelta < 0) {
      const extraDue = Math.abs(refundDelta);
      // Compute actual charged amount and post-deduction balance atomically inside the same D1 batch
      // BEFORE updating users.credits, so concurrent settlements never read a stale balance.
      if (actualCost > 0) {
        statements.push(
          env.DB.prepare(
            `INSERT INTO credit_ledger
             (ledger_id, user_id, category, amount, balance, title, detail, related_id, created_at)
             SELECT ?, ?, 'compute_cost', -(? + MIN(?, COALESCE(u.credits, 0))), MAX(0, COALESCE(u.credits, 0) - ?), 'DAG智能编排调用', ?, ?, datetime('now')
             FROM users u
             WHERE u.user_id = ? AND ${pending}`
          ).bind(
            crypto.randomUUID(),
            userId,
            reservedCredits,
            extraDue,
            extraDue,
            detailText,
            runId,
            userId,
            ...gateArgs
          )
        );
      }
      statements.push(
        env.DB.prepare(
          `UPDATE users SET credits = MAX(0, credits - ?) WHERE user_id = ? AND ${pending}`
        ).bind(extraDue, userId, ...gateArgs)
      );
    } else {
      if (refundDelta > 0) {
        statements.push(
          env.DB.prepare(
            `UPDATE users SET credits = credits + ? WHERE user_id = ? AND ${pending}`
          ).bind(refundDelta, userId, ...gateArgs)
        );
      }
      if (actualCost > 0) {
        statements.push(
          env.DB.prepare(
            `INSERT INTO credit_ledger
             (ledger_id, user_id, category, amount, balance, title, detail, related_id, created_at)
             SELECT ?, ?, 'compute_cost', ?, (SELECT credits FROM users WHERE user_id = ?), 'DAG智能编排调用', ?, ?, datetime('now')
             WHERE ${pending}`
          ).bind(crypto.randomUUID(), userId, -actualCost, userId, detailText, runId, ...gateArgs)
        );
      }
    }
    await env.DB.batch(statements);
    return true;
  } catch (err) {
    // A conflicting plain INSERT rolls back the batch, including balance and ledger writes.
    try {
      const existing = await env.DB.prepare(
        "SELECT amount, reserved_credits FROM run_billing_settlements WHERE user_id = ? AND run_id = ? AND phase = ?"
      )
        .bind(...key)
        .first<{ amount: number; reserved_credits: number | null }>();
      if (
        existing &&
        existing.amount === actualCost &&
        (existing.reserved_credits == null || existing.reserved_credits === reservedCredits)
      ) {
        return true;
      }
    } catch (lookupErr) {
      console.error("[BillingPhase] Failed to confirm prior settlement:", lookupErr);
    }
    console.error(`[BillingPhase] Failed to settle phase=${phase} run=${runId}:`, err);
    return false;
  }
}

export async function settleOrQueueBillingPhase(
  env: Env,
  params: BillingPhaseParams
): Promise<"settled" | "pending" | "unconfirmed"> {
  if ((await settleRunBillingPhase(env, params)) || (await settleRunBillingPhase(env, params))) {
    return "settled";
  }
  try {
    await env.DB.prepare(
      `INSERT INTO pending_billing_settlements
       (user_id, run_id, phase, actual_cost, reserved_credits, detail_label)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, run_id, phase) DO NOTHING`
    )
      .bind(
        params.userId,
        params.runId,
        params.phase,
        params.actualCost,
        params.reservedCredits,
        params.detailLabel || `执行模板: ${params.templateNameZh}`
      )
      .run();
    return "pending";
  } catch (err) {
    console.error(
      `[BillingPhase] Could not persist unsettled phase=${params.phase} run=${params.runId}:`,
      err
    );
    return "unconfirmed";
  }
}

export async function getBillingQueueStatus(env: Env) {
  const queue = await env.DB.prepare(
    `SELECT COUNT(*) AS remaining, MIN(created_at) AS oldest_created_at,
            CAST(strftime('%s', 'now') - strftime('%s', MIN(created_at)) AS INTEGER) AS oldest_age_seconds
     FROM pending_billing_settlements`
  ).first<{
    remaining: number;
    oldest_created_at: string | null;
    oldest_age_seconds: number | null;
  }>();
  return {
    remaining: Number(queue?.remaining ?? 0),
    oldest_created_at: queue?.oldest_created_at ?? null,
    oldest_age_seconds: queue?.oldest_age_seconds ?? null
  };
}

export async function retryPendingBillingSettlements(env: Env) {
  // Close abandoned PENDING runs once their lease, recovery grace window, and any active handshakes have expired.
  await env.DB.prepare(
    `UPDATE dag_run_plans AS p SET commit_state='ABORTED', status='ABORTED',
       failure_code='session_lock_expired', failure_status=409, client_commit_nonce_hash=NULL,
       updated_at=CURRENT_TIMESTAMP
     WHERE p.commit_state='PENDING'
       AND (
         (
           EXISTS (SELECT 1 FROM phase_reservations r WHERE r.user_id=p.user_id AND r.run_id=p.run_id)
           AND (
             EXISTS (
               SELECT 1 FROM phase_reservations r
               WHERE r.user_id=p.user_id AND r.run_id=p.run_id
               GROUP BY r.run_id
               HAVING datetime(MAX(r.created_at)) < datetime('now', '-1 day')
             )
             OR (
               NOT EXISTS (
                 SELECT 1 FROM chat_session_states s
                 WHERE s.user_id=p.user_id AND s.session_id=p.session_id AND s.active_run_id=p.run_id
                   AND s.deleted_at IS NULL
                   AND datetime(s.lock_expires_at, '+15 minutes') > datetime('now')
               )
               AND NOT EXISTS (
                 SELECT 1 FROM dag_handshakes h
                 WHERE h.user_id=p.user_id AND h.session_id=p.session_id AND h.status='ISSUED'
                   AND datetime(h.expires_at, '+5 minutes') > datetime('now')
               )
               AND datetime(COALESCE(p.updated_at, p.created_at), '+15 minutes') <= datetime('now')
             )
           )
         )
         OR (
           p.exec_owner='BROWSER_TAIL' AND p.status='RUNNING'
           AND NOT EXISTS (SELECT 1 FROM phase_reservations r WHERE r.user_id=p.user_id AND r.run_id=p.run_id)
           AND EXISTS (
             SELECT 1 FROM chat_session_states s
             WHERE s.user_id=p.user_id AND s.session_id=p.session_id AND s.active_run_id=p.run_id
               AND s.deleted_at IS NULL AND s.occupancy_phase='EXECUTING'
               AND julianday(s.lock_expires_at)<=julianday('now')
           )
         )
       )
       AND NOT EXISTS (SELECT 1 FROM chat_session_states s WHERE s.user_id=p.user_id AND s.session_id=p.session_id
         AND s.active_run_id=p.run_id AND datetime(s.lock_expires_at)>datetime('now'))`
  ).run();
  await env.DB.prepare(
    `INSERT INTO pending_billing_settlements (user_id,run_id,phase,actual_cost,reserved_credits,detail_label)
    SELECT r.user_id,r.run_id,r.phase,0,SUM(r.amount),'未完成的运行'
    FROM phase_reservations r LEFT JOIN dag_run_plans p ON p.user_id=r.user_id AND p.run_id=r.run_id
    WHERE p.commit_state IN ('FAILED','ABORTED') OR
      (p.run_id IS NULL AND (r.run_id NOT LIKE 'legacy:%' OR datetime(r.created_at)<datetime('now','-1 day')))
    GROUP BY r.user_id,r.run_id,r.phase ON CONFLICT(user_id,run_id,phase) DO NOTHING`
  ).run();
  await env.DB.prepare(
    `INSERT INTO pending_billing_settlements (user_id,run_id,phase,actual_cost,reserved_credits,detail_label)
    SELECT r.user_id,r.run_id,r.phase,SUM(r.amount),SUM(r.amount),'已提交运行滞留预占核扣'
    FROM phase_reservations r INNER JOIN dag_run_plans p ON p.user_id=r.user_id AND p.run_id=r.run_id
    WHERE p.commit_state='COMMITTED'
    GROUP BY r.user_id,r.run_id,r.phase ON CONFLICT(user_id,run_id,phase) DO NOTHING`
  ).run();
  const rows = await env.DB.prepare(
    `SELECT user_id, run_id, phase, actual_cost, reserved_credits, detail_label
     FROM pending_billing_settlements
     ORDER BY COALESCE(last_attempt_at, created_at), created_at, user_id, run_id, phase
     LIMIT 50`
  ).all<{
    user_id: string;
    run_id: string;
    phase: string;
    actual_cost: number;
    reserved_credits: number;
    detail_label: string;
  }>();
  let failed = 0;
  for (const row of rows.results) {
    const settled = await settleRunBillingPhase(
      env,
      {
        userId: row.user_id,
        runId: row.run_id,
        phase: row.phase,
        actualCost: row.actual_cost,
        reservedCredits: row.reserved_credits,
        detailLabel: row.detail_label
      },
      true
    );
    if (settled) {
      await env.DB.prepare(
        "DELETE FROM pending_billing_settlements WHERE user_id = ? AND run_id = ? AND phase = ?"
      )
        .bind(row.user_id, row.run_id, row.phase)
        .run();
      continue;
    }

    // Reconcile against authoritative phase_reservations in case reserveAdditional() raced with cancel()
    let reconciled = false;
    try {
      const sumRow = await env.DB.prepare(
        "SELECT COALESCE(SUM(amount), 0) AS total FROM phase_reservations WHERE user_id = ? AND run_id = ? AND phase = ?"
      )
        .bind(row.user_id, row.run_id, row.phase)
        .first<{ total: number }>();
      const actualReserved = Number(sumRow?.total ?? row.reserved_credits);
      if (actualReserved > 0 && actualReserved !== row.reserved_credits) {
        const clampedActual = Math.min(row.actual_cost, actualReserved);
        await env.DB.prepare(
          "UPDATE pending_billing_settlements SET reserved_credits = ?, actual_cost = ? WHERE user_id = ? AND run_id = ? AND phase = ?"
        )
          .bind(actualReserved, clampedActual, row.user_id, row.run_id, row.phase)
          .run();
        if (
          await settleRunBillingPhase(
            env,
            {
              userId: row.user_id,
              runId: row.run_id,
              phase: row.phase,
              actualCost: clampedActual,
              reservedCredits: actualReserved,
              detailLabel: row.detail_label
            },
            true
          )
        ) {
          await env.DB.prepare(
            "DELETE FROM pending_billing_settlements WHERE user_id = ? AND run_id = ? AND phase = ?"
          )
            .bind(row.user_id, row.run_id, row.phase)
            .run();
          reconciled = true;
        }
      } else if (actualReserved === 0) {
        const alreadySettled = await env.DB.prepare(
          "SELECT 1 AS ok FROM run_billing_settlements WHERE user_id = ? AND run_id = ? AND phase = ?"
        )
          .bind(row.user_id, row.run_id, row.phase)
          .first<{ ok: number }>();
        if (alreadySettled) {
          await env.DB.prepare(
            "DELETE FROM pending_billing_settlements WHERE user_id = ? AND run_id = ? AND phase = ?"
          )
            .bind(row.user_id, row.run_id, row.phase)
            .run();
          reconciled = true;
        }
      }
    } catch (err) {
      console.warn("[BillingRetry] Could not reconcile a pending settlement:", err);
    }

    if (!reconciled) {
      await env.DB.prepare(
        "UPDATE pending_billing_settlements SET last_attempt_at = CURRENT_TIMESTAMP WHERE user_id = ? AND run_id = ? AND phase = ?"
      )
        .bind(row.user_id, row.run_id, row.phase)
        .run();
      failed++;
    }
  }

  const result = {
    attempted: rows.results.length,
    settled: rows.results.length - failed,
    failed,
    ...(await getBillingQueueStatus(env))
  };
  if (failed || (result.oldest_age_seconds ?? 0) >= 3600) {
    console.warn("[BillingRetry] Pending settlements need attention", result);
  } else if (result.attempted) {
    console.info("[BillingRetry] Settlement recovery completed", result);
  }
  return result;
}

export async function saveCloudTailResult(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    runId: string;
    finalOutput: string;
    generatedMedia: MediaArtifact[];
    perceptualCacheUpdates: PerceptualCacheEntry[];
  }
): Promise<{ ok: true; tailResultHash: string } | { ok: false }> {
  if (!env?.DB) return { ok: false };
  try {
    const payload = {
      finalOutput: params.finalOutput,
      generatedMedia: params.generatedMedia || [],
      perceptualCacheUpdates: params.perceptualCacheUpdates || []
    };
    const tailHash = await computeTailResultHash({
      finalOutput: params.finalOutput,
      generatedMedia: params.generatedMedia || []
    });
    const res = await env.DB.prepare(
      `UPDATE dag_run_plans
       SET tail_result_json = ?,
           tail_result_hash = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND run_id = ? AND session_id = ?
         AND exec_owner IN ('CLOUD', 'CLOUD_FAILOVER')
         AND commit_state = 'PENDING'`
    )
      .bind(JSON.stringify(payload), tailHash, params.userId, params.runId, params.sessionId)
      .run();
    return res.meta?.changes && res.meta.changes > 0
      ? { ok: true, tailResultHash: tailHash }
      : { ok: false };
  } catch (err) {
    console.error("[SessionState] saveCloudTailResult failed:", err);
    return { ok: false };
  }
}

/**
 * Atomic per-attempt CAS commit into D1 session Git DAG.
 * Zero side effects across every table if Statement 0 fails (conflict, takeover, or deleted session).
 */
export async function commitAuthoritativeSessionTurn(
  env: Env,
  params: {
    userId: string;
    sessionId: string;
    runId: string;
    envelope: UnifiedProtocolEnvelope;
    dag: InstantiatedDAG;
    finalOutput: string;
    generatedMedia: MediaArtifact[];
    perceptualCacheUpdates: PerceptualCacheEntry[];
    authMode: "cloud" | "browser_tail";
    verifyStagedMedia?: boolean;
    clientCommitToken?: string;
    serverTrustedGeneratedMedia?: MediaArtifact[];
    serverTrustedPerceptualUpdates?: PerceptualCacheEntry[];
    isReRun?: boolean;
    baseCommitId?: string;
    expectedParentCommitId?: string | null;
    expectedBaseRevision?: number | null;
    topicOverride?: string;
  }
): Promise<CommitTurnResult> {
  if (!env?.DB || !params.sessionId || !params.userId) {
    return {
      ok: false,
      code: "storage_error",
      retryable: true,
      message: "会话存储服务不可用。"
    };
  }

  const { userId, sessionId, runId, envelope, dag, finalOutput } = params;
  const intentOp = dag.reasoning_trace?.intent_state ?? null;
  const targetBranchId = dag.reasoning_trace?.target_branch_id || "main";
  const isReRun = !!params.isReRun;

  let nonceHash: string | null = null;
  if (params.authMode === "browser_tail") {
    if (!params.clientCommitToken) {
      return {
        ok: false,
        code: "invalid_credentials",
        retryable: false,
        message: "缺少端侧尾节点提交凭据。"
      };
    }
    nonceHash = await sha256Hex(params.clientCommitToken);
  }

  const incomingHash = await computeTailResultHash({
    finalOutput,
    generatedMedia: params.generatedMedia || []
  });

  try {
    // 1. Pre-check deleted tombstone & existing plan commit_state (for safe idempotent replay)
    const stateRow = await env.DB.prepare(
      "SELECT version, deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
      .bind(userId, sessionId)
      .first<{ version: number; deleted_at: string | null }>();

    if (stateRow?.deleted_at) {
      return {
        ok: false,
        code: "session_deleted",
        retryable: false,
        message: "会话已被删除，禁止提交状态。"
      };
    }

    const planRow = await env.DB.prepare(
      `SELECT commit_state, status, exec_owner, client_commit_nonce_hash, tail_result_hash,
              is_rerun, base_commit_id, expected_parent_commit_id, expected_base_revision
       FROM dag_run_plans
       WHERE user_id = ? AND run_id = ? AND session_id = ?`
    )
      .bind(userId, runId, sessionId)
      .first<any>();

    if (!planRow) {
      return {
        ok: false,
        code: "invalid_credentials",
        retryable: false,
        message: "未找到对应的服务端冻结计划。"
      };
    }

    if (planRow.commit_state === "COMMITTED") {
      if (planRow.tail_result_hash === incomingHash) {
        const snap = await loadAuthoritativeSessionState(env, userId, sessionId);
        return { ok: true, snapshot: snap, idempotentReplay: true };
      }
      return {
        ok: false,
        code: "conflicting_payload",
        retryable: false,
        message: "该运行已完成提交，拒绝使用不同输出重复覆盖。"
      };
    }

    if (planRow.commit_state === "FAILED" || planRow.commit_state === "ABORTED") {
      return {
        ok: false,
        code: "invalid_credentials",
        retryable: false,
        message: "该运行已失败或已被用户放弃，无法再提交。"
      };
    }

    if (params.authMode === "browser_tail") {
      if (planRow.exec_owner !== "BROWSER_TAIL" || planRow.client_commit_nonce_hash !== nonceHash) {
        return {
          ok: false,
          code: "already_taken_over",
          retryable: false,
          message: "端侧交付凭据已失效或该运行已被云端备用链路接管。"
        };
      }
    }

    const effIsReRun = Number(planRow.is_rerun || 0) === 1 || isReRun;
    const effBaseCommitId = planRow.base_commit_id || params.baseCommitId || "";
    const effExpectedParent =
      planRow.expected_parent_commit_id !== undefined
        ? planRow.expected_parent_commit_id
        : (params.expectedParentCommitId ?? null);
    const effExpectedBaseRev =
      planRow.expected_base_revision !== null && planRow.expected_base_revision !== undefined
        ? Number(planRow.expected_base_revision)
        : (params.expectedBaseRevision ?? null);

    // 2. Load snapshot only for computing derived fields & source_refs
    const snapshot = await loadAuthoritativeSessionState(env, userId, sessionId);
    const now = Date.now();
    const summaryText = finalOutput.replace(/\s+/g, " ").trim().slice(0, 600);
    const attemptId = crypto.randomUUID();
    const generatedMedia =
      params.authMode === "cloud"
        ? params.generatedMedia || []
        : params.serverTrustedGeneratedMedia || [];
    // A late retry can outlive an object. Read only one byte before promoting any assets.
    // R2 exceptions take the existing retryable storage_error path.
    if (params.verifyStagedMedia || planRow.status === "AWAITING_COMMIT") {
      for (const media of generatedMedia) {
        const object = media.r2_key
          ? await env.R2.get(media.r2_key, { range: { offset: 0, length: 1 } })
          : null;
        if (
          !object ||
          !(await object.arrayBuffer()).byteLength ||
          (media.file_size > 0 && object.size !== media.file_size)
        ) {
          return {
            ok: false,
            code: "asset_unavailable",
            retryable: false,
            message: "生成的媒体文件已不可用，无法保存本次结果。"
          };
        }
      }
    }
    const tailPayloadJson = JSON.stringify({
      finalOutput,
      generatedMedia: params.generatedMedia || [],
      generatedAssetIds: Array.from(new Set(generatedMedia.map((media) => media.asset_id))),
      perceptualCacheUpdates: params.perceptualCacheUpdates || []
    });

    // 3. Stage any oversized Shift-Left text_doc body (>16KB) into R2 BEFORE batch
    const introducedAssets = (envelope.assets_manifest || []).filter((a) => a.is_new);
    const docTextStorageMap = new Map<
      string,
      { inlineText: string | null; textR2Key: string | null; sourceDigest: string }
    >();
    const DOC_INLINE_MAX_BYTES = 16 * 1024;
    const maxExistingRound = Object.values(snapshot.commits || {}).reduce((max, c) => {
      const ri = Number(c?.round_index);
      return Number.isFinite(ri) && ri > max ? Math.floor(ri) : max;
    }, snapshot.commit_order.length);
    const rawEnvelopeRound = Number(envelope.round_index);
    const effRoundIndex =
      Number.isFinite(rawEnvelopeRound) && rawEnvelopeRound >= 1
        ? Math.floor(rawEnvelopeRound)
        : effIsReRun && snapshot.commits[effBaseCommitId]?.round_index
          ? Math.max(1, Math.floor(Number(snapshot.commits[effBaseCommitId].round_index)))
          : maxExistingRound + 1;
    for (const a of introducedAssets) {
      if (a.in_memory_text && a.asset_id !== "virtual-text-asset") {
        const digest = await sha256Hex(a.in_memory_text);
        const textBytes = new TextEncoder().encode(a.in_memory_text);
        if (textBytes.byteLength > DOC_INLINE_MAX_BYTES && env.R2) {
          const cleanSess = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
          const textR2Key = `tmp/${userId}/docs/${cleanSess}/${a.asset_id}_${runId}_${digest}.txt`;
          await stageOversizedUploadedDocumentText(env, {
            userId,
            sessionId,
            assetId: a.asset_id,
            filename: a.filename || a.asset_id,
            mimeType: a.mime_type || "text/plain",
            textR2Key,
            sourceDigest: digest,
            fileSize: textBytes.byteLength,
            introducedRound: effRoundIndex
          });
          await env.R2.put(textR2Key, textBytes, {
            httpMetadata: { contentType: "text/plain; charset=utf-8" },
            customMetadata: { userId, sessionId, assetId: a.asset_id, runId }
          });
          docTextStorageMap.set(a.asset_id, {
            inlineText: null,
            textR2Key,
            sourceDigest: digest
          });
        } else {
          docTextStorageMap.set(a.asset_id, {
            inlineText: a.in_memory_text,
            textR2Key: null,
            sourceDigest: digest
          });
        }
      }
    }

    // Re-ensure chat_session_states row exists safely (does nothing if already active)
    await ensureActiveSessionState(env, userId, sessionId);

    const statements: D1PreparedStatement[] = [];
    const expectedParentForGate = intentOp === "DETACH_RESET" ? null : effExpectedParent;
    const expectedRevForGate = effExpectedBaseRev ?? 1;

    // Build constant-parameter JSON preconditions for Stmt 0 using SQLite json_each(?)
    // so any number of legal attachments (up to 32) stays well within D1's 100 bind-parameter limit
    // while keeping every asset precondition inside the single atomic CAS batch transaction.
    const introducedAssetsForCommit = effIsReRun
      ? []
      : introducedAssets.filter(
          (a) => (a.r2_key || a.asset_id) && a.asset_id !== "virtual-text-asset"
        );
    const stagedAssetExpectations: Array<{ id: string; r2: string; d: string }> = [];
    const nonStagedAssetIds: string[] = [];
    for (const a of introducedAssetsForCommit) {
      const docStorage = docTextStorageMap.get(a.asset_id);
      if (docStorage?.textR2Key) {
        stagedAssetExpectations.push({
          id: a.asset_id,
          r2: docStorage.textR2Key,
          d: docStorage.sourceDigest
        });
      } else {
        nonStagedAssetIds.push(a.asset_id);
      }
    }
    const assetGateClauses: string[] = [];
    const assetGateBinds: unknown[] = [];
    if (stagedAssetExpectations.length > 0) {
      assetGateClauses.push(
        `AND NOT EXISTS (
           SELECT 1 FROM json_each(?) req
           WHERE NOT EXISTS (
             SELECT 1 FROM session_assets sa
             WHERE sa.user_id = chat_session_states.user_id
               AND sa.session_id = chat_session_states.session_id
               AND sa.asset_id = json_extract(req.value, '$.id')
               AND sa.origin = 'upload'
               AND sa.status = 'STAGING'
               AND sa.text_r2_key = json_extract(req.value, '$.r2')
               AND sa.source_digest = json_extract(req.value, '$.d')
           )
         )`
      );
      assetGateBinds.push(JSON.stringify(stagedAssetExpectations));
    }
    if (nonStagedAssetIds.length > 0) {
      assetGateClauses.push(
        `AND NOT EXISTS (
           SELECT 1 FROM json_each(?) req
           INNER JOIN session_assets sa
             ON sa.user_id = chat_session_states.user_id
            AND sa.asset_id = req.value
           WHERE sa.status = 'COMMITTED'
              OR (sa.session_id != chat_session_states.session_id AND sa.session_id != '__UNBOUND__')
              OR sa.origin != 'upload'
              OR (sa.status = 'STAGING' AND sa.text_r2_key IS NOT NULL)
         )`
      );
      assetGateBinds.push(JSON.stringify(nonStagedAssetIds));
    }

    // Stmt 0: Per-attempt CAS write gate verifying run PENDING + exec_owner + nonce + not deleted + occupancy owner + branch head / base revision + introduced asset preconditions.
    // Occupancy invariant:
    // - EXECUTING requires an unexpired lease (lock_expires_at IS NULL or > now).
    // - AWAITING_COMMIT intentionally allows late Retry Save even after lock_expires_at elapses,
    //   provided NO newer run has taken over (active_run_id = runId), the session is NOT deleted,
    //   dag_run_plans is still PENDING with matching owner/nonce, and branch head/revision CAS holds.
    statements.push(
      env.DB.prepare(
        `UPDATE chat_session_states
         SET version = version + 1,
             active_branch_id = CASE WHEN ? = 1 THEN active_branch_id ELSE ? END,
             last_tx_attempt_id = ?,
             active_run_id = NULL,
             active_client_op_id = NULL,
             occupancy_phase = NULL,
             lock_expires_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ?
           AND session_id = ?
           AND deleted_at IS NULL
           AND EXISTS (
             SELECT 1 FROM dag_run_plans p
             WHERE p.user_id = ? AND p.run_id = ? AND p.session_id = ?
               AND p.commit_state = 'PENDING'
               AND (
                 (? = 'browser_tail' AND p.exec_owner = 'BROWSER_TAIL' AND p.client_commit_nonce_hash = ?)
                 OR (? = 'cloud' AND p.exec_owner IN ('CLOUD', 'CLOUD_FAILOVER'))
               )
           )
           AND (
             (? = 1 AND EXISTS (
               SELECT 1 FROM session_commits c
               WHERE c.user_id = ? AND c.session_id = ? AND c.commit_id = ? AND c.revision = ?
             ))
             OR (? = 0 AND COALESCE(
               (SELECT b.head_commit_id FROM session_branches b
                WHERE b.user_id = ? AND b.session_id = ? AND b.branch_id = ?), ''
             ) = COALESCE(?, ''))
           )
           AND active_run_id = ?
           AND (
             (occupancy_phase = 'EXECUTING' AND (lock_expires_at IS NULL OR datetime(lock_expires_at) > datetime('now')))
             OR occupancy_phase = 'AWAITING_COMMIT'
           )
           ${assetGateClauses.join("\n           ")}`
      ).bind(
        effIsReRun ? 1 : 0,
        targetBranchId,
        attemptId,
        userId,
        sessionId,
        userId,
        runId,
        sessionId,
        params.authMode,
        nonceHash,
        params.authMode,
        effIsReRun ? 1 : 0,
        userId,
        sessionId,
        effBaseCommitId,
        expectedRevForGate,
        effIsReRun ? 1 : 0,
        userId,
        sessionId,
        targetBranchId,
        expectedParentForGate || "",
        runId,
        ...assetGateBinds
      )
    );

    const gateSubquery = `EXISTS (
      SELECT 1 FROM chat_session_states s
      WHERE s.user_id = ? AND s.session_id = ? AND s.last_tx_attempt_id = ? AND s.deleted_at IS NULL
    )`;

    // Stmt 1..k: Scoped L1 Perceptual Cache (server-derived ONLY; browser_tail uses server-persisted Phase 1 entries)
    const cacheEntries =
      params.authMode === "cloud"
        ? params.perceptualCacheUpdates || []
        : params.serverTrustedPerceptualUpdates || [];
    for (const entry of cacheEntries) {
      const scope = entry.task_scope || "objective_full";
      const promptDigest = entry.prompt_digest || "default";
      const perceptKey = await computeScopedPerceptKey({
        userId,
        sessionId,
        sourceDigest: entry.source_digest,
        roleId: entry.role_id,
        modelId: entry.model_id,
        taskScope: scope,
        promptDigest
      });
      statements.push(
        env.DB.prepare(
          `INSERT INTO asset_perceptual_cache
           (percept_key, user_id, session_id, source_digest, modality, role_id, model_id, task_scope, prompt_digest, extracted_text, summary_snippet, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${gateSubquery}
           ON CONFLICT(user_id, session_id, percept_key) DO UPDATE SET
             extracted_text = excluded.extracted_text,
             summary_snippet = excluded.summary_snippet,
             updated_at = excluded.updated_at`
        ).bind(
          perceptKey,
          userId,
          sessionId,
          entry.source_digest,
          entry.modality,
          entry.role_id,
          entry.model_id,
          scope,
          promptDigest,
          entry.extracted_text,
          entry.summary_snippet,
          entry.updated_at || now,
          userId,
          sessionId,
          attemptId
        )
      );
    }

    // Promote generated media from STAGING -> COMMITTED (cloud or server-persisted Phase 1 media before browser_tail)
    const generatedAssetIds: string[] = [];
    for (const gm of generatedMedia) {
      generatedAssetIds.push(gm.asset_id);
      const gmBranch = effIsReRun
        ? snapshot.commits[effBaseCommitId]?.branch_id || targetBranchId
        : targetBranchId;
      const gmCommit = effIsReRun ? effBaseCommitId || runId : runId;
      const gmExt = inferGeneratedAssetExtension(gm.mime_type, gm.modality);
      statements.push(
        env.DB.prepare(
          `INSERT INTO session_assets
           (asset_id, session_id, user_id, branch_id, commit_id, filename, modality, mime_type, file_size, r2_key, source_digest, origin, introduced_round, status, summary_snippet)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'generated', ?, 'COMMITTED', ?
           WHERE ${gateSubquery}
           ON CONFLICT(user_id, asset_id) DO UPDATE SET
             session_id = excluded.session_id,
             branch_id = excluded.branch_id,
             commit_id = excluded.commit_id,
             filename = CASE
               WHEN session_assets.filename IS NULL OR session_assets.filename = '' OR session_assets.filename LIKE '%.bin'
               THEN excluded.filename
               ELSE session_assets.filename
             END,
             mime_type = excluded.mime_type,
             r2_key = excluded.r2_key,
             source_digest = excluded.source_digest,
             introduced_round = excluded.introduced_round,
             status = 'COMMITTED',
             summary_snippet = excluded.summary_snippet
           WHERE session_assets.user_id = excluded.user_id
             AND (session_assets.session_id = excluded.session_id OR session_assets.session_id = '__UNBOUND__')`
        ).bind(
          gm.asset_id,
          sessionId,
          userId,
          gmBranch,
          gmCommit,
          `${gm.asset_id}.${gmExt}`,
          gm.modality,
          gm.mime_type,
          gm.file_size,
          gm.r2_key,
          gm.source_digest,
          effRoundIndex,
          `AI生成 ${gm.modality}`,
          userId,
          sessionId,
          attemptId
        )
      );
    }

    if (effIsReRun) {
      const baseCommit = snapshot.commits[effBaseCommitId];
      if (!baseCommit) {
        return {
          ok: false,
          code: "version_conflict",
          retryable: false,
          message: "基准修订提交不存在，无法执行画布版本更新。"
        };
      }
      const nextRev = expectedRevForGate + 1;
      // Record current revision's authoritative generated assets on the commit
      const nextCommitGeneratedAssetIds = Array.from(new Set(generatedAssetIds));
      statements.push(
        env.DB.prepare(
          `UPDATE session_commits
           SET revision = ?, template_id = ?, output_summary = ?, generated_asset_ids_json = ?
           WHERE user_id = ? AND session_id = ? AND commit_id = ? AND revision = ? AND ${gateSubquery}`
        ).bind(
          nextRev,
          dag.template?.template_id || baseCommit.template_id || null,
          summaryText || baseCommit.output_summary,
          JSON.stringify(nextCommitGeneratedAssetIds),
          userId,
          sessionId,
          effBaseCommitId,
          expectedRevForGate,
          userId,
          sessionId,
          attemptId
        )
      );

      // Union new revision's generated assets into the branch lineage while preserving prior revisions
      const existingBranch = snapshot.branches[baseCommit.branch_id];
      const existingLineage = Array.isArray(existingBranch?.lineage_asset_ids)
        ? existingBranch.lineage_asset_ids
        : [];
      const mergedLineage = Array.from(
        new Set([...existingLineage, ...nextCommitGeneratedAssetIds])
      );

      if (summaryText || nextCommitGeneratedAssetIds.length > 0) {
        statements.push(
          env.DB.prepare(
            `UPDATE session_branches
             SET last_summary = CASE WHEN head_commit_id = ? AND ? != '' THEN ? ELSE last_summary END,
                 lineage_asset_ids = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE user_id = ? AND session_id = ? AND branch_id = ? AND ${gateSubquery}`
          ).bind(
            effBaseCommitId,
            summaryText,
            summaryText,
            JSON.stringify(mergedLineage),
            userId,
            sessionId,
            baseCommit.branch_id,
            userId,
            sessionId,
            attemptId
          )
        );
      }
    } else {
      // Normal Commit: promote uploaded assets & append single-parent CommitNode + branch head
      const ledgerById = new Map(snapshot.session_asset_ledger.map((a) => [a.asset_id, a]));
      const sourceRefs: SourceRefEntry[] = [];
      const mountedAssets: Array<{ asset_id: string; bind_mode: Exclude<AssetBindMode, "DROP"> }> =
        [];
      for (const b of dag.reasoning_trace?.mounted_asset_bindings || []) {
        if (b.bind_mode === "DROP") continue;
        mountedAssets.push({ asset_id: b.asset_id, bind_mode: b.bind_mode });
        const hist = ledgerById.get(b.asset_id);
        if (hist && hist.branch_id) {
          sourceRefs.push({
            asset_id: b.asset_id,
            branch_id: hist.branch_id,
            commit_id: hist.introduced_commit_id,
            bind_mode: b.bind_mode
          });
        }
      }

      const introducedAssetIds: string[] = [];
      for (const a of introducedAssets) {
        if (!a.r2_key && !a.asset_id) continue;
        if (a.asset_id === "virtual-text-asset") continue;
        introducedAssetIds.push(a.asset_id);
        const docStorage = docTextStorageMap.get(a.asset_id);
        const effDigest = docStorage?.sourceDigest || a.source_digest || a.r2_key || a.asset_id;
        statements.push(
          env.DB.prepare(
            `INSERT INTO session_assets
             (asset_id, session_id, user_id, branch_id, commit_id, filename, modality, mime_type, file_size, r2_key, source_digest, origin, introduced_round, status, summary_snippet, in_memory_text, text_r2_key)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'upload', ?, 'COMMITTED', ?, ?, ?
             WHERE ${gateSubquery}
             ON CONFLICT(user_id, asset_id) DO UPDATE SET
               session_id = excluded.session_id,
               branch_id = excluded.branch_id,
               commit_id = excluded.commit_id,
               filename = excluded.filename,
               origin = 'upload',
               introduced_round = excluded.introduced_round,
               source_digest = excluded.source_digest,
               status = 'COMMITTED',
               summary_snippet = excluded.summary_snippet,
               in_memory_text = COALESCE(excluded.in_memory_text, session_assets.in_memory_text),
               text_r2_key = COALESCE(excluded.text_r2_key, session_assets.text_r2_key)
             WHERE session_assets.user_id = excluded.user_id
               AND (session_assets.session_id = excluded.session_id OR session_assets.session_id = '__UNBOUND__')
               AND session_assets.origin = 'upload'
               AND (
                 (session_assets.status = 'UPLOADED' AND session_assets.text_r2_key IS NULL)
                 OR (
                   session_assets.status = 'STAGING'
                   AND excluded.text_r2_key IS NOT NULL
                   AND session_assets.text_r2_key = excluded.text_r2_key
                   AND session_assets.source_digest = excluded.source_digest
                 )
               )`
          ).bind(
            a.asset_id,
            sessionId,
            userId,
            targetBranchId,
            runId,
            a.filename || a.asset_id,
            a.modality,
            a.mime_type || "application/octet-stream",
            Math.max(0, Math.floor(a.file_size || 0)),
            a.r2_key || "",
            effDigest,
            effRoundIndex,
            a.summary_snippet || a.filename || "",
            docStorage?.inlineText ?? null,
            docStorage?.textR2Key ?? null,
            userId,
            sessionId,
            attemptId
          )
        );
      }

      const parentCommitId = expectedParentForGate || null;
      statements.push(
        env.DB.prepare(
          `INSERT INTO session_commits
           (commit_id, session_id, user_id, run_id, branch_id, parent_commit_id, source_refs_json, round_index, revision, intent_op, user_prompt, mounted_assets_json, introduced_asset_ids_json, generated_asset_ids_json, template_id, output_summary, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${gateSubquery}`
        ).bind(
          runId,
          sessionId,
          userId,
          runId,
          targetBranchId,
          parentCommitId,
          JSON.stringify(sourceRefs),
          effRoundIndex,
          intentOp,
          envelope.instruction_payload || "",
          JSON.stringify(mountedAssets),
          JSON.stringify(introducedAssetIds),
          JSON.stringify(generatedAssetIds),
          dag.template?.template_id || null,
          summaryText,
          now,
          userId,
          sessionId,
          attemptId
        )
      );

      const targetBranch = snapshot.branches[targetBranchId];
      const existingLineage = targetBranch?.lineage_asset_ids || [];
      const nextLineage = Array.from(
        new Set([...existingLineage, ...introducedAssetIds, ...generatedAssetIds])
      );
      const nextModalities = Array.from(
        new Set([
          ...(targetBranch?.dominant_modalities || []),
          ...(envelope.assets_manifest || [])
            .map((a) => a.modality)
            .filter((m) => m && m !== "text")
        ])
      );
      const topic =
        targetBranch?.topic ||
        params.topicOverride ||
        (envelope.instruction_payload || "").replace(/\s+/g, " ").trim().slice(0, 24) ||
        "主线任务";

      statements.push(
        env.DB.prepare(
          `INSERT INTO session_branches
           (session_id, branch_id, user_id, topic, head_commit_id, dominant_modalities, last_summary, lineage_asset_ids, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP
           WHERE ${gateSubquery}
           ON CONFLICT(user_id, session_id, branch_id) DO UPDATE SET
             topic = excluded.topic,
             head_commit_id = excluded.head_commit_id,
             dominant_modalities = excluded.dominant_modalities,
             last_summary = excluded.last_summary,
             lineage_asset_ids = excluded.lineage_asset_ids,
             updated_at = CURRENT_TIMESTAMP`
        ).bind(
          sessionId,
          targetBranchId,
          userId,
          topic,
          runId,
          JSON.stringify(nextModalities),
          summaryText,
          JSON.stringify(nextLineage),
          userId,
          sessionId,
          attemptId
        )
      );
    }

    // Final statement in batch: mark dag_run_plans COMMITTED ONLY when gate succeeded!
    statements.push(
      env.DB.prepare(
        `UPDATE dag_run_plans
         SET commit_state = 'COMMITTED',
             exec_owner = 'COMMITTED',
             client_commit_nonce_hash = NULL,
             tail_result_json = ?,
             tail_result_hash = ?,
             status = 'COMPLETED',
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND run_id = ? AND session_id = ? AND ${gateSubquery}`
      ).bind(tailPayloadJson, incomingHash, userId, runId, sessionId, userId, sessionId, attemptId)
    );

    const results = await env.DB.batch(statements);
    const gateChanges = Number(results?.[0]?.meta?.changes || 0);

    if (gateChanges === 0) {
      // Zero side effects occurred across every table; diagnose exact conflict cause
      const freshState = await env.DB.prepare(
        "SELECT deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
      )
        .bind(userId, sessionId)
        .first<{ deleted_at: string | null }>();
      if (freshState?.deleted_at) {
        return {
          ok: false,
          code: "session_deleted",
          retryable: false,
          message: "会话在提交期间被删除，本次状态提交已安全中止（0 写入）。"
        };
      }
      const freshPlan = await env.DB.prepare(
        "SELECT commit_state, exec_owner, tail_result_hash FROM dag_run_plans WHERE user_id = ? AND run_id = ? AND session_id = ?"
      )
        .bind(userId, runId, sessionId)
        .first<any>();
      if (freshPlan?.commit_state === "COMMITTED") {
        if (freshPlan.tail_result_hash === incomingHash) {
          const snap = await loadAuthoritativeSessionState(env, userId, sessionId);
          return { ok: true, snapshot: snap, idempotentReplay: true };
        }
        return {
          ok: false,
          code: "conflicting_payload",
          retryable: false,
          message: "并发提交已被其他回执抢先落库，且输出不一致。"
        };
      }
      if (params.authMode === "browser_tail" && freshPlan?.exec_owner !== "BROWSER_TAIL") {
        return {
          ok: false,
          code: "already_taken_over",
          retryable: false,
          message: "端侧交付在提交瞬间被云端备用接管，已放弃旧端侧提交（0 写入）。"
        };
      }
      return {
        ok: false,
        code: "version_conflict",
        retryable: false,
        message: "目标分支或基准修订号已被更新的提交推进，当前过期结果无法覆盖新基线（0 写入）。"
      };
    }

    const updatedSnap = await loadAuthoritativeSessionState(env, userId, sessionId);
    return { ok: true, snapshot: updatedSnap };
  } catch (err: any) {
    if (err instanceof SessionDeletedError) {
      return {
        ok: false,
        code: "session_deleted",
        retryable: false,
        message: err.message
      };
    }
    if (err instanceof AssetConflictError) {
      return {
        ok: false,
        code: "conflicting_payload",
        retryable: false,
        message: err.message
      };
    }
    console.error("[SessionState] commitAuthoritativeSessionTurn failed:", err);
    return {
      ok: false,
      code: "storage_error",
      retryable: true,
      message: "权威状态存储事务执行失败，请使用原 run_id 重试提交。"
    };
  }
}

export interface R2CleanupBudget {
  r2OpsRemaining: number;
  d1QueriesRemaining: number;
}

export async function sweepPendingR2Cleanups(
  env: Env,
  userId?: string,
  budget?: R2CleanupBudget
): Promise<void> {
  if (!env?.DB || !env?.R2 || typeof env.R2.delete !== "function") return;
  const consumeR2 = () => {
    if (!budget) return true;
    if (budget.r2OpsRemaining <= 0) return false;
    budget.r2OpsRemaining--;
    return true;
  };
  const consumeD1 = () => {
    if (!budget) return true;
    if (budget.d1QueriesRemaining <= 0) return false;
    budget.d1QueriesRemaining--;
    return true;
  };

  try {
    if (!consumeD1()) return;
    const query = userId
      ? "SELECT delete_id, r2_key FROM pending_r2_deletions WHERE user_id = ? LIMIT 100"
      : "SELECT delete_id, r2_key FROM pending_r2_deletions LIMIT 100";
    const rows = userId
      ? await env.DB.prepare(query).bind(userId).all<{ delete_id: string; r2_key: string }>()
      : await env.DB.prepare(query).all<{ delete_id: string; r2_key: string }>();

    const validRows = (rows.results || []).filter((r) => Boolean(r.r2_key && r.delete_id));
    // Batch R2.delete(keys) + batched D1 DELETE IN (...) strictly within D1's 100-bind-param limit
    const BATCH_SIZE = 80;
    for (let offset = 0; offset < validRows.length; offset += BATCH_SIZE) {
      const chunk = validRows.slice(offset, offset + BATCH_SIZE);
      if (!consumeR2()) break;
      try {
        await env.R2.delete(chunk.map((r) => r.r2_key));
        if (!consumeD1()) break;
        const placeholders = chunk.map(() => "?").join(", ");
        await env.DB.prepare(
          `DELETE FROM pending_r2_deletions WHERE delete_id IN (${placeholders})`
        )
          .bind(...chunk.map((r) => r.delete_id))
          .run();
      } catch (r2Err) {
        console.warn(`[R2Purge] Retryable batch delete failure for ${chunk.length} keys:`, r2Err);
      }
    }

    if (typeof env.R2.list === "function") {
      if (!consumeD1()) return;
      const prefixQuery = userId
        ? "SELECT user_id, prefixes_json FROM pending_r2_prefix_purges WHERE user_id = ? LIMIT 10"
        : "SELECT user_id, prefixes_json FROM pending_r2_prefix_purges LIMIT 10";
      const purgeRows = userId
        ? await env.DB.prepare(prefixQuery)
            .bind(userId)
            .all<{ user_id: string; prefixes_json: string }>()
        : await env.DB.prepare(prefixQuery).all<{ user_id: string; prefixes_json: string }>();

      for (const pr of purgeRows.results || []) {
        const prefixes = safeJsonParse<string[]>(pr.prefixes_json, []);
        let allComplete = true;
        for (const prefix of prefixes) {
          try {
            let cursor: string | undefined = undefined;
            let pages = 0;
            do {
              if (!consumeR2()) {
                allComplete = false;
                break;
              }
              const listed = await env.R2.list({ prefix, cursor, limit: 1000 });
              if (listed?.objects?.length > 0) {
                if (!consumeR2()) {
                  allComplete = false;
                  break;
                }
                await env.R2.delete(listed.objects.map((o) => o.key));
              }
              cursor = listed?.truncated ? listed.cursor : undefined;
              pages++;
            } while (cursor && pages < 20);
            if (cursor) allComplete = false;
          } catch (prefixErr) {
            allComplete = false;
            console.warn(`[R2Purge] Prefix sweep failed for ${prefix}:`, prefixErr);
          }
        }
        if (allComplete && consumeD1()) {
          await env.DB.prepare("DELETE FROM pending_r2_prefix_purges WHERE user_id = ?")
            .bind(pr.user_id)
            .run();
        }
      }
    }
  } catch (err) {
    console.warn("[R2Purge] sweepPendingR2Cleanups error:", err);
  }
}

/**
 * Atomically tombstones a session (keeping 1 minimal row in chat_session_states),
 * enqueues both r2_key and text_r2_key from ALL asset statuses into pending_r2_deletions,
 * clears every business/cache table including dag_execution_cache, and asynchronously deletes R2 objects.
 */
export async function tombstoneAndPurgeSession(
  env: Env,
  userId: string,
  sessionOrTraceId: string,
  ctx?: ExecutionContext
): Promise<{
  deleted: boolean;
  busy?: boolean;
  occupancyPhase?: string | null;
  activeRunId?: string | null;
}> {
  if (!env?.DB || !userId || !sessionOrTraceId) return { deleted: false };

  // Resolve exact session_id if user passed trace_id from drawer item
  let targetSessionId = sessionOrTraceId;
  const matched = await env.DB.prepare(
    "SELECT session_id FROM user_chat_sessions WHERE user_id = ? AND (session_id = ? OR trace_id = ?)"
  )
    .bind(userId, sessionOrTraceId, sessionOrTraceId)
    .first<{ session_id: string }>();
  if (matched?.session_id) {
    targetSessionId = matched.session_id;
  }

  // Subsequent statements check deleted_at IS NOT NULL after Stmt 0 atomically marks tombstones
  const deletedGate = `EXISTS (
    SELECT 1 FROM chat_session_states s
    WHERE s.user_id = ? AND s.session_id = ? AND s.deleted_at IS NOT NULL
  )`;

  const noUnsettledBillingGate = `NOT EXISTS (
    SELECT 1 FROM phase_reservations r
    INNER JOIN dag_run_plans p ON p.user_id = r.user_id AND p.run_id = r.run_id
    WHERE p.user_id = ? AND p.session_id = ?
  ) AND NOT EXISTS (
    SELECT 1 FROM pending_billing_settlements q
    INNER JOIN dag_run_plans p ON p.user_id = q.user_id AND p.run_id = q.run_id
    WHERE p.user_id = ? AND p.session_id = ?
  )`;

  const batchResults = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO chat_session_states (session_id, user_id, active_branch_id, version, last_tx_attempt_id, active_run_id, active_client_op_id, occupancy_phase, lock_expires_at, deleted_at, updated_at)
       SELECT ?, ?, 'main', 1, NULL, NULL, NULL, NULL, NULL, datetime('now'), CURRENT_TIMESTAMP
       WHERE ${noUnsettledBillingGate}
       ON CONFLICT(user_id, session_id) DO UPDATE SET
         version = version + 1,
         last_tx_attempt_id = NULL,
         active_run_id = NULL,
         active_client_op_id = NULL,
         occupancy_phase = NULL,
         lock_expires_at = NULL,
         deleted_at = datetime('now'),
         updated_at = CURRENT_TIMESTAMP
       WHERE chat_session_states.deleted_at IS NULL
         AND (
           chat_session_states.occupancy_phase IS NULL
           OR (chat_session_states.lock_expires_at IS NOT NULL AND datetime(chat_session_states.lock_expires_at) <= datetime('now'))
         )
         AND ${noUnsettledBillingGate}`
    ).bind(
      targetSessionId,
      userId,
      userId,
      targetSessionId,
      userId,
      targetSessionId,
      userId,
      targetSessionId,
      userId,
      targetSessionId
    ),
    env.DB.prepare(
      `INSERT INTO pending_r2_deletions (delete_id, user_id, session_id, r2_key)
       SELECT lower(hex(randomblob(16))), user_id, session_id, r2_key
       FROM session_assets
       WHERE user_id = ? AND session_id = ? AND r2_key IS NOT NULL AND r2_key != '' AND ${deletedGate}
       ON CONFLICT(user_id, r2_key) DO NOTHING`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `INSERT INTO pending_r2_deletions (delete_id, user_id, session_id, r2_key)
       SELECT lower(hex(randomblob(16))), user_id, session_id, text_r2_key
       FROM session_assets
       WHERE user_id = ? AND session_id = ? AND text_r2_key IS NOT NULL AND text_r2_key != '' AND ${deletedGate}
       ON CONFLICT(user_id, r2_key) DO NOTHING`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `DELETE FROM session_branches WHERE user_id = ? AND session_id = ? AND ${deletedGate}`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `DELETE FROM session_commits WHERE user_id = ? AND session_id = ? AND ${deletedGate}`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `DELETE FROM session_assets WHERE user_id = ? AND session_id = ? AND ${deletedGate}`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    // Retain run_billing_settlements permanently on session deletion to preserve financial idempotency
    env.DB.prepare(
      `DELETE FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND ${deletedGate}`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `DELETE FROM asset_perceptual_cache WHERE user_id = ? AND session_id = ? AND ${deletedGate}`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `DELETE FROM dag_execution_cache WHERE user_id = ? AND session_id = ? AND ${deletedGate}`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `DELETE FROM dag_handshakes WHERE user_id = ? AND session_id = ? AND ${deletedGate}`
    ).bind(userId, targetSessionId, userId, targetSessionId),
    env.DB.prepare(
      `DELETE FROM user_chat_sessions WHERE user_id = ? AND (session_id = ? OR trace_id = ?) AND ${deletedGate}`
    ).bind(userId, sessionOrTraceId, sessionOrTraceId, userId, targetSessionId)
  ]);

  const stmt0Changes = Number(batchResults?.[0]?.meta?.changes || 0);
  if (stmt0Changes === 0) {
    const curState = await env.DB.prepare(
      "SELECT deleted_at, occupancy_phase, active_run_id FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
      .bind(userId, targetSessionId)
      .first<{
        deleted_at: string | null;
        occupancy_phase: string | null;
        active_run_id: string | null;
      }>();

    if (!curState?.deleted_at) {
      if (curState?.occupancy_phase) {
        return {
          deleted: false,
          busy: true,
          occupancyPhase: curState.occupancy_phase,
          activeRunId: curState.active_run_id || null
        };
      }
      const unsettled = await env.DB.prepare(
        `SELECT p.run_id FROM dag_run_plans p
         WHERE p.user_id = ? AND p.session_id = ?
           AND (
             EXISTS (SELECT 1 FROM phase_reservations r WHERE r.user_id = p.user_id AND r.run_id = p.run_id)
             OR EXISTS (SELECT 1 FROM pending_billing_settlements q WHERE q.user_id = p.user_id AND q.run_id = p.run_id)
           )
         LIMIT 1`
      )
        .bind(userId, targetSessionId)
        .first<{ run_id: string }>();
      if (unsettled) {
        return {
          deleted: false,
          busy: true,
          occupancyPhase: "BILLING_PENDING",
          activeRunId: unsettled.run_id
        };
      }
    }
  }

  const purgePromise = sweepPendingR2Cleanups(env, userId);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(purgePromise);
  } else {
    await purgePromise;
  }
  return { deleted: true };
}

export async function loadHistoryGeneratedAssetIds(
  env: Env,
  userId: string,
  snapshot: AuthoritativeSessionSnapshot
): Promise<Record<string, string[]>> {
  const rows = await prepareHistoryGeneratedAssetIdsQuery(
    env,
    userId,
    snapshot.session_id
  ).all<HistoryGeneratedAssetPlanRow>();
  return buildHistoryGeneratedAssetIds(snapshot, rows.results || []);
}

export async function handleGetSessionRunResult(
  request: Request,
  env: Env,
  sessionId: string
): Promise<Response> {
  const respond = (body: object, status = 200) =>
    Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
  const session = await getSession(request, env);
  if (!session) return respond({ error: "Unauthorized" }, 401);
  const cleanId = safeDecodeURIComponent(sessionId)?.trim();
  const params = new URL(request.url).searchParams;
  const runId = params.get("runId");
  const clientOpId = params.get("clientOpId");
  const lookupId = runId ?? clientOpId;
  if (
    !cleanId ||
    cleanId.length > 64 ||
    !!runId === !!clientOpId ||
    !lookupId ||
    !/^[a-zA-Z0-9._:-]{1,128}$/.test(lookupId)
  ) {
    return respond({ error: "invalid_run_lookup" }, 400);
  }
  try {
    const lookup = env.DB.prepare(
      "SELECT run_id, commit_state, base_commit_id, expected_base_revision, tail_result_json, " +
        " CASE WHEN json_valid(step_outputs_json) THEN json_extract(step_outputs_json, ?) END AS handover_media, " +
        " CASE WHEN json_valid(envelope_json) THEN json_extract(envelope_json, '$.instruction_payload') END AS user_prompt, CASE WHEN json_valid(envelope_json) THEN json_extract(envelope_json, '$.round_index') END AS round_index" +
        " FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND " +
        (runId ? "run_id = ?" : "client_op_id = ?")
    ).bind(`$.${HANDOVER_KEY_MEDIA}`, session.userId, cleanId, lookupId);
    const readRun = () =>
      lookup.first<{
        run_id: string;
        commit_state: string;
        base_commit_id: string | null;
        expected_base_revision: number | null;
        round_index: number | null;
        user_prompt: string | null;
        tail_result_json: string | null;
        handover_media: string | null;
      }>();
    let run = await readRun();
    let snapshot = await loadAuthoritativeSessionState(
      env,
      session.userId,
      cleanId,
      run?.commit_state === "PENDING" ? run.run_id : undefined
    );
    const ownsLock = () =>
      !!snapshot.active_run_id &&
      (run
        ? snapshot.active_run_id === run.run_id
        : runId
          ? snapshot.active_run_id === runId
          : snapshot.active_client_op_id === clientOpId);
    if ((!run || run.commit_state === "PENDING") && !ownsLock()) {
      // The lease can disappear between the two reads when the run commits.
      run = await readRun();
      if (run?.commit_state === "COMMITTED") {
        snapshot = await loadAuthoritativeSessionState(env, session.userId, cleanId);
      }
    }
    const state = buildPublicSessionSnapshot(snapshot);
    if (!run) return respond({ status: ownsLock() ? "pending" : "not_found", state });
    if (run.commit_state === "COMMITTED") {
      const tail = safeJsonParse<{
        finalOutput?: string;
        generatedAssetIds?: string[];
        generatedMedia?: MediaArtifact[];
      } | null>(run.tail_result_json, null);
      if (typeof tail?.finalOutput !== "string")
        return respond({ error: "run_result_unavailable" }, 503);
      const baseCommit = snapshot.commits[run.base_commit_id || run.run_id];
      const runRevision = run.base_commit_id ? Number(run.expected_base_revision || 1) + 1 : 1;
      const commitMatchesRunRevision =
        !!baseCommit && Number(baseCommit.revision || 1) === runRevision;
      const handoverMedia = safeJsonParse<MediaArtifact[]>(run.handover_media, []);
      const ids = new Set(
        Array.isArray(tail.generatedAssetIds)
          ? tail.generatedAssetIds
          : [
              ...(tail.generatedMedia || []).map((asset) => asset?.asset_id),
              ...(Array.isArray(handoverMedia)
                ? handoverMedia.map((asset) => asset?.asset_id)
                : []),
              ...(commitMatchesRunRevision ? baseCommit.generated_asset_ids || [] : [])
            ].filter((id): id is string => typeof id === "string" && id.length > 0)
      );
      const media = state.session_asset_ledger.filter(
        (asset) => asset.origin === "generated" && ids.has(asset.asset_id)
      );
      return respond({
        status: "committed",
        run_id: run.run_id,
        base_run_id: run.base_commit_id || run.run_id,
        round_index: Number(run.round_index || baseCommit?.round_index || 1),
        revision: runRevision,
        user_prompt: run.user_prompt,
        final_output: tail.finalOutput,
        generated_media: media,
        state
      });
    }
    const status =
      run.commit_state === "FAILED" || run.commit_state === "ABORTED" || !ownsLock()
        ? "failed"
        : "pending";
    return respond({ status, run_id: run.run_id, state });
  } catch (err) {
    if (err instanceof SessionDeletedError) return respond({ error: "session_deleted" }, 410);
    return respond({ error: "storage_unavailable" }, 503);
  }
}

export async function handleGetSessionState(
  request: Request,
  env: Env,
  sessionId: string
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  const decodedId = safeDecodeURIComponent(sessionId || "");
  if (decodedId === null) {
    return new Response(JSON.stringify({ error: "invalid_session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  const cleanId = decodedId.trim();
  if (!cleanId) {
    return new Response(JSON.stringify({ error: "Missing session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  try {
    const includeHistoryMedia = new URL(request.url).searchParams.get("history_media") === "1";
    const { snapshot, historyMedia, assetHasInlineText } =
      await loadAuthoritativeSessionStateInternal(env, session.userId, cleanId, {
        includeInlineDocumentText: false,
        includeHistoryMedia
      });
    return new Response(
      JSON.stringify({
        ...buildPublicSessionSnapshot(snapshot, assetHasInlineText),
        ...(historyMedia ? { history_generated_asset_ids_by_run: historyMedia } : {})
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  } catch (err: any) {
    if (err instanceof SessionDeletedError) {
      return new Response(JSON.stringify({ error: "session_deleted", message: err.message }), {
        status: 410,
        headers: { "Content-Type": "application/json" }
      });
    }
    console.error("[SessionState] handleGetSessionState failed:", err);
    return new Response(
      JSON.stringify({
        error: "storage_unavailable",
        message:
          env.ENVIRONMENT === "development"
            ? err?.message || "Storage unavailable"
            : "Storage unavailable"
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}

export async function handleCommitSessionTurn(
  request: Request,
  env: Env,
  sessionId: string
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  const decodedId = safeDecodeURIComponent(sessionId || "");
  if (decodedId === null) {
    return new Response(JSON.stringify({ error: "invalid_session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  const cleanId = decodedId.trim();
  if (!cleanId) {
    return new Response(JSON.stringify({ error: "Missing session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  const parsedCommit = await readJsonWithSizeLimit<any>(request, 1024 * 1024);
  if (!parsedCommit.ok) {
    return new Response(
      JSON.stringify({
        error: parsedCommit.status === 413 ? "payload_too_large" : "Invalid JSON"
      }),
      {
        status: parsedCommit.status,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const body: any = parsedCommit.data;

  const runId = String(body.run_id || "").trim();
  const clientCommitToken = String(body.client_commit_token || "").trim();
  if (!runId || !clientCommitToken) {
    return new Response(
      JSON.stringify({
        error: "missing_commit_credentials",
        message: "缺少运行 ID 或端侧提交凭据"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  const finalOutput = String(body.final_output || "");
  if (finalOutput.length > 512 * 1024) {
    return new Response(JSON.stringify({ error: "payload_too_large" }), {
      status: 413,
      headers: { "Content-Type": "application/json" }
    });
  }

  try {
    const plan = await loadAndVerifyDagRunPlan(env, session.userId, runId, "", cleanId);
    if (!plan) {
      return new Response(JSON.stringify({ error: "run_plan_not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    }

    // Browser tail commits strictly use frozen plan metadata & reject client-forged media/cache entries;
    // promote ONLY server-persisted Phase 1 cloud generated media & perceptual cache from plan.stepOutputs.
    const phase1Bundle = extractHandoverBundleFromStepOutputs(plan.stepOutputs);
    let tailMedia: MediaArtifact | undefined;
    const tail = plan.dag.nodes.at(-1);
    const expected = tail?.role.out_modalities.find((m) => m === "image" || m === "audio");
    if (expected && (body.output_asset_id || plan.dag.browser_media_version)) {
      if (
        plan.commitState !== "COMMITTED" &&
        (plan.execOwner !== "BROWSER_TAIL" ||
          plan.clientCommitNonceHash !== (await sha256Hex(clientCommitToken)))
      )
        return Response.json({ error: "invalid_credentials" }, { status: 409 });
      tailMedia =
        (await claimBrowserMedia(
          env,
          session.userId,
          cleanId,
          runId,
          plan.dag.nodes.length - 1,
          body.output_asset_id,
          expected
        )) ?? undefined;
      if (!tailMedia) return Response.json({ error: "invalid_browser_media" }, { status: 422 });
      const tailNodeId = tail ? tail.node_id || tail.role.role_id : undefined;
      if (tailNodeId) {
        tailMedia.producer_node_id = tailNodeId;
      }
      tailMedia.filename =
        tailMedia.filename ||
        `${tailMedia.asset_id}.${tailMedia.modality === "image" ? "png" : "wav"}`;
      phase1Bundle.generatedMedia.push(tailMedia);
    }
    const result = await commitAuthoritativeSessionTurn(env, {
      userId: session.userId,
      sessionId: cleanId,
      runId,
      envelope: plan.resolvedEnvelope,
      dag: plan.dag,
      finalOutput,
      generatedMedia: tailMedia ? [tailMedia] : [],
      perceptualCacheUpdates: [],
      serverTrustedGeneratedMedia: phase1Bundle.generatedMedia,
      serverTrustedPerceptualUpdates: phase1Bundle.perceptualUpdates,
      authMode: "browser_tail",
      clientCommitToken,
      isReRun: plan.isReRun,
      baseCommitId: plan.baseCommitId,
      expectedParentCommitId: plan.expectedParentCommitId,
      expectedBaseRevision: plan.expectedBaseRevision
    });

    if (!result.ok) {
      const httpStatus =
        result.code === "session_deleted"
          ? 410
          : result.code === "storage_error"
            ? 503
            : result.code === "invalid_credentials"
              ? 403
              : 409;
      const awaitingCommit =
        result.retryable &&
        (await markSessionAwaitingCommit(env, session.userId, cleanId, runId, clientCommitToken));
      if (
        !result.retryable &&
        result.code !== "already_taken_over" &&
        result.code !== "session_deleted" &&
        result.code !== "invalid_credentials"
      ) {
        await finishRunWithoutCommit(env, {
          userId: session.userId,
          sessionId: cleanId,
          runId,
          outcome: "FAILED",
          failureStatus: httpStatus,
          failureCode: result.code,
          failureMessage: result.message
        });
      }
      return new Response(
        JSON.stringify({
          error: result.code,
          can_retry_commit: result.retryable,
          awaiting_commit: awaitingCommit,
          message: result.message
        }),
        {
          status: httpStatus,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    const committedGeneratedAssetIds = Array.from(
      new Set(
        [...(phase1Bundle.generatedMedia || []), ...(tailMedia ? [tailMedia] : [])]
          .map((m) => m?.asset_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      )
    );
    return new Response(
      JSON.stringify({
        ...buildPublicSessionSnapshot(result.snapshot),
        committed_run_id: runId,
        committed_generated_asset_ids: committedGeneratedAssetIds
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  } catch (err: any) {
    const awaitingCommit = await markSessionAwaitingCommit(
      env,
      session.userId,
      cleanId,
      runId,
      clientCommitToken
    );
    console.error("[SessionState] handleCommitSessionTurn failed:", err);
    return new Response(
      JSON.stringify({
        error: "storage_error",
        can_retry_commit: true,
        awaiting_commit: awaitingCommit,
        message:
          env.ENVIRONMENT === "development"
            ? err?.message || "Commit storage failure"
            : "Commit storage failure"
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}

export async function handleCommitRetrySessionTurn(
  request: Request,
  env: Env,
  sessionId: string
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  const decodedId = safeDecodeURIComponent(sessionId || "");
  if (decodedId === null) {
    return new Response(JSON.stringify({ error: "invalid_session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  const cleanId = decodedId.trim();
  if (!cleanId) {
    return new Response(JSON.stringify({ error: "Missing session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  const parsedCommit = await readJsonWithSizeLimit<any>(request, 1024 * 1024);
  if (!parsedCommit.ok) {
    return new Response(
      JSON.stringify({
        error: parsedCommit.status === 413 ? "payload_too_large" : "Invalid JSON"
      }),
      {
        status: parsedCommit.status,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const body: any = parsedCommit.data;

  const runId = String(body.run_id || "").trim();
  if (!runId) {
    return new Response(JSON.stringify({ error: "Missing run_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  try {
    const plan = await loadAndVerifyDagRunPlan(env, session.userId, runId, "", cleanId);
    if (!plan) {
      return new Response(JSON.stringify({ error: "run_plan_not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (!plan.tailResultJson || !plan.tailResultHash) {
      return new Response(
        JSON.stringify({
          error: "result_staging_failed",
          can_retry_commit: false,
          message: "该运行未保存服务端计算产出，无法仅重试提交。"
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    const result = await commitAuthoritativeSessionTurn(env, {
      userId: session.userId,
      sessionId: cleanId,
      runId,
      envelope: plan.resolvedEnvelope,
      dag: plan.dag,
      finalOutput: String(plan.tailResultJson.finalOutput || ""),
      verifyStagedMedia: true,
      generatedMedia: Array.isArray(plan.tailResultJson.generatedMedia)
        ? plan.tailResultJson.generatedMedia
        : [],
      perceptualCacheUpdates: Array.isArray(plan.tailResultJson.perceptualCacheUpdates)
        ? plan.tailResultJson.perceptualCacheUpdates
        : [],
      authMode: "cloud",
      isReRun: plan.isReRun,
      baseCommitId: plan.baseCommitId,
      expectedParentCommitId: plan.expectedParentCommitId,
      expectedBaseRevision: plan.expectedBaseRevision
    });

    if (!result.ok) {
      const httpStatus =
        result.code === "session_deleted" ? 410 : result.code === "storage_error" ? 503 : 409;
      const awaitingCommit =
        result.retryable && (await markSessionAwaitingCommit(env, session.userId, cleanId, runId));
      if (
        !result.retryable &&
        result.code !== "session_deleted" &&
        result.code !== "invalid_credentials"
      ) {
        await finishRunWithoutCommit(env, {
          userId: session.userId,
          sessionId: cleanId,
          runId,
          outcome: "FAILED",
          failureStatus: httpStatus,
          failureCode: result.code,
          failureMessage: result.message
        });
      }
      return new Response(
        JSON.stringify({
          error: result.code,
          can_retry_commit: result.retryable,
          awaiting_commit: awaitingCommit,
          message: result.message
        }),
        {
          status: httpStatus,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    const retryCommittedAssetIds = Array.isArray(plan.tailResultJson.generatedAssetIds)
      ? plan.tailResultJson.generatedAssetIds.filter(
          (id: unknown): id is string => typeof id === "string" && id.length > 0
        )
      : Array.isArray(plan.tailResultJson.generatedMedia)
        ? plan.tailResultJson.generatedMedia
            .map((m: any) => m?.asset_id)
            .filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
        : [];
    return new Response(
      JSON.stringify({
        ...buildPublicSessionSnapshot(result.snapshot),
        committed_run_id: runId,
        committed_generated_asset_ids: Array.from(new Set(retryCommittedAssetIds))
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  } catch (err: any) {
    console.error("[SessionState] handleCommitRetrySessionTurn failed:", err);
    return new Response(
      JSON.stringify({
        error: "storage_error",
        can_retry_commit: true,
        awaiting_commit: false,
        message:
          env.ENVIRONMENT === "development"
            ? err?.message || "Commit retry failed"
            : "Commit retry failed"
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}

export async function handleCancelBrowserDownload(
  request: Request,
  env: Env,
  sessionId: string
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });

  let cleanId: string;
  try {
    cleanId = decodeURIComponent(sessionId).trim();
  } catch {
    return Response.json({ error: "invalid_session_id" }, { status: 400 });
  }
  const parsedCancel = await readJsonWithSizeLimit<{
    run_id?: unknown;
    continuation_token?: unknown;
    client_commit_token?: unknown;
  }>(request, 64 * 1024);
  if (!parsedCancel.ok && parsedCancel.status === 413) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const body = parsedCancel.ok ? parsedCancel.data : null;
  const runId = typeof body?.run_id === "string" ? body.run_id.trim() : "";
  const continuation = typeof body?.continuation_token === "string" ? body.continuation_token : "";
  const commitToken = typeof body?.client_commit_token === "string" ? body.client_commit_token : "";
  if (
    !cleanId ||
    !runId ||
    runId.length > 128 ||
    Boolean(continuation) === Boolean(commitToken) ||
    continuation.length > 8192 ||
    commitToken.length > 256
  ) {
    return Response.json({ error: "invalid_browser_cancellation" }, { status: 400 });
  }
  try {
    let browserCancellation: { planHash: string; handshakeId: string } | { nonceHash: string };
    if (commitToken) {
      browserCancellation = { nonceHash: await sha256Hex(commitToken) };
    } else {
      const claims = await verifyJWT(continuation, env.JWT_SECRET);
      if (
        claims?.sub !== session.userId ||
        claims.sid !== cleanId ||
        claims.rid !== runId ||
        typeof claims.jti !== "string" ||
        typeof claims.ph !== "string"
      ) {
        return Response.json({ error: "invalid_browser_cancellation" }, { status: 403 });
      }
      browserCancellation = { planHash: claims.ph, handshakeId: claims.jti };
    }

    const result = await finishRunWithoutCommit(env, {
      userId: session.userId,
      sessionId: cleanId,
      runId,
      outcome: "ABORTED",
      expectedOccupancyPhase: "EXECUTING",
      browserCancellation,
      failureStatus: 409,
      failureCode: "browser_download_cancelled",
      failureMessage: "用户已取消本次浏览器模型下载。"
    });
    if (result.success) return Response.json({ cancelled: true });
    const plan = await env.DB.prepare(
      "SELECT commit_state, failure_code FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND run_id = ?"
    )
      .bind(session.userId, cleanId, runId)
      .first<{ commit_state: string; failure_code: string | null }>();
    if (plan?.commit_state === "ABORTED" && plan.failure_code === "browser_download_cancelled") {
      return Response.json({ cancelled: true });
    }
    const snapshot = await loadAuthoritativeSessionState(env, session.userId, cleanId);
    return Response.json(
      {
        error: "browser_cancellation_conflict",
        authoritative_git_state: buildPublicSessionSnapshot(snapshot)
      },
      { status: 409 }
    );
  } catch (err) {
    return Response.json(
      {
        error: err instanceof SessionDeletedError ? "session_deleted" : "storage_unavailable"
      },
      { status: err instanceof SessionDeletedError ? 410 : 503 }
    );
  }
}

export async function handleAbandonSessionRun(
  request: Request,
  env: Env,
  sessionId: string
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  const decodedId = safeDecodeURIComponent(sessionId || "");
  if (decodedId === null) {
    return new Response(JSON.stringify({ error: "invalid_session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  const cleanId = decodedId.trim();
  if (!cleanId) {
    return new Response(JSON.stringify({ error: "Missing session_id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  const parsedAbandon = await readJsonWithSizeLimit<any>(request, 64 * 1024);
  if (!parsedAbandon.ok && parsedAbandon.status === 413) {
    return new Response(JSON.stringify({ error: "payload_too_large" }), {
      status: 413,
      headers: { "Content-Type": "application/json" }
    });
  }
  const body: any = parsedAbandon.ok ? parsedAbandon.data : {};

  try {
    const stateRow = await env.DB.prepare(
      "SELECT deleted_at, active_run_id, occupancy_phase FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
      .bind(session.userId, cleanId)
      .first<{
        deleted_at: string | null;
        active_run_id: string | null;
        occupancy_phase: string | null;
      }>();

    if (stateRow?.deleted_at) {
      return new Response(JSON.stringify({ error: "session_deleted" }), {
        status: 410,
        headers: { "Content-Type": "application/json" }
      });
    }

    const runId = String(body?.run_id || stateRow?.active_run_id || "").trim();
    if (!runId) {
      return new Response(JSON.stringify({ error: "Missing run_id" }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }

    const planRow = await env.DB.prepare(
      "SELECT commit_state FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND run_id = ?"
    )
      .bind(session.userId, cleanId, runId)
      .first<{ commit_state: string }>();

    if (planRow?.commit_state === "COMMITTED") {
      const snapshot = await loadAuthoritativeSessionState(env, session.userId, cleanId);
      return new Response(
        JSON.stringify({
          error: "already_committed",
          message: "该运行已完成提交，无法放弃。",
          authoritative_git_state: buildPublicSessionSnapshot(snapshot)
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    if (stateRow?.occupancy_phase !== "AWAITING_COMMIT") {
      const snapshot = await loadAuthoritativeSessionState(env, session.userId, cleanId);
      return new Response(
        JSON.stringify({
          error: "cannot_abandon_active_run",
          message:
            "只能在等待确认提交状态（AWAITING_COMMIT）下放弃结果，正在执行的任务无法直接放弃。",
          occupancy_phase: stateRow?.occupancy_phase || null,
          authoritative_git_state: buildPublicSessionSnapshot(snapshot)
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    if (
      body?.run_id &&
      stateRow?.active_run_id &&
      String(body.run_id).trim() !== stateRow.active_run_id
    ) {
      const snapshot = await loadAuthoritativeSessionState(env, session.userId, cleanId);
      return new Response(
        JSON.stringify({
          error: "abandon_conflict",
          message: "放弃失败：指定的 run_id 与当前持锁的运行不一致。",
          authoritative_git_state: buildPublicSessionSnapshot(snapshot)
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    const finishRes = await finishRunWithoutCommit(env, {
      userId: session.userId,
      sessionId: cleanId,
      runId,
      outcome: "ABORTED",
      expectedOccupancyPhase: "AWAITING_COMMIT",
      failureStatus: 409,
      failureCode: "abandoned_by_user",
      failureMessage: "用户已放弃本次待保存结果。"
    });

    if (!finishRes.success) {
      const snapshot = await loadAuthoritativeSessionState(env, session.userId, cleanId);
      return new Response(
        JSON.stringify({
          error: "abandon_conflict",
          message: "放弃失败：指定的运行未持有当前待确认占用或状态已变更。",
          authoritative_git_state: buildPublicSessionSnapshot(snapshot)
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    const snapshot = await loadAuthoritativeSessionState(env, session.userId, cleanId);
    return new Response(
      JSON.stringify({
        abandoned: true,
        run_id: runId,
        authoritative_git_state: buildPublicSessionSnapshot(snapshot)
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  } catch (err: any) {
    if (err instanceof SessionDeletedError) {
      return new Response(JSON.stringify({ error: "session_deleted", message: err.message }), {
        status: 410,
        headers: { "Content-Type": "application/json" }
      });
    }
    console.error("[SessionState] handleAbandonSessionTurn failed:", err);
    return new Response(
      JSON.stringify({
        error: "storage_unavailable",
        message:
          env.ENVIRONMENT === "development" ? err?.message || "Abandon failed" : "Abandon failed"
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}
