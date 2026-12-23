import { Env } from "../types";
import { getSession } from "../auth/middleware";
import { readJsonWithSizeLimit } from "../lib/utils";
import { sweepPendingR2Cleanups, tombstoneAndPurgeSession } from "./session";

function rejectMismatchedHistoryAccount(request: Request, userId: string): Response | null {
  if (request.headers.get("X-History-Account") === userId) return null;
  return Response.json(
    { error: "history_account_mismatch", message: "账号已变更，请刷新页面。" },
    { status: 409 }
  );
}

const HISTORY_VERSION = "2";
const MAX_ROUND_BYTES = 512 * 1024;
const PAGE_SIZE = 25;
const encoder = new TextEncoder();

function historyResponse(body: object, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

function requireHistoryVersion(request: Request): Response | null {
  return request.headers.get("X-History-Version") === HISTORY_VERSION
    ? null
    : historyResponse({ error: "history_version_required", version: 2 }, 409);
}

function validRunId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
}

function positiveHistoryNumber(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

async function getRoundContentHash(round: Record<string, any>): Promise<string> {
  // Fixed field order. Display badges, timings and temporary URLs can differ on recovery.
  const content = {
    runId: round.runId,
    baseRunId: round.baseRunId || round.runId,
    roundIndex: positiveHistoryNumber(round.roundIndex),
    revision: positiveHistoryNumber(round.revision),
    userPrompt: round.userPrompt ?? "",
    assistantOutput: round.assistantOutput ?? "",
    isFastFailed: !!round.isFastFailed,
    generatedImageIds: [
      ...new Set(Array.isArray(round.generatedImageIds) ? round.generatedImageIds : [])
    ].sort(),
    ...(Array.isArray(round.generatedAudioIds) && round.generatedAudioIds.length
      ? { generatedAudioIds: [...new Set(round.generatedAudioIds)].sort() }
      : {}),
    assets: Array.isArray(round.assets)
      ? round.assets.map((asset: any) => ({
          id:
            asset?.id ?? asset?.asset_id ?? asset?.assetId ?? asset?.r2Key ?? asset?.r2_key ?? null,
          name: asset?.name ?? asset?.filename ?? null,
          type: asset?.type ?? asset?.mime_type ?? null
        }))
      : []
  };
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(content)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function getHistoryPage(
  request: Request,
  env: Env,
  userId: string,
  sessionId: string
): Promise<Response> {
  const before = new URL(request.url).searchParams.get("before");
  const cursor = before?.split(":").map(Number) ?? [
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER
  ];
  if (
    !sessionId.trim() ||
    sessionId.length > 64 ||
    (before !== null &&
      (!/^\d+:\d+:-?[1-9]\d*$/.test(before) || !cursor.every(Number.isSafeInteger)))
  ) {
    return historyResponse({ error: "invalid_history_page" }, 400);
  }
  // Legacy positions are negative. New inserts cannot shift a cursor into the old array.
  const rows = await env.DB.prepare(
    "WITH recent AS (" +
      " SELECT round_index, revision, row_no AS position, round_json FROM user_chat_history_runs" +
      " WHERE user_id = ?1 AND session_id = ?2 AND (round_index, revision, row_no) < (?3, ?4, ?5)" +
      " ORDER BY round_index DESC, revision DESC, row_no DESC LIMIT ?6" +
      "), archived AS (" +
      " SELECT MAX(0, CAST(COALESCE(json_extract(legacy.value, '$.roundIndex'), 0) AS INTEGER)) AS round_index," +
      " MAX(1, CAST(COALESCE(json_extract(legacy.value, '$.revision'), 1) AS INTEGER)) AS revision," +
      " CAST(legacy.key AS INTEGER) - json_array_length(s.rounds_json) AS position, legacy.value AS round_json" +
      " FROM user_chat_sessions s, json_each(CASE WHEN json_valid(s.rounds_json) THEN s.rounds_json ELSE '[]' END) legacy" +
      " WHERE s.user_id = ?1 AND s.session_id = ?2 AND legacy.type = 'object'" +
      ") SELECT * FROM recent UNION ALL SELECT * FROM archived" +
      " WHERE (round_index, revision, position) < (?3, ?4, ?5)" +
      " ORDER BY round_index DESC, revision DESC, position DESC LIMIT ?6"
  )
    .bind(userId, sessionId, ...cursor, PAGE_SIZE + 1)
    .all<{ round_index: number; revision: number; position: number; round_json: string }>();

  const rounds = [];
  let bytes = 0;
  let nextCursor: string | null = null;
  for (const row of rows.results || []) {
    bytes += encoder.encode(row.round_json).byteLength;
    if (rounds.length >= PAGE_SIZE || (rounds.length > 0 && bytes > MAX_ROUND_BYTES)) break;
    const round = JSON.parse(row.round_json);
    rounds.push({
      ...round,
      ...(row.position < 0 ? { historyLegacyKey: String(row.position) } : {})
    });
    nextCursor = [row.round_index, row.revision, row.position].join(":");
  }
  return historyResponse({
    rounds: rounds.reverse(),
    nextBefore: (rows.results?.length ?? 0) > rounds.length ? nextCursor : null
  });
}

export async function handleGetHistory(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return historyResponse({ error: "Unauthorized" }, 401);
  const rejected =
    rejectMismatchedHistoryAccount(request, session.userId) || requireHistoryVersion(request);
  if (rejected) return rejected;
  try {
    const sessionId = new URL(request.url).searchParams.get("sessionId");
    if (sessionId !== null) return await getHistoryPage(request, env, session.userId, sessionId);
    const sweepTask = sweepPendingR2Cleanups(env, session.userId);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sweepTask);
    const res = await env.DB.prepare(
      "SELECT session_id, trace_id, title, cost, duration, nodes_count, cached, pinned, updated_at" +
        " FROM user_chat_sessions WHERE user_id = ? ORDER BY pinned DESC, updated_at DESC, session_id LIMIT 200"
    )
      .bind(session.userId)
      .all<any>();
    return historyResponse({
      sessions: (res.results || []).map((r) => ({
        id: r.trace_id || r.session_id,
        sessionId: r.session_id,
        title: r.title,
        cost: r.cost,
        duration: r.duration,
        nodesCount: r.nodes_count,
        cached: !!r.cached,
        pinned: !!r.pinned,
        timestamp: new Date(r.updated_at).getTime() || Date.now()
      }))
    });
  } catch (err) {
    console.error("Failed to fetch history:", err);
    return historyResponse({ error: "Failed to fetch history" }, 500);
  }
}

export async function handleSaveHistory(request: Request, env: Env): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return historyResponse({ error: "Unauthorized" }, 401);
  const userId = session.userId;
  const rejected =
    rejectMismatchedHistoryAccount(request, userId) || requireHistoryVersion(request);
  if (rejected) return rejected;
  try {
    const parsedBody = await readJsonWithSizeLimit<any>(request, 1024 * 1024);
    if (!parsedBody.ok) {
      return historyResponse(
        {
          error:
            parsedBody.status === 413 ? "History payload too large (max 1MB)" : "Invalid JSON body"
        },
        parsedBody.status
      );
    }
    const body = parsedBody.data;
    if (!body || typeof body !== "object" || Array.isArray(body))
      return historyResponse({ error: "Invalid JSON object" }, 400);
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!sessionId || sessionId.length > 64)
      return historyResponse({ error: "Invalid sessionId" }, 400);
    const round = body.round;
    if (!round || typeof round !== "object" || Array.isArray(round) || !validRunId(round.runId)) {
      return historyResponse({ error: "Invalid runId in history round" }, 400);
    }
    if (round.baseRunId != null && !validRunId(round.baseRunId)) {
      return historyResponse({ error: "Invalid baseRunId in history round" }, 400);
    }
    const roundJson = JSON.stringify(round);
    if (encoder.encode(roundJson).byteLength > MAX_ROUND_BYTES) {
      return historyResponse({ error: "History round too large (max 512KiB)" }, 413);
    }

    const runId = round.runId;
    const contentHash = await getRoundContentHash(round);
    const title = ((typeof body.title === "string" && body.title.trim()) || "多模态任务编排").slice(
      0,
      100
    );
    const traceId = String(body.id || sessionId).slice(0, 128);
    const cost = String(body.cost ?? "0").slice(0, 32);
    const duration = String(body.duration ?? "0s").slice(0, 32);
    const nodesCount = Math.max(0, Math.min(1000, Math.floor(Number(body.nodesCount) || 1)));
    const cached = body.cached ? 1 : 0;
    const live =
      "NOT EXISTS (SELECT 1 FROM chat_session_states WHERE user_id = ?1 AND session_id = ?2 AND deleted_at IS NOT NULL)";
    const legacyMatch =
      " FROM json_each(CASE WHEN json_valid(s.rounds_json) THEN s.rounds_json ELSE '[]' END) legacy" +
      " WHERE json_extract(CASE WHEN legacy.type = 'object' THEN legacy.value END, '$.runId') = ?3";
    // Legacy display records may have no plan. A known run can only be saved to its own session.
    const matchesSession = (param: "?3" | "?9") =>
      `NOT EXISTS (SELECT 1 FROM dag_run_plans WHERE user_id = ?1 AND run_id = ${param} AND session_id <> ?2)`;
    const result = await env.DB.batch<{
      deleted: number;
      matches_session: number;
      present: number;
      content_hash: string | null;
      legacy_round: string | null;
    }>([
      env.DB.prepare(
        "INSERT INTO user_chat_sessions (user_id, session_id, trace_id, title, cost, duration, nodes_count, cached, rounds_json)" +
          " SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '[]' WHERE " +
          live +
          " AND " +
          matchesSession("?9") +
          " AND (SELECT COUNT(*) FROM user_chat_sessions WHERE user_id = ?1) < 200" +
          " ON CONFLICT(user_id, session_id) DO NOTHING"
      ).bind(userId, sessionId, traceId, title, cost, duration, nodesCount, cached, runId),
      env.DB.prepare(
        "INSERT INTO user_chat_history_runs (user_id, session_id, run_id, round_json, content_hash, round_index, revision)" +
          " SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 FROM user_chat_sessions s" +
          " WHERE s.user_id = ?1 AND s.session_id = ?2 AND " +
          live +
          " AND " +
          matchesSession("?3") +
          " AND NOT EXISTS (SELECT 1" +
          legacyMatch +
          ")" +
          " ON CONFLICT(user_id, session_id, run_id) DO NOTHING"
      ).bind(
        userId,
        sessionId,
        runId,
        roundJson,
        contentHash,
        positiveHistoryNumber(round.roundIndex),
        positiveHistoryNumber(round.revision)
      ),
      env.DB.prepare(
        "UPDATE user_chat_sessions SET updated_at = datetime('now'), cost = ?3, duration = ?4, nodes_count = ?5, cached = ?6" +
          " WHERE user_id = ?1 AND session_id = ?2 AND changes() > 0"
      ).bind(userId, sessionId, cost, duration, nodesCount, cached),
      env.DB.prepare(
        "SELECT EXISTS(SELECT 1 FROM chat_session_states WHERE user_id = ?1 AND session_id = ?2 AND deleted_at IS NOT NULL) AS deleted," +
          " EXISTS(SELECT 1 FROM user_chat_sessions WHERE user_id = ?1 AND session_id = ?2) AS present," +
          matchesSession("?3") +
          " AS matches_session," +
          " (SELECT content_hash FROM user_chat_history_runs WHERE user_id = ?1 AND session_id = ?2 AND run_id = ?3) AS content_hash," +
          " (SELECT (SELECT legacy.value" +
          legacyMatch +
          " LIMIT 1) FROM user_chat_sessions s" +
          " WHERE s.user_id = ?1 AND s.session_id = ?2) AS legacy_round"
      ).bind(userId, sessionId, runId)
    ]);
    const outcome = result[3].results?.[0];
    if (!outcome) throw new Error("Missing history write outcome");
    if (outcome.deleted) return historyResponse({ error: "session_deleted" }, 410);
    if (!outcome.matches_session)
      return historyResponse({ error: "history_run_conflict", sessionId, runId }, 409);
    if (!outcome.present) return historyResponse({ error: "history_session_limit_exceeded" }, 429);
    const savedHash =
      outcome.content_hash ??
      (typeof outcome.legacy_round === "string"
        ? await getRoundContentHash(JSON.parse(outcome.legacy_round))
        : null);
    if (savedHash !== contentHash)
      return historyResponse({ error: "history_run_conflict", sessionId, runId }, 409);
    return historyResponse({ success: true, sessionId, runId });
  } catch (err) {
    console.error("Failed to save history:", err);
    return historyResponse({ error: "Failed to save history" }, 500);
  }
}

export async function handleUpdateHistoryItem(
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

  const accountMismatch = rejectMismatchedHistoryAccount(request, session.userId);
  if (accountMismatch) return accountMismatch;

  try {
    const parsedPatch = await readJsonWithSizeLimit<any>(request, 64 * 1024);
    if (!parsedPatch.ok) {
      return new Response(
        JSON.stringify({
          error: parsedPatch.status === 413 ? "Payload too large" : "Invalid JSON body"
        }),
        {
          status: parsedPatch.status,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    const rawBody = parsedPatch.data;
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return new Response(JSON.stringify({ error: "Invalid JSON object" }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }
    const body = rawBody;
    const updates: string[] = [];
    const values: any[] = [];

    if (body.title !== undefined) {
      const sanitizedTitle = String(body.title).trim().slice(0, 100);
      updates.push("title = ?");
      values.push(sanitizedTitle);
    }
    if (body.pinned !== undefined) {
      updates.push("pinned = ?");
      values.push(body.pinned ? 1 : 0);
    }

    if (updates.length === 0) {
      return new Response(JSON.stringify({ success: true }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    updates.push("updated_at = datetime('now')");
    values.push(sessionId);
    values.push(session.userId);

    await env.DB.prepare(
      `UPDATE user_chat_sessions SET ${updates.join(", ")} WHERE session_id = ? AND user_id = ?`
    )
      .bind(...values)
      .run();

    return new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    });
  } catch (err: any) {
    console.error("Failed to update history item:", err);
    const isDev = env.ENVIRONMENT === "development";
    const errorMessage = isDev
      ? err?.message || "Failed to update history"
      : "Failed to update history";
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
}

export async function handleDeleteHistoryItem(
  request: Request,
  env: Env,
  sessionId: string,
  ctx?: ExecutionContext
): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const accountMismatch = rejectMismatchedHistoryAccount(request, session.userId);
  if (accountMismatch) return accountMismatch;

  try {
    const deleteRes = await tombstoneAndPurgeSession(env, session.userId, sessionId, ctx);
    if (deleteRes.busy) {
      return new Response(
        JSON.stringify({
          error: "session_busy",
          occupancy_phase: deleteRes.occupancyPhase || "EXECUTING",
          active_run_id: deleteRes.activeRunId || null,
          message:
            deleteRes.occupancyPhase === "AWAITING_COMMIT"
              ? "当前会话有待保存结果，请先重试保存或放弃后再删除。"
              : "当前会话正在运行中，请完成后再删除。"
        }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" }
    });
  } catch (err: any) {
    console.error("Failed to delete history item:", err);
    const isDev = env.ENVIRONMENT === "development";
    const errorMessage = isDev
      ? err?.message || "Failed to delete history"
      : "Failed to delete history";
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
}
