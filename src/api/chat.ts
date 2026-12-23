// src/api/chat.ts
import { Env } from "../types";
import { getSession } from "../auth/middleware";
import { verifyJWT } from "../auth/jwt";
import { readJsonWithSizeLimit } from "../lib/utils";
import { performBoundedGatewaySafetyAudit } from "../orchestration/safety";
import {
  TemplateMediaError,
  runOrchestrationPipeline,
  OrchestrationOptions
} from "../orchestration/orchestrator";
import {
  executeDAGStream,
  sanitizeClientStepOutput,
  calculateExpectedNodeCost
} from "../orchestration/dispatcher";
import {
  DispatchedBrowserHandshakeMeta,
  consumedBeforeRetry,
  extractHandoverBundleFromStepOutputs,
  HANDOVER_KEY_FAILED_MODELS
} from "../orchestration/slicing";
import { estimateInputTokensFromTexts } from "../orchestration/subsistence";
import {
  AssetOrigin,
  InstantiatedDAGNode,
  CompletedBrowserNodeReceipt,
  Modality,
  NodeOutputFact,
  SessionAssetLedgerItem,
  UnifiedProtocolEnvelope
} from "../orchestration/types";
import {
  abortClaimedContinuationHandshake,
  acquireBrowserTailCredential,
  acquireSessionExecutionLock,
  buildPublicSessionSnapshot,
  reservePhaseCredits,
  claimContinuationHandshake,
  claimSessionUploads,
  claimBrowserMedia,
  commitAuthoritativeSessionTurn,
  computeClientOpRequestDigest,
  computePlanHash,
  ensureActiveSessionState,
  finishRunWithoutCommit,
  hydrateDocumentTextBodies,
  loadAndVerifyDagRunPlan,
  loadAuthoritativeSessionState,
  markSessionAwaitingCommit,
  persistDagStepOutputs,
  registerAndFreezeDagRunPlan,
  registerStagingGeneratedAsset,
  releaseContinuationHandshakeClaim,
  renewActiveRunLease,
  renewContinuationHandshakeClaim,
  restoreFrozenInputsForBaseCommit,
  saveCloudTailResult,
  SessionDeletedError,
  settleOrQueueBillingPhase,
  StorageUnavailableError,
  sweepPendingR2Cleanups,
  verifySessionAssetR2Access
} from "./session";

export function phaseCost(nodes: InstantiatedDAGNode[]) {
  let cost = 0;
  for (const n of nodes) {
    if (n.is_reducer || n.perceptual_cache_hit) continue;
    if (n.selected_model.inference_target === "browser") break;
    cost += calculateExpectedNodeCost(n.selected_model);
  }
  return cost;
}

// Only defer prepayment when this session could reuse a result. The dispatcher
// still checks the exact signature and reserves each miss before inference.
async function hasPossibleCache(
  env: Env,
  userId: string,
  sessionId: string,
  nodes: InstantiatedDAGNode[]
) {
  for (const n of nodes) {
    if (n.is_reducer || n.perceptual_cache_hit) continue;
    if (n.selected_model.inference_target === "browser") break;
    if (n.role.out_modalities.includes("image")) continue;
    if (
      await env.DB.prepare(
        "SELECT 1 AS hit FROM dag_execution_cache WHERE user_id=? AND session_id=? AND role_id=? AND model_id=? AND created_at >= datetime('now','-7 days') LIMIT 1"
      )
        .bind(userId, sessionId, n.role.role_id, n.selected_model.model_id)
        .first()
    )
      return true;
  }
  return false;
}

/**
 * Lazy sweep for expired orphan handshake records and deferred R2 deletions.
 * Uses ctx.waitUntil() to execute asynchronously in background without blocking edge response.
 */
export function triggerLazyHandshakeSweep(env: Env, ctx?: ExecutionContext, userId?: string) {
  if (ctx && typeof ctx.waitUntil === "function") {
    const sweepPromise = (async () => {
      try {
        await env.DB.prepare(
          "DELETE FROM dag_handshakes WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hour')"
        ).run();
      } catch (e) {
        console.warn("[HandshakeSweep] lazy cleanup error:", e);
      }
      await sweepPendingR2Cleanups(env, userId);
    })();
    ctx.waitUntil(sweepPromise);
  }
}

// --- Rate Limiting: In-Memory Sliding-Window Token Bucket ---
// Non-aggressive: Allows a burst of up to 3 requests, refills 1 token every 5 seconds (~12 req/min sustained).
interface RateLimitBucket {
  tokens: number;
  lastRefill: number; // timestamp ms
}

// Rate Limiting Architecture Note:
// rateLimitMap is a per-isolate L1 Anti-Hammering Buffer (0ms in-memory latency) designed to absorb
// burst double-click duplicate requests. Global abuse and quota exhaustion are strictly prevented by
// D1 atomic credit ledger pre-deduction. Comprehensive edge-wide IP rate limiting is enforced via Cloudflare WAF.
const RATE_LIMIT_CAPACITY = 3;
const REFILL_INTERVAL_MS = 5000;
const rateLimitMap = new Map<string, RateLimitBucket>();

function checkRateLimit(
  userId: string,
  capacity: number = RATE_LIMIT_CAPACITY
): { allowed: boolean; retryAfter: number } {
  const now = Date.now();
  let bucket = rateLimitMap.get(userId);

  if (!bucket) {
    bucket = { tokens: capacity, lastRefill: now };
    rateLimitMap.set(userId, bucket);
  }

  // Refill tokens based on elapsed time
  const elapsed = now - bucket.lastRefill;
  if (elapsed >= REFILL_INTERVAL_MS) {
    const tokensToAdd = Math.floor(elapsed / REFILL_INTERVAL_MS);
    bucket.tokens = Math.min(capacity, bucket.tokens + tokensToAdd);
    bucket.lastRefill = now - (elapsed % REFILL_INTERVAL_MS);
  }

  // Periodic pruning of stale records if map grows large (> 2000 entries)
  if (rateLimitMap.size > 2000) {
    const pruneThreshold = now - 60000;
    for (const [key, b] of rateLimitMap.entries()) {
      if (b.lastRefill < pruneThreshold) {
        rateLimitMap.delete(key);
      }
    }
  }

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return { allowed: true, retryAfter: 0 };
  } else {
    const msUntilRefill = REFILL_INTERVAL_MS - (now - bucket.lastRefill);
    const retryAfter = Math.max(1, Math.ceil(msUntilRefill / 1000));
    return { allowed: false, retryAfter };
  }
}

export async function handleChat(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  // 1. Sliding-Window Rate Limit Check (Non-aggressive Demo Protection)
  const rateLimit = checkRateLimit(session.userId);
  if (!rateLimit.allowed) {
    return new Response(
      JSON.stringify({
        error: "rate_limited",
        retry_after: rateLimit.retryAfter,
        message: `请求过于频繁，请稍候 ${rateLimit.retryAfter} 秒后再试（Demo 环境保护）`
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Retry-After": String(rateLimit.retryAfter)
        }
      }
    );
  }

  // 2. Parse & Validate Payload FIRST (fail-fast on malformed input without reserving/deducting quota)
  let body: {
    envelope: UnifiedProtocolEnvelope;
    reRouteMode?: "normal" | "switch_template" | "switch_model";
    chosenTemplateId?: string;
    chosenRoleModels?: Record<string, string>;
    customRolePrompts?: Record<string, string>;
    customNodePrompt?: string;
    hasPreviousRound?: boolean;
    previousRoundSummary?: string;
    hadMediaAssets?: boolean;
    hasNewUploads?: boolean;
    newUploadModalities?: string[];
    sessionAssetLedger?: SessionAssetLedgerItem[];
    activeBranchId?: string;
    activeBranchSummary?: string;
    branchCatalog?: Array<{
      branch_id: string;
      topic?: string;
      is_media?: boolean;
      last_summary?: string;
      is_active?: boolean;
      lineage_asset_ids?: string[];
      head_commit_id?: string;
    }>;
    perceptualCache?: Record<string, any>;
    resolvedClarificationTargetBranchId?: string;
    candidateBudgetK?: number;
    frozenResolvedPlan?: any;
    disableBrowserInference?: boolean;
    clientOpId?: string;
    client_op_id?: string;
    isReRun?: boolean;
    baseCommitId?: string;
    capabilities?: {
      webgpu_handover_v3?: boolean;
      browser_model_revision?: boolean;
    };
  };

  const parsedBody = await readJsonWithSizeLimit<any>(request, 1024 * 1024);
  if (!parsedBody.ok) {
    return new Response(
      JSON.stringify({
        error: parsedBody.status === 413 ? "payload_too_large" : "Invalid JSON",
        ...(parsedBody.status === 413
          ? { message: "Request body exceeds maximum allowed limit (1MB)" }
          : {})
      }),
      {
        status: parsedBody.status,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  body = parsedBody.data;

  const envelope = body.envelope;
  if (
    !envelope ||
    !envelope.instruction_payload ||
    typeof envelope.instruction_payload !== "string" ||
    !envelope.instruction_payload.trim()
  ) {
    return new Response(
      JSON.stringify({
        error: "Missing or invalid instruction_payload: must be a non-empty string"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // Enforce payload length boundary to protect Worker 128MB memory constraints
  const MAX_INSTRUCTION_PAYLOAD_CHARS = 512 * 1024; // 512KB
  if (envelope.instruction_payload.length > MAX_INSTRUCTION_PAYLOAD_CHARS) {
    return new Response(
      JSON.stringify({
        error: "payload_too_large",
        message: "instruction_payload exceeds maximum allowed limit (512KB)"
      }),
      {
        status: 413,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // Normalize & bound assets_manifest to prevent unbounded attachment processing
  if (!Array.isArray(envelope.assets_manifest)) {
    envelope.assets_manifest = [];
  } else if (envelope.assets_manifest.length > 32) {
    return new Response(
      JSON.stringify({
        error: "too_many_assets",
        message: "assets_manifest exceeds maximum allowed items (32)"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  let totalManifestTextChars = 0;
  for (const item of envelope.assets_manifest as any[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return new Response(
        JSON.stringify({
          error: "invalid_assets_manifest",
          message: "Each entry in assets_manifest must be an object"
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    for (const strKey of [
      "asset_id",
      "modality",
      "r2_key",
      "filename",
      "mime_type",
      "source_type",
      "in_memory_text"
    ]) {
      if (item[strKey] !== undefined && item[strKey] !== null && typeof item[strKey] !== "string") {
        return new Response(
          JSON.stringify({
            error: "invalid_assets_manifest",
            message: `Invalid field type for assets_manifest.${strKey}`
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
    }
    if (typeof item.in_memory_text === "string") {
      totalManifestTextChars += item.in_memory_text.length;
      if (item.in_memory_text.length > 512 * 1024 || totalManifestTextChars > 512 * 1024) {
        return new Response(
          JSON.stringify({
            error: "payload_too_large",
            message: "Attachment in_memory_text exceeds maximum allowed limit (512KB)"
          }),
          {
            status: 413,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
    }
    if (
      item.is_new === true &&
      item.modality === "text_doc" &&
      item.asset_id !== "virtual-text-asset" &&
      (typeof item.in_memory_text !== "string" || item.in_memory_text.trim().length === 0)
    ) {
      return new Response(
        JSON.stringify({
          error: "invalid_document_payload",
          message: "文档附件缺少可提取的文本正文，仅支持 .pdf/.csv/.txt/.json/.md 且内容非空。"
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    delete item.cached_perceptual_text;
    delete item.bind_mode;
  }

  // Bound customNodePrompt / customRolePrompts to prevent pre-billing Workers AI amplification DoS
  if (body.customNodePrompt !== undefined && body.customNodePrompt !== null) {
    if (typeof body.customNodePrompt !== "string" || body.customNodePrompt.length > 32768) {
      return new Response(
        JSON.stringify({
          error: "invalid_custom_prompt",
          message: "customNodePrompt must be a string within 32768 characters"
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  }
  if (body.customRolePrompts !== undefined && body.customRolePrompts !== null) {
    if (typeof body.customRolePrompts !== "object" || Array.isArray(body.customRolePrompts)) {
      return new Response(
        JSON.stringify({
          error: "invalid_custom_prompt",
          message: "customRolePrompts must be a plain object"
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    const roleEntries = Object.entries(body.customRolePrompts as Record<string, unknown>);
    if (roleEntries.length > 16) {
      return new Response(
        JSON.stringify({
          error: "too_many_custom_role_prompts",
          message: "customRolePrompts exceeds maximum allowed keys (16)"
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    let totalRolePromptChars = 0;
    for (const [, val] of roleEntries) {
      if (typeof val !== "string" || val.length > 32768) {
        return new Response(
          JSON.stringify({
            error: "invalid_custom_prompt",
            message: "Each customRolePrompts entry must be a string within 32768 characters"
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      totalRolePromptChars += val.length;
    }
    if (totalRolePromptChars > 65536) {
      return new Response(
        JSON.stringify({
          error: "custom_role_prompts_too_large",
          message: "Total customRolePrompts length exceeds maximum allowed limit (65536)"
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  }

  // Clamp client-supplied estimated_input_tokens incorporating BOTH user instruction and uploaded document characters
  const manifestTexts = (envelope.assets_manifest || [])
    .filter((a) => typeof a?.in_memory_text === "string" && a.in_memory_text.length > 0)
    .map((a) => a.in_memory_text as string);
  const serverEstimatedTokens = estimateInputTokensFromTexts([
    envelope.instruction_payload,
    ...manifestTexts
  ]);
  if (
    !envelope.metadata ||
    typeof envelope.metadata !== "object" ||
    Array.isArray(envelope.metadata)
  ) {
    envelope.metadata = {} as any;
  }
  const rawEst = Number(envelope.metadata.estimated_input_tokens);
  const maxReasonableTokens = Math.max(serverEstimatedTokens * 4 + 512, 2048);
  envelope.metadata.estimated_input_tokens =
    Number.isFinite(rawEst) && rawEst > 0
      ? Math.min(maxReasonableTokens, Math.max(serverEstimatedTokens, Math.floor(rawEst)))
      : serverEstimatedTokens;

  const rawSessionId = typeof envelope.session_id === "string" ? envelope.session_id.trim() : "";
  if (!rawSessionId || rawSessionId.length > 64) {
    return new Response(
      JSON.stringify({ error: "invalid_session_id", message: "缺少或非法的 session_id" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  envelope.session_id = rawSessionId;

  // Always mint authoritative server run_id and track client_op_id idempotency
  const runId = crypto.randomUUID();
  const isReRun = !!(body as any).isReRun;
  const requestedBaseCommitId =
    typeof (body as any).baseCommitId === "string" && (body as any).baseCommitId.trim()
      ? (body as any).baseCommitId.trim()
      : undefined;
  const rawClientOpId = body.clientOpId || body.client_op_id;
  const clientOpId = String(
    typeof rawClientOpId === "string" && rawClientOpId.trim() ? rawClientOpId : crypto.randomUUID()
  )
    .trim()
    .slice(0, 128);

  const requestDigest = await computeClientOpRequestDigest({
    instructionPayload: envelope.instruction_payload,
    assets: envelope.assets_manifest,
    isReRun,
    baseCommitId: requestedBaseCommitId,
    reRouteMode: body.reRouteMode,
    chosenTemplateId: body.chosenTemplateId,
    chosenRoleModels: body.chosenRoleModels,
    customRolePrompts: body.customRolePrompts,
    customNodePrompt: body.customNodePrompt,
    resolvedClarificationTargetBranchId: body.resolvedClarificationTargetBranchId
  });

  // Fail-closed session state + client_op_id pre-check BEFORE session lock acquisition, credit reservation, or upload claim
  try {
    await ensureActiveSessionState(env, session.userId, envelope.session_id);
    const existingOp = await env.DB.prepare(
      `SELECT run_id, request_digest, commit_state, status, tail_result_json, failure_status, failure_code, failure_message
       FROM dag_run_plans
       WHERE user_id = ? AND session_id = ? AND client_op_id = ?`
    )
      .bind(session.userId, envelope.session_id, clientOpId)
      .first<any>();

    if (existingOp) {
      if (existingOp.request_digest !== requestDigest) {
        return new Response(
          JSON.stringify({
            error: "client_op_conflict",
            message: "同一操作幂等键对应了不同的请求参数，已拒绝重复使用。"
          }),
          {
            status: 409,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      if (existingOp.commit_state === "COMMITTED") {
        const snap = await loadAuthoritativeSessionState(env, session.userId, envelope.session_id);
        let parsedTail: any = {};
        try {
          parsedTail = existingOp.tail_result_json ? JSON.parse(existingOp.tail_result_json) : {};
        } catch {}
        return new Response(
          JSON.stringify({
            already_completed: true,
            run_id: existingOp.run_id,
            final_output: String(parsedTail?.finalOutput || ""),
            authoritative_git_state: buildPublicSessionSnapshot(snap)
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      if (existingOp.commit_state === "FAILED" || existingOp.commit_state === "ABORTED") {
        const storedStatus = Number(existingOp.failure_status || 409);
        return new Response(
          JSON.stringify({
            error: existingOp.failure_code || "run_aborted",
            run_id: existingOp.run_id,
            message: existingOp.failure_message || "该操作此前已失败或被中止，请重新发起请求。"
          }),
          {
            status: storedStatus >= 400 && storedStatus < 600 ? storedStatus : 409,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      const isAwaitingCommit = existingOp.status === "AWAITING_COMMIT";
      return new Response(
        JSON.stringify({
          error: "run_already_in_progress",
          awaiting_commit: isAwaitingCommit,
          run_id: existingOp.run_id,
          message: isAwaitingCommit
            ? "该请求的结果正在等待保存确认，请点击重试保存或放弃。"
            : "该请求正在执行中，请勿重复提交。"
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  } catch (err: any) {
    if (err instanceof SessionDeletedError) {
      return new Response(JSON.stringify({ error: "session_deleted", message: err.message }), {
        status: 410,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(
      JSON.stringify({
        error: "storage_unavailable",
        message: err?.message || "Storage unavailable"
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // Acquire authoritative per-session execution occupancy lock BEFORE arbitration, orchestration, or asset claim
  let hasSessionLock = false;
  const releaseLockOnAbort = async (abortInfo: {
    outcome: "FAILED" | "ABORTED";
    failureStatus?: number | null;
    failureCode?: string | null;
    failureMessage?: string | null;
  }) => {
    if (!hasSessionLock) return;
    hasSessionLock = false;
    await finishRunWithoutCommit(env, {
      userId: session.userId,
      sessionId: envelope.session_id,
      runId,
      ...abortInfo
    });
  };

  try {
    const lockRes = await acquireSessionExecutionLock(env, {
      userId: session.userId,
      sessionId: envelope.session_id,
      runId,
      clientOpId
    });
    if (!lockRes.ok) {
      return new Response(
        JSON.stringify({
          error: "session_busy",
          occupancy_phase: lockRes.occupancyPhase,
          awaiting_commit: lockRes.awaitingCommit,
          active_run_id: lockRes.activeRunId,
          message: lockRes.awaitingCommit
            ? "当前会话有待保存结果，请先重试保存或放弃后再发起新请求。"
            : "当前会话正在执行另一项任务，请等待完成后再试。"
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    hasSessionLock = true;
  } catch (lockErr: any) {
    if (lockErr instanceof SessionDeletedError) {
      return new Response(JSON.stringify({ error: "session_deleted", message: lockErr.message }), {
        status: 410,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(
      JSON.stringify({
        error: "storage_unavailable",
        message: lockErr?.message || "Storage unavailable"
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  let authoritativeState!: Awaited<ReturnType<typeof loadAuthoritativeSessionState>>;
  let effectiveIsReRun = false;
  let resolvedBaseCommitId: string | undefined = undefined;
  let expectedParentCommitId: string | null = null;
  let expectedBaseRevision: number | null = null;
  let orchestrationOptions!: OrchestrationOptions;
  let originalEnvelopeSnapshot!: typeof envelope;
  let dag!: Awaited<ReturnType<typeof runOrchestrationPipeline>>;

  try {
    // Bind new uploads strictly to this session and block cross-session R2 claims early
    const claimRes = await claimSessionUploads(
      env,
      session.userId,
      envelope.session_id,
      envelope.assets_manifest,
      Number(envelope.round_index || 1)
    );
    if (!claimRes.ok) {
      await releaseLockOnAbort({
        outcome: "ABORTED",
        failureStatus: claimRes.httpStatus,
        failureCode: claimRes.code,
        failureMessage: claimRes.reason
      });
      return new Response(
        JSON.stringify({
          error: claimRes.code,
          message: claimRes.reason
        }),
        {
          status: claimRes.httpStatus,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    try {
      authoritativeState = await loadAuthoritativeSessionState(
        env,
        session.userId,
        envelope.session_id
      );
    } catch (err: any) {
      if (err instanceof SessionDeletedError) {
        await releaseLockOnAbort({
          outcome: "ABORTED",
          failureStatus: 410,
          failureCode: "session_deleted",
          failureMessage: err.message
        });
        return new Response(JSON.stringify({ error: "session_deleted", message: err.message }), {
          status: 410,
          headers: { "Content-Type": "application/json" }
        });
      }
      await releaseLockOnAbort({
        outcome: "FAILED",
        failureStatus: 503,
        failureCode: "storage_unavailable",
        failureMessage: err?.message || "Storage unavailable"
      });
      return new Response(
        JSON.stringify({
          error: "storage_unavailable",
          message: err?.message || "Storage unavailable"
        }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    const ledgerById = new Map(authoritativeState.session_asset_ledger.map((a) => [a.asset_id, a]));
    envelope.assets_manifest.forEach((a) => {
      if (!a.in_memory_text && a.modality === "text_doc") {
        const hydrated = ledgerById.get(a.asset_id)?.in_memory_text;
        if (hydrated) a.in_memory_text = hydrated;
      }
    });

    const hasServerHistory = authoritativeState.commit_order.length > 0;
    const isNormalFlow = !body.reRouteMode || body.reRouteMode === "normal";
    const explicitNewTurnWithCanvasOverrides = body.isReRun === false && !requestedBaseCommitId;
    effectiveIsReRun =
      isReRun ||
      (!explicitNewTurnWithCanvasOverrides &&
        hasServerHistory &&
        (body.reRouteMode === "switch_template" || body.reRouteMode === "switch_model"));
    const useAuthoritativeHistoryFlow =
      hasServerHistory && (isNormalFlow || explicitNewTurnWithCanvasOverrides);

    resolvedBaseCommitId = undefined;
    expectedParentCommitId = null;
    expectedBaseRevision = null;
    let restoredReRunPlan: any = undefined;

    if (effectiveIsReRun) {
      const hasUnsubmittedUpload = (envelope.assets_manifest || []).some(
        (a) =>
          a.is_new === true && !!a.r2_key && !authoritativeState.committed_r2_keys.has(a.r2_key)
      );
      if (hasUnsubmittedUpload) {
        await releaseLockOnAbort({
          outcome: "ABORTED",
          failureStatus: 400,
          failureCode: "rerun_new_upload_forbidden",
          failureMessage: "画布微调模式禁止夹带未提交的新上传附件。"
        });
        return new Response(
          JSON.stringify({
            error: "rerun_new_upload_forbidden",
            message: "画布微调模式禁止夹带未提交的新上传附件。"
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      resolvedBaseCommitId =
        requestedBaseCommitId ||
        authoritativeState.branches[authoritativeState.active_branch_id]?.head_commit_id ||
        authoritativeState.commit_order[authoritativeState.commit_order.length - 1];
      const baseCommit = resolvedBaseCommitId
        ? authoritativeState.commits[resolvedBaseCommitId]
        : undefined;
      if (!resolvedBaseCommitId || !baseCommit) {
        await releaseLockOnAbort({
          outcome: "FAILED",
          failureStatus: 409,
          failureCode: "base_commit_not_found",
          failureMessage: "指定的基准修订提交不存在，无法执行画布微调。"
        });
        return new Response(
          JSON.stringify({
            error: "base_commit_not_found",
            message: "指定的基准修订提交不存在，无法执行画布微调。"
          }),
          {
            status: 409,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      expectedBaseRevision = Number(baseCommit.revision ?? 1);
      expectedParentCommitId = null;

      // Server-authoritative frozen input & recalled asset restoration BEFORE orchestration
      const restored = await restoreFrozenInputsForBaseCommit(env, {
        userId: session.userId,
        sessionId: envelope.session_id,
        baseCommit,
        snapshot: authoritativeState,
        targetLanguage: envelope.constraint_context?.target_language,
        outputStyle: envelope.constraint_context?.output_style
      });
      envelope.instruction_payload = restored.instructionPayload;
      envelope.round_index = restored.roundIndex;
      envelope.constraint_context = restored.constraintContext;
      envelope.assets_manifest = restored.assetsManifest;
      restoredReRunPlan = restored.frozenResolvedPlan;
    } else if (useAuthoritativeHistoryFlow) {
      envelope.assets_manifest = envelope.assets_manifest.filter(
        (a) =>
          a.is_new === true ||
          a.asset_id === "virtual-text-asset" ||
          ledgerById.has(a.asset_id) ||
          (!!a.r2_key && authoritativeState.committed_r2_keys.has(a.r2_key))
      );
    }

    const hasNewUploads = effectiveIsReRun
      ? false
      : (body.hasNewUploads ??
        envelope.metadata?.has_new_upload ??
        (envelope.assets_manifest || []).some((a) => a.is_new));
    const newUploadModalities = effectiveIsReRun
      ? []
      : (body.newUploadModalities ??
        envelope.metadata?.new_upload_modalities ??
        (envelope.assets_manifest || []).filter((a) => a.is_new).map((a) => a.modality));

    const authActiveBranch = effectiveIsReRun
      ? authoritativeState.commits[resolvedBaseCommitId!]?.branch_id ||
        authoritativeState.active_branch_id
      : useAuthoritativeHistoryFlow
        ? authoritativeState.active_branch_id
        : body.activeBranchId;
    const authBranchSummary = effectiveIsReRun
      ? undefined
      : useAuthoritativeHistoryFlow
        ? authoritativeState.branches[authActiveBranch || "main"]?.last_summary ||
          body.activeBranchSummary
        : body.activeBranchSummary;

    orchestrationOptions = {
      isReRun: effectiveIsReRun,
      reRouteMode: effectiveIsReRun
        ? body.reRouteMode === "switch_template"
          ? "switch_template"
          : "switch_model"
        : body.reRouteMode,
      chosenTemplateId: body.chosenTemplateId,
      chosenRoleModels: body.chosenRoleModels,
      customRolePrompts: body.customRolePrompts,
      customNodePrompt: body.customNodePrompt,
      hasPreviousRound: effectiveIsReRun
        ? false
        : useAuthoritativeHistoryFlow
          ? true
          : body.hasPreviousRound,
      previousRoundSummary: effectiveIsReRun
        ? undefined
        : useAuthoritativeHistoryFlow
          ? authBranchSummary || body.previousRoundSummary
          : body.previousRoundSummary,
      hadMediaAssets: effectiveIsReRun
        ? authoritativeState.session_asset_ledger.some(
            (a) => a.modality === "image" || a.modality === "audio" || a.modality === "text_doc"
          )
        : useAuthoritativeHistoryFlow
          ? authoritativeState.session_asset_ledger.some(
              (a) => a.modality === "image" || a.modality === "audio" || a.modality === "text_doc"
            )
          : body.hadMediaAssets,
      hasNewUploads,
      newUploadModalities,
      sessionAssetLedger: authoritativeState.session_asset_ledger,
      sessionCommits: authoritativeState.commits,
      activeBranchId: authActiveBranch,
      activeBranchSummary: authBranchSummary,
      branchCatalog: effectiveIsReRun
        ? authoritativeState.branch_catalog
        : useAuthoritativeHistoryFlow
          ? authoritativeState.branch_catalog
          : body.branchCatalog,
      perceptualCache: { ...authoritativeState.perceptual_cache },
      resolvedClarificationTargetBranchId: effectiveIsReRun
        ? undefined
        : body.resolvedClarificationTargetBranchId,
      candidateBudgetK: body.candidateBudgetK,
      frozenResolvedPlan: effectiveIsReRun ? restoredReRunPlan : undefined,
      disableBrowserInference:
        !!body.disableBrowserInference || body.capabilities?.webgpu_handover_v3 === false,
      hydrateMountedDocuments: async (mountedAssets) => {
        const ledgerAssetsToHydrate = mountedAssets.filter((a) => ledgerById.has(a.asset_id));
        if (ledgerAssetsToHydrate.length === 0) return;
        try {
          await hydrateDocumentTextBodies(
            env,
            session.userId,
            envelope.session_id,
            ledgerAssetsToHydrate
          );
          for (const hydrated of ledgerAssetsToHydrate) {
            const ledgerEntry = ledgerById.get(hydrated.asset_id);
            if (ledgerEntry && hydrated.in_memory_text) {
              ledgerEntry.in_memory_text = hydrated.in_memory_text;
            }
          }
        } catch (hydrationErr: any) {
          if (hydrationErr instanceof StorageUnavailableError) throw hydrationErr;
          throw new StorageUnavailableError(
            hydrationErr?.message || "Mounted document hydration unavailable"
          );
        }
      }
    };

    // 3. Run Gateway 3-Step Arbitration & Instantiate DAG FIRST
    originalEnvelopeSnapshot = structuredClone(envelope);
    try {
      dag = await runOrchestrationPipeline(env, envelope, orchestrationOptions);
    } catch (err: any) {
      console.error("Orchestration error:", err);
      if (err instanceof StorageUnavailableError) {
        await releaseLockOnAbort({
          outcome: "FAILED",
          failureStatus: 503,
          failureCode: "storage_unavailable",
          failureMessage: err.message
        });
        return new Response(
          JSON.stringify({
            error: "storage_unavailable",
            message: err.message
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      const orchestrationStatus = err instanceof TemplateMediaError ? 422 : 500;
      const safeMsg =
        err instanceof TemplateMediaError
          ? err.message
          : env.ENVIRONMENT === "production"
            ? "Failed to orchestrate task"
            : err.message || "Failed to orchestrate task";
      await releaseLockOnAbort({
        outcome: "FAILED",
        failureStatus: orchestrationStatus,
        failureCode: "orchestration_failed",
        failureMessage: safeMsg
      });
      return new Response(
        JSON.stringify({
          error: "orchestration_failed",
          message: safeMsg
        }),
        {
          status: orchestrationStatus,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  } catch (preExecErr: any) {
    if (preExecErr instanceof SessionDeletedError) {
      await releaseLockOnAbort({
        outcome: "ABORTED",
        failureStatus: 410,
        failureCode: "session_deleted",
        failureMessage: preExecErr.message
      });
      return new Response(
        JSON.stringify({ error: "session_deleted", message: preExecErr.message }),
        {
          status: 410,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    const safePreMsg =
      env.ENVIRONMENT === "production"
        ? "Failed to prepare execution"
        : preExecErr?.message || "Failed to prepare execution";
    await releaseLockOnAbort({
      outcome: "FAILED",
      failureStatus: 500,
      failureCode: "pre_execution_failed",
      failureMessage: safePreMsg
    });
    return new Response(
      JSON.stringify({
        error: "pre_execution_failed",
        message: safePreMsg
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  let planHash: string | undefined = undefined;

  if (!dag.is_security_violation && !dag.is_unreachable && !dag.is_clarification_required) {
    if (
      body.capabilities?.browser_model_revision !== true &&
      dag.nodes.some((node) => node.selected_model?.browser_revision)
    ) {
      const message = "请刷新页面后重试。当前页面不支持加载固定版本的浏览器模型。";
      await releaseLockOnAbort({
        outcome: "FAILED",
        failureStatus: 409,
        failureCode: "browser_model_revision_required",
        failureMessage: message
      });
      return Response.json({ error: "browser_model_revision_required", message }, { status: 409 });
    }
    try {
      dag.node_cache_version = 2;
      dag.browser_media_version = 1;
      planHash = await computePlanHash(dag, envelope);
      dag.reasoning_trace.plan_hash = planHash;

      const targetBranchId = dag.reasoning_trace?.target_branch_id || "main";
      if (!effectiveIsReRun) {
        expectedParentCommitId =
          authoritativeState.branches[targetBranchId]?.head_commit_id || null;
      }
      const freezeRes = await registerAndFreezeDagRunPlan(env, {
        runId,
        userId: session.userId,
        sessionId: envelope.session_id,
        clientOpId,
        requestDigest,
        planHash,
        dag,
        originalEnvelope: originalEnvelopeSnapshot,
        resolvedEnvelope: envelope,
        isReRun: effectiveIsReRun,
        baseCommitId: resolvedBaseCommitId,
        expectedParentCommitId,
        expectedBaseRevision
      });

      if (freezeRes.outcome === "op_conflict") {
        await releaseLockOnAbort({
          outcome: "ABORTED",
          failureStatus: 409,
          failureCode: "client_op_conflict",
          failureMessage: "同一操作幂等键对应了不同的请求参数，已拒绝重复使用。"
        });
        return new Response(
          JSON.stringify({
            error: "client_op_conflict",
            message: "同一操作幂等键对应了不同的请求参数，已拒绝重复使用。"
          }),
          {
            status: 409,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      if (freezeRes.outcome === "already_completed") {
        await releaseLockOnAbort({
          outcome: "ABORTED",
          failureStatus: 200,
          failureCode: "already_completed",
          failureMessage: "Duplicate replay resolved"
        });
        return new Response(
          JSON.stringify({
            already_completed: true,
            run_id: freezeRes.runId,
            final_output: freezeRes.finalOutput,
            authoritative_git_state: buildPublicSessionSnapshot(freezeRes.snapshot)
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      if (freezeRes.outcome === "failed_terminal") {
        await releaseLockOnAbort({
          outcome: "FAILED",
          failureStatus: freezeRes.failureStatus || 409,
          failureCode: freezeRes.failureCode || "run_aborted",
          failureMessage: freezeRes.failureMessage || "该操作已失败或被中止。"
        });
        return new Response(
          JSON.stringify({
            error: freezeRes.failureCode || "run_aborted",
            run_id: freezeRes.runId,
            message: freezeRes.failureMessage || "该操作已失败或被中止。"
          }),
          {
            status: freezeRes.failureStatus || 409,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      if (freezeRes.outcome === "in_progress") {
        await releaseLockOnAbort({
          outcome: "ABORTED",
          failureStatus: 409,
          failureCode: "run_already_in_progress",
          failureMessage: "该请求正在执行中，请勿重复提交。"
        });
        return new Response(
          JSON.stringify({
            error: "run_already_in_progress",
            run_id: freezeRes.runId,
            message: "该请求正在执行中，请勿重复提交。"
          }),
          {
            status: 409,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
    } catch (freezeErr: any) {
      if (freezeErr instanceof SessionDeletedError) {
        await releaseLockOnAbort({
          outcome: "ABORTED",
          failureStatus: 410,
          failureCode: "session_deleted",
          failureMessage: freezeErr.message
        });
        return new Response(
          JSON.stringify({ error: "session_deleted", message: freezeErr.message }),
          {
            status: 410,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      await releaseLockOnAbort({
        outcome: "FAILED",
        failureStatus: 503,
        failureCode: "plan_freeze_failed",
        failureMessage: freezeErr?.message || "冻结运行计划保存失败，已中止调度。"
      });
      return new Response(
        JSON.stringify({
          error: "plan_freeze_failed",
          message: freezeErr?.message || "冻结运行计划保存失败，已中止调度。"
        }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  }

  // 4. Dynamic billing alignment: pre-deduct credits for cloud models, zero pre-deduction for WebGPU
  let hasReservedCredit = false;
  let expectedCloudCost = 0;
  if (!dag.is_security_violation && !dag.is_unreachable && !dag.is_clarification_required) {
    expectedCloudCost = phaseCost(dag.nodes);
  }

  try {
    if (expectedCloudCost > 0) {
      // Cloud / Multi-Node / Fallback execution: atomic reservation of expected credits
      const reserveResult = await reservePhaseCredits(
        env,
        session.userId,
        runId,
        "initial_stream",
        "initial",
        expectedCloudCost
      );
      if (reserveResult === "conflict") {
        await releaseLockOnAbort({
          outcome: "ABORTED",
          failureStatus: 409,
          failureCode: "phase_already_reserved",
          failureMessage: "阶段积分预占冲突，请重试。"
        });
        return Response.json({ error: "phase_already_reserved" }, { status: 409 });
      }
      if (
        reserveResult === "insufficient_quota" &&
        (await hasPossibleCache(env, session.userId, envelope.session_id, dag.nodes))
      ) {
        expectedCloudCost = 0;
      } else if (reserveResult === "insufficient_quota") {
        const quotaMsg = `可用积分不足，执行该工作流需预扣 ${expectedCloudCost} 积分，请先充值额度。`;
        await releaseLockOnAbort({
          outcome: "FAILED",
          failureStatus: 403,
          failureCode: "insufficient_quota",
          failureMessage: quotaMsg
        });
        return new Response(
          JSON.stringify({
            error: "insufficient_quota",
            message: quotaMsg
          }),
          {
            status: 403,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
      hasReservedCredit = reserveResult === "reserved";
    }

    // 5. Return SSE Stream (with pre-deduction tracking for atomic billing + plan identity + occupancy lifecycle)
    const stream = await executeDAGStream(env, dag, envelope, {
      userId: session.userId,
      sessionId: envelope.session_id,
      hasPreDeducted: hasReservedCredit,
      preDeductedCredits: hasReservedCredit ? expectedCloudCost : 0,
      billingPhaseLabel: "initial_stream",
      billingRunId: runId,
      onRenewExecutionLock: () =>
        renewActiveRunLease(env, session.userId, envelope.session_id, runId),
      allowStandbyFailover: orchestrationOptions.reRouteMode !== "switch_model",
      runId,
      planHash,
      verifyAssetAccess: (asset) =>
        verifySessionAssetR2Access(env, session.userId, envelope.session_id, asset),
      onStepOutputsPersist: (stepOutputs) =>
        persistDagStepOutputs(env, runId, session.userId, stepOutputs),
      onIssueBrowserTailToken: () =>
        acquireBrowserTailCredential(env, session.userId, envelope.session_id, runId),
      onRegisterStagingAsset: (info) =>
        registerStagingGeneratedAsset(env, {
          userId: session.userId,
          sessionId: envelope.session_id,
          ...info
        }),
      onSettlePhaseBilling: (phaseParams) =>
        settleOrQueueBillingPhase(env, {
          userId: session.userId,
          runId,
          templateNameZh: dag.template.name_zh,
          ...phaseParams
        }),
      onSaveCloudTailResult: (tailPayload) =>
        saveCloudTailResult(env, {
          userId: session.userId,
          sessionId: envelope.session_id,
          runId,
          ...tailPayload
        }),
      onCompleteStateCommit: (payload) =>
        commitAuthoritativeSessionTurn(env, {
          userId: session.userId,
          sessionId: envelope.session_id,
          runId,
          envelope,
          dag: payload.dag,
          finalOutput: payload.finalOutput,
          generatedMedia: payload.generatedMedia,
          perceptualCacheUpdates: payload.perceptualCacheUpdates,
          authMode: "cloud",
          isReRun: effectiveIsReRun,
          baseCommitId: resolvedBaseCommitId,
          expectedParentCommitId,
          expectedBaseRevision
        }),
      onMarkAwaitingCommit: () =>
        markSessionAwaitingCommit(env, session.userId, envelope.session_id, runId),
      onFinishWithoutCommit: async (finishParams) => {
        await finishRunWithoutCommit(env, {
          userId: session.userId,
          sessionId: envelope.session_id,
          runId,
          ...finishParams
        });
      },
      ctx,
      clientCapabilities: {
        webgpu_handover_v3: body.capabilities?.webgpu_handover_v3 ?? !body.disableBrowserInference,
        browser_model_revision: body.capabilities?.browser_model_revision === true
      }
    });

    triggerLazyHandshakeSweep(env, ctx, session.userId);

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      }
    });
  } catch (err: any) {
    console.error("Execution error:", err);
    // Refund reserved credit if execution setup failed
    if (hasReservedCredit) {
      try {
        await settleOrQueueBillingPhase(env, {
          userId: session.userId,
          runId: runId,
          phase: "initial_stream",
          reservedCredits: expectedCloudCost,
          actualCost: 0
        });
      } catch (refundErr) {
        console.error("[Chat] Failed to refund reserved credit on execution error:", refundErr);
      }
    }
    const execErrMsg =
      env.ENVIRONMENT === "production"
        ? "Failed to execute task stream"
        : err.message || "Failed to execute task stream";
    await releaseLockOnAbort({
      outcome: "FAILED",
      failureStatus: 500,
      failureCode: "execution_failed",
      failureMessage: execErrMsg
    });
    return new Response(
      JSON.stringify({
        error: "execution_failed",
        message: execErrMsg
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}

/**
 * Handles resumption of multi-step DAG after client-side WebGPU execution finishes.
 * Features D1 Atomic CAS Anti-Replay Defense, Phase 2 Quota Settlement, and Standby Failover.
 */
export async function handleChatContinue(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  let body: {
    continuation_token: string;
    status: "success" | "candidate_failed";
    client_step_output?: string;
    output_asset_id?: string;
    failed_model_id?: string;
    error_reason?: string;
    upstream_context?: string;
    envelope: UnifiedProtocolEnvelope;
    orchestration_options?: OrchestrationOptions;
  };

  const parsedContinue = await readJsonWithSizeLimit<any>(request, 1280 * 1024);
  if (!parsedContinue.ok) {
    return new Response(
      JSON.stringify({
        error: parsedContinue.status === 413 ? "payload_too_large" : "Invalid JSON",
        ...(parsedContinue.status === 413
          ? { message: "Continuation payload exceeds maximum allowed limit" }
          : {})
      }),
      {
        status: parsedContinue.status,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  body = parsedContinue.data;

  if (!body.continuation_token || !body.status || !body.envelope) {
    return new Response(JSON.stringify({ error: "Missing required continuation parameters" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (body.status !== "success" && body.status !== "candidate_failed") {
    return new Response(JSON.stringify({ error: "invalid_continuation_status" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (
    body.client_step_output !== undefined &&
    body.client_step_output !== null &&
    typeof body.client_step_output !== "string"
  ) {
    return new Response(JSON.stringify({ error: "invalid_client_step_output" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (
    body.upstream_context !== undefined &&
    body.upstream_context !== null &&
    typeof body.upstream_context !== "string"
  ) {
    return new Response(JSON.stringify({ error: "invalid_upstream_context" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  // Enforce security boundary on continuation step outputs to prevent memory exhaustion
  const MAX_CONTINUATION_PAYLOAD_CHARS = 512 * 1024;
  if (
    typeof body.client_step_output === "string" &&
    body.client_step_output.length > MAX_CONTINUATION_PAYLOAD_CHARS
  ) {
    return new Response(
      JSON.stringify({
        error: "payload_too_large",
        message: "Client step output exceeds maximum allowed limit (512KB)"
      }),
      {
        status: 413,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  if (
    typeof body.upstream_context === "string" &&
    body.upstream_context.length > MAX_CONTINUATION_PAYLOAD_CHARS
  ) {
    return new Response(
      JSON.stringify({
        error: "payload_too_large",
        message: "Upstream context exceeds maximum allowed limit (512KB)"
      }),
      {
        status: 413,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // 1. Verify continuation JWT token
  const claims = await verifyJWT(body.continuation_token, env.JWT_SECRET);
  if (!claims || !claims.jti || !claims.sub || claims.nxt === undefined) {
    const badTokenRate = checkRateLimit(`continue_invalid:${session.userId}`);
    if (!badTokenRate.allowed) {
      return new Response(
        JSON.stringify({
          error: "rate_limited",
          retry_after: badTokenRate.retryAfter,
          message: `请求过于频繁，请稍候 ${badTokenRate.retryAfter} 秒后再试。`
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Retry-After": String(badTokenRate.retryAfter)
          }
        }
      );
    }
    return new Response(
      JSON.stringify({
        error: "invalid_or_expired_token",
        message: "续接令牌无效或已过期，请重新发起会话。"
      }),
      {
        status: 401,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  if (claims.sub !== session.userId) {
    return new Response(
      JSON.stringify({
        error: "forbidden",
        message: "跨用户非法续接访问。"
      }),
      {
        status: 403,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // Enforce bounded per-user rate limit BEFORE any DB/plan load, handshake claim, R2 read, or Workers AI call
  const contRateLimit = checkRateLimit(`continue:${session.userId}`, 12);
  if (!contRateLimit.allowed) {
    return new Response(
      JSON.stringify({
        error: "rate_limited",
        retry_after: contRateLimit.retryAfter,
        message: `请求过于频繁，请稍候 ${contRateLimit.retryAfter} 秒后再试。`
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Retry-After": String(contRateLimit.retryAfter)
        }
      }
    );
  }

  // 2. Validate handshake record pre-condition before DAG compilation and billing
  const handshakeRecord = await env.DB.prepare(
    `
    SELECT status, expires_at FROM dag_handshakes
    WHERE handshake_id = ? AND user_id = ?
  `
  )
    .bind(claims.jti, session.userId)
    .first<any>();

  if (
    !handshakeRecord ||
    handshakeRecord.status !== "ISSUED" ||
    new Date(handshakeRecord.expires_at) <= new Date()
  ) {
    return new Response(
      JSON.stringify({
        error: "handshake_already_consumed_or_expired",
        message: "该任务接力握手已被消费或已超时，严禁重放执行。"
      }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  if (!body.envelope || claims.sid !== body.envelope.session_id) {
    return new Response(
      JSON.stringify({
        error: "session_mismatch",
        message: "接力令牌与当前会话不匹配，严禁跨会话接力。"
      }),
      {
        status: 403,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // Trigger lazy sweep for expired orphan records & deferred R2 cleanups in background
  triggerLazyHandshakeSweep(env, ctx, session.userId);

  // 3. Require authoritative frozen DAG plan by (run_id, plan_hash).
  // Every production /api/chat handover freezes a dag_run_plans record and embeds rid/ph in the JWT;
  // un-frozen legacy re-orchestration is closed so continuation can never drift or run orchestration pre-claim.
  const planRunId: string | undefined =
    typeof claims.rid === "string" && claims.rid.trim() ? claims.rid.trim() : undefined;
  const planHash: string | undefined = typeof claims.ph === "string" ? claims.ph : undefined;

  if (!planRunId) {
    return new Response(
      JSON.stringify({
        error: "plan_identity_mismatch",
        message: "续接令牌缺少冻结执行计划标识，请重新发起会话。"
      }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  const frozenPlan = await loadAndVerifyDagRunPlan(
    env,
    session.userId,
    planRunId,
    planHash || "",
    body.envelope.session_id
  );
  if (!frozenPlan) {
    return new Response(
      JSON.stringify({
        error: "plan_identity_mismatch",
        message: "续接计划签名与冻结执行图不一致或已失效，禁止跨图续接。"
      }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const dag = frozenPlan.dag;
  const effectiveEnvelope = frozenPlan.resolvedEnvelope || frozenPlan.envelope;
  const storedStepOutputs: Record<string, string> = frozenPlan.stepOutputs || {};
  const planIsReRun = frozenPlan.isReRun;
  const planBaseCommitId = frozenPlan.baseCommitId;
  const planExpectedParentCommitId = frozenPlan.expectedParentCommitId;
  const planExpectedBaseRevision = frozenPlan.expectedBaseRevision;
  const planExecOwner = frozenPlan.execOwner;
  if (frozenPlan.commitState === "COMMITTED") {
    return new Response(
      JSON.stringify({
        error: "already_committed",
        message: "该运行已完成状态提交，禁止重放执行。"
      }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  if (frozenPlan.commitState === "FAILED" || frozenPlan.commitState === "ABORTED") {
    return new Response(
      JSON.stringify({
        error: "run_aborted",
        message: "该运行已失败或已被用户放弃，无法继续执行。"
      }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  let startStepIndex = Number(claims.nxt);
  let injectedUpstreamText = "";
  let hasClientSuppliedContinuationText = false;
  const phase1Bundle = extractHandoverBundleFromStepOutputs(storedStepOutputs);
  const allowStandbyFailover =
    phase1Bundle.allowStandbyFailover !== undefined ? phase1Bundle.allowStandbyFailover : true;

  // Cheap pre-claim checks (candidate_failed bounds & browser revision capability) run BEFORE claiming handshake, R2 media, or Workers AI
  const preliminaryStartStepIndex =
    body.status === "candidate_failed" ? Math.max(0, startStepIndex - 1) : startStepIndex;
  if (body.status === "candidate_failed" && !dag.nodes[preliminaryStartStepIndex]) {
    return new Response(
      JSON.stringify({ error: "invalid_step_index", message: "续接步骤索引越界" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const supportsBrowserRevision = (body as any).capabilities?.browser_model_revision === true;
  if (
    !supportsBrowserRevision &&
    dag.nodes.slice(preliminaryStartStepIndex).some((node) => node.selected_model?.browser_revision)
  ) {
    return Response.json(
      {
        error: "browser_model_revision_required",
        message: "请刷新页面后重试。当前页面不支持加载固定版本的浏览器模型。"
      },
      { status: 409 }
    );
  }

  // Acquire bounded, exclusive handshake claim BEFORE any R2 media verification, AI safety audit, or authoritative mutation
  const claimResult = await claimContinuationHandshake(env, {
    userId: session.userId,
    sessionId: effectiveEnvelope.session_id,
    handshakeId: claims.jti
  });
  if (!claimResult.ok) {
    if (claimResult.reason === "attempts_exceeded") {
      return Response.json(
        {
          error: "handshake_attempts_exceeded",
          message: "该接力握手重试次数已达上限，请重新发起会话。"
        },
        { status: 429 }
      );
    }
    return Response.json(
      {
        error:
          claimResult.reason === "in_progress"
            ? "handshake_in_progress"
            : "handshake_already_consumed_or_expired",
        message:
          claimResult.reason === "in_progress"
            ? "该任务接力正在处理中，请勿重复提交。"
            : "该任务接力握手已被消费或已超时，严禁重放执行。"
      },
      { status: 409 }
    );
  }
  const handshakeClaimToken = claimResult.claimToken;
  let claimActive = true;

  let hasReservedCredit = false;
  let expectedContinueCost = 0;
  const billingRunId = planRunId;
  const resumePhaseLabel = "resume_" + claims.jti;
  const clientSupportsWebGPU =
    (body as any).capabilities?.webgpu_handover_v3 ??
    (body as any).orchestration_options?.capabilities?.webgpu_handover_v3 ??
    true;
  let completedBrowserNode: CompletedBrowserNodeReceipt | undefined = undefined;

  try {
    if (body.status === "candidate_failed") {
      // Standby Failover: The node that failed was step (claims.nxt - 1)
      const failedStepIdx = Math.max(0, startStepIndex - 1);
      const targetNode = dag.nodes[failedStepIdx];
      if (!targetNode) {
        return new Response(
          JSON.stringify({ error: "invalid_step_index", message: "续接步骤索引越界" }),
          { status: 400 }
        );
      }

      if (!allowStandbyFailover) {
        const lockedFailMsg = `岗位【${targetNode.role.name_zh}】当前处于锁定模型重跑模式且端侧执行失败，禁止越权切换备用模型。`;
        const aborted = await abortClaimedContinuationHandshake(env, {
          userId: session.userId,
          sessionId: effectiveEnvelope.session_id,
          runId: planRunId,
          handshakeId: claims.jti,
          claimToken: handshakeClaimToken,
          outcome: "FAILED",
          failureStatus: 409,
          failureCode: "locked_model_failed",
          failureMessage: lockedFailMsg
        });
        claimActive = false;
        if (!aborted) {
          return Response.json(
            {
              error: "handshake_already_consumed_or_expired",
              message: "接力认领已过期或失效，禁止中止状态。"
            },
            { status: 409 }
          );
        }
        return new Response(
          JSON.stringify({
            error: "locked_model_failed",
            message: lockedFailMsg
          }),
          {
            status: 409,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      const targetNodeId = targetNode.node_id || targetNode.role.role_id;
      const dispatchedMeta: DispatchedBrowserHandshakeMeta | undefined =
        phase1Bundle.dispatchedBrowserByHandshake?.[claims.jti];
      const serverDispatchedModel =
        dispatchedMeta &&
        dispatchedMeta.node_id === targetNodeId &&
        dispatchedMeta.step_index === failedStepIdx
          ? [targetNode.selected_model, ...(targetNode.standby_models || [])].find(
              (m) => m && m.model_id === dispatchedMeta.model_id
            )
          : undefined;
      const failedModelId =
        serverDispatchedModel?.model_id ||
        body.failed_model_id ||
        targetNode.selected_model.model_id;
      // Combine current browser failure with server-authoritative failed_model_ids_by_node (never trust client list)
      const serverFailedForNode = new Set<string>(
        phase1Bundle.failedModelIdsByNode?.[targetNodeId] || []
      );
      serverFailedForNode.add(failedModelId);
      const mergedFailedByNode: Record<string, string[]> = {
        ...(phase1Bundle.failedModelIdsByNode || {}),
        [targetNodeId]: Array.from(serverFailedForNode)
      };
      storedStepOutputs[HANDOVER_KEY_FAILED_MODELS] = JSON.stringify(mergedFailedByNode);
      const availableStandbys = (targetNode.standby_models || []).filter(
        (m) => !serverFailedForNode.has(m.model_id) && m.inference_target !== "browser"
      );

      if (availableStandbys.length === 0) {
        const noStandbyMsg = `岗位【${targetNode.role.name_zh}】首选端侧模型异常，且无可用云端备选模型。任务无法容灾。`;
        const aborted = await abortClaimedContinuationHandshake(env, {
          userId: session.userId,
          sessionId: effectiveEnvelope.session_id,
          runId: planRunId,
          handshakeId: claims.jti,
          claimToken: handshakeClaimToken,
          outcome: "FAILED",
          failureStatus: 500,
          failureCode: "no_standby_models_available",
          failureMessage: noStandbyMsg
        });
        claimActive = false;
        if (!aborted) {
          return Response.json(
            {
              error: "handshake_already_consumed_or_expired",
              message: "接力认领已过期或失效，禁止中止状态。"
            },
            { status: 409 }
          );
        }
        return new Response(
          JSON.stringify({
            error: "no_standby_models_available",
            message: noStandbyMsg
          }),
          {
            status: 500,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      // Transparently advance to Top Standby cloud model
      phase1Bundle.consumedAssetIds = consumedBeforeRetry(
        dag.nodes,
        failedStepIdx,
        effectiveEnvelope,
        phase1Bundle,
        claims.jti
      );
      targetNode.selected_model = availableStandbys[0];
      targetNode.standby_models = availableStandbys.slice(1);
      targetNode.downgraded = true;
      startStepIndex = failedStepIdx;
      const prevNode = failedStepIdx > 0 ? dag.nodes[failedStepIdx - 1] : undefined;
      const prevNodeId = prevNode ? prevNode.node_id || prevNode.role.role_id : "";
      const serverPrevOutput = prevNodeId ? phase1Bundle.nodeTextOutputs[prevNodeId] : undefined;
      // Never accept client-supplied upstream_context when Step-0 itself failed (there is no prior step output)
      if (failedStepIdx === 0) {
        injectedUpstreamText = "";
      } else if (serverPrevOutput) {
        injectedUpstreamText = serverPrevOutput;
      } else {
        injectedUpstreamText = sanitizeClientStepOutput(body.upstream_context || "");
        hasClientSuppliedContinuationText = !!injectedUpstreamText.trim();
      }
    } else {
      // Success path: Sanitize client step output before feeding downstream and record it in stepOutputs for reducer_merge
      injectedUpstreamText = sanitizeClientStepOutput(body.client_step_output || "");
      hasClientSuppliedContinuationText = !!injectedUpstreamText.trim();
      const completedIdx = startStepIndex - 1;
      if (completedIdx >= 0 && dag.nodes[completedIdx]) {
        const completedStepNode = dag.nodes[completedIdx];
        const completedNodeId = completedStepNode.node_id || completedStepNode.role.role_id;
        const expected = (completedStepNode.role?.out_modalities || []).find(
          (m) => m === "image" || m === "audio"
        );
        let claimedMedia: (typeof phase1Bundle.generatedMedia)[number] | undefined = undefined;
        if (planRunId && expected && (body.output_asset_id || dag.browser_media_version)) {
          const media = await claimBrowserMedia(
            env,
            session.userId,
            effectiveEnvelope.session_id,
            planRunId,
            completedIdx,
            body.output_asset_id,
            expected
          );
          if (!media) return Response.json({ error: "invalid_browser_media" }, { status: 422 });
          // Assign producer_node_id strictly from frozen plan step (never trust client-reported producer)
          media.producer_node_id = completedNodeId;
          media.filename =
            media.filename || `${media.asset_id}.${media.modality === "image" ? "png" : "wav"}`;
          claimedMedia = media;
          phase1Bundle.generatedMedia.push(media);
        }
        storedStepOutputs[completedNodeId] = injectedUpstreamText;
        const outputs: NodeOutputFact[] = [];
        if (claimedMedia) {
          outputs.push({
            producer_node_id: completedNodeId,
            kind: claimedMedia.modality,
            asset_id: claimedMedia.asset_id,
            filename: claimedMedia.filename,
            modality: claimedMedia.modality,
            status: "staging"
          });
        } else if (injectedUpstreamText.trim()) {
          outputs.push({
            producer_node_id: completedNodeId,
            kind: "text"
          });
        }
        const dispatchedMeta: DispatchedBrowserHandshakeMeta | undefined =
          phase1Bundle.dispatchedBrowserByHandshake?.[claims.jti];
        const serverDispatchedModel =
          dispatchedMeta &&
          dispatchedMeta.node_id === completedNodeId &&
          dispatchedMeta.step_index === completedIdx
            ? [completedStepNode.selected_model, ...(completedStepNode.standby_models || [])].find(
                (m) => m && m.model_id === dispatchedMeta.model_id
              )
            : undefined;
        const actualCompletedModel = serverDispatchedModel || completedStepNode.selected_model;
        const browserWasFailover =
          Boolean(dispatchedMeta?.was_failover) ||
          Boolean(
            actualCompletedModel &&
            completedStepNode.selected_model &&
            actualCompletedModel.model_id !== completedStepNode.selected_model.model_id
          ) ||
          (phase1Bundle.failedModelIdsByNode?.[completedNodeId]?.length ?? 0) > 0;
        completedBrowserNode = {
          node_id: completedNodeId,
          role_id: completedStepNode.role.role_id,
          model_id: actualCompletedModel?.model_id,
          model_name: actualCompletedModel?.display_name,
          ...(browserWasFailover ? { was_failover: true } : {}),
          step_index: completedIdx,
          handshake_id: claims.jti,
          outputs
        };
      }
    }

    if (hasClientSuppliedContinuationText) {
      // Renew claim lease before bounded AI safety audit so a live request is not preempted mid-audit
      const renewed = await renewContinuationHandshakeClaim(env, {
        userId: session.userId,
        handshakeId: claims.jti,
        claimToken: handshakeClaimToken
      });
      if (!renewed) {
        claimActive = false;
        return Response.json(
          {
            error: "handshake_already_consumed_or_expired",
            message: "接力认领已过期或失效，请重新发起会话。"
          },
          { status: 409 }
        );
      }
      const contAudit = await performBoundedGatewaySafetyAudit(env, injectedUpstreamText);
      if (!contAudit.isSafe) {
        const aborted = await abortClaimedContinuationHandshake(env, {
          userId: session.userId,
          sessionId: effectiveEnvelope.session_id,
          runId: planRunId,
          handshakeId: claims.jti,
          claimToken: handshakeClaimToken,
          outcome: "ABORTED",
          failureStatus: 403,
          failureCode: "security_policy_violation",
          failureMessage: "续跑提交内容违反安全策略，已被边界网关拦截。"
        });
        claimActive = false;
        if (!aborted) {
          return Response.json(
            {
              error: "handshake_already_consumed_or_expired",
              message: "接力认领已过期或失效，禁止中止状态。"
            },
            { status: 409 }
          );
        }
        return new Response(
          JSON.stringify({
            error: "security_policy_violation",
            reason: contAudit.reason || "SECURITY_POLICY_VIOLATION",
            message: "续跑提交内容违反安全策略，已被边界网关拦截。"
          }),
          {
            status: 403,
            headers: { "Content-Type": "application/json" }
          }
        );
      }
    }

    if (startStepIndex >= dag.nodes.length) {
      return new Response(
        JSON.stringify({ error: "step_already_completed", message: "流水线所有步骤已完成" }),
        { status: 400 }
      );
    }

    // 4. Two-Phase Commit (2PC) for Phase 2: credit reservation followed by atomic handshake transition.
    // Even zero-amount continuation reservations MUST execute reservePhaseCredits so the trigger consumes the handshake and transitions ownership.
    const remainingNodes = dag.nodes.slice(startStepIndex);
    if (
      !supportsBrowserRevision &&
      remainingNodes.some((node) => node.selected_model?.browser_revision)
    ) {
      return Response.json(
        {
          error: "browser_model_revision_required",
          message: "请刷新页面后重试。当前页面不支持加载固定版本的浏览器模型。"
        },
        { status: 409 }
      );
    }
    expectedContinueCost = phaseCost(remainingNodes);

    const takeover =
      body.status === "candidate_failed" && planRunId && planExecOwner === "BROWSER_TAIL";
    const reserveResume = (cost: number) =>
      reservePhaseCredits(
        env,
        session.userId,
        billingRunId,
        resumePhaseLabel,
        "resume",
        cost,
        claims.jti,
        takeover ? effectiveEnvelope.session_id : undefined,
        planRunId ? effectiveEnvelope.session_id : undefined,
        handshakeClaimToken
      );
    let reservation = await reserveResume(expectedContinueCost);
    if (
      reservation === "insufficient_quota" &&
      expectedContinueCost > 0 &&
      (await hasPossibleCache(env, session.userId, effectiveEnvelope.session_id, remainingNodes))
    ) {
      expectedContinueCost = 0;
      reservation = await reserveResume(0);
    }
    if (reservation !== "reserved") {
      const quota = reservation === "insufficient_quota";
      if (!quota) {
        claimActive = false;
      }
      return Response.json(
        {
          error: quota ? "insufficient_quota" : "handshake_already_consumed_or_expired",
          message: quota ? "后续云端任务积分不足" : "任务已被接管或握手已失效"
        },
        { status: quota ? 403 : 409 }
      );
    }
    claimActive = false;
    hasReservedCredit = expectedContinueCost > 0;
  } finally {
    if (claimActive) {
      await releaseContinuationHandshakeClaim(env, {
        userId: session.userId,
        handshakeId: claims.jti,
        claimToken: handshakeClaimToken
      }).catch(() => {});
    }
  }

  // 5. Execute resumed DAG stream
  try {
    const stream = await executeDAGStream(env, dag, effectiveEnvelope, {
      userId: session.userId,
      sessionId: effectiveEnvelope.session_id,
      hasPreDeducted: hasReservedCredit,
      preDeductedCredits: hasReservedCredit ? expectedContinueCost : 0,
      billingPhaseLabel: resumePhaseLabel,
      billingRunId,
      onRenewExecutionLock: planRunId
        ? () => renewActiveRunLease(env, session.userId, effectiveEnvelope.session_id, planRunId)
        : undefined,
      startStepIndex,
      injectedUpstreamText,
      continuationHandshakeId: claims.jti,
      completedBrowserNode,
      allowStandbyFailover,
      runId: planRunId,
      planHash,
      stepOutputs: storedStepOutputs,
      initialGeneratedMedia: phase1Bundle.generatedMedia,
      consumedAssetIds: phase1Bundle.consumedAssetIds,
      initialPerceptualUpdates: phase1Bundle.perceptualUpdates,
      verifyAssetAccess: (asset) =>
        verifySessionAssetR2Access(env, session.userId, effectiveEnvelope.session_id, asset),
      onStepOutputsPersist: planRunId
        ? (stepOutputs) => persistDagStepOutputs(env, planRunId, session.userId, stepOutputs)
        : undefined,
      onIssueBrowserTailToken: planRunId
        ? () =>
            acquireBrowserTailCredential(
              env,
              session.userId,
              effectiveEnvelope.session_id,
              planRunId
            )
        : undefined,
      onRegisterStagingAsset: (info) =>
        registerStagingGeneratedAsset(env, {
          userId: session.userId,
          sessionId: effectiveEnvelope.session_id,
          ...info
        }),
      onSettlePhaseBilling: (phaseParams) =>
        settleOrQueueBillingPhase(env, {
          userId: session.userId,
          runId: billingRunId,
          templateNameZh: dag.template.name_zh,
          ...phaseParams
        }),
      onSaveCloudTailResult: planRunId
        ? (tailPayload) =>
            saveCloudTailResult(env, {
              userId: session.userId,
              sessionId: effectiveEnvelope.session_id,
              runId: planRunId,
              ...tailPayload
            })
        : undefined,
      onCompleteStateCommit: planRunId
        ? (payload) =>
            commitAuthoritativeSessionTurn(env, {
              userId: session.userId,
              sessionId: effectiveEnvelope.session_id,
              runId: planRunId,
              envelope: effectiveEnvelope,
              dag: payload.dag,
              finalOutput: payload.finalOutput,
              generatedMedia: payload.generatedMedia,
              perceptualCacheUpdates: payload.perceptualCacheUpdates,
              authMode: "cloud",
              isReRun: planIsReRun,
              baseCommitId: planBaseCommitId,
              expectedParentCommitId: planExpectedParentCommitId,
              expectedBaseRevision: planExpectedBaseRevision
            })
        : undefined,
      onMarkAwaitingCommit: planRunId
        ? () =>
            markSessionAwaitingCommit(env, session.userId, effectiveEnvelope.session_id, planRunId)
        : undefined,
      onFinishWithoutCommit: planRunId
        ? async (finishParams) => {
            await finishRunWithoutCommit(env, {
              userId: session.userId,
              sessionId: effectiveEnvelope.session_id,
              runId: planRunId,
              ...finishParams
            });
          }
        : undefined,
      ctx,
      clientCapabilities: {
        webgpu_handover_v3: Boolean(clientSupportsWebGPU),
        browser_model_revision: supportsBrowserRevision
      }
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      }
    });
  } catch (err: any) {
    console.error("[ChatContinue] Stream execution error:", err);
    if (hasReservedCredit) {
      try {
        await settleOrQueueBillingPhase(env, {
          userId: session.userId,
          runId: billingRunId,
          phase: resumePhaseLabel,
          reservedCredits: expectedContinueCost,
          actualCost: 0
        });
      } catch (refundErr) {
        console.error("[ChatContinue] Failed to refund reserved credit:", refundErr);
      }
    }
    const contErrMsg =
      env.ENVIRONMENT === "production"
        ? "Failed to execute continuation stream"
        : err.message || "Failed to execute continuation stream";
    if (planRunId) {
      await finishRunWithoutCommit(env, {
        userId: session.userId,
        sessionId: effectiveEnvelope.session_id,
        runId: planRunId,
        outcome: "FAILED",
        failureStatus: 500,
        failureCode: "execution_failed",
        failureMessage: contErrMsg
      });
    }
    return new Response(
      JSON.stringify({
        error: "execution_failed",
        message: contErrMsg
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}
