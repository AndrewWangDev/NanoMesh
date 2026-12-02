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

export async function handleGetHistory(
  request: Request,
  env: Env,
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
    const sweepTask = sweepPendingR2Cleanups(env, session.userId);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(sweepTask);
    }
    const res = await env.DB.prepare(
      `SELECT session_id, user_id, trace_id, title, cost, duration, nodes_count, cached, pinned, rounds_json, created_at, updated_at
       FROM user_chat_sessions
       WHERE user_id = ?
       ORDER BY pinned DESC, updated_at DESC
       LIMIT 50`
    )
      .bind(session.userId)
      .all<any>();

    const sessions = (res.results || []).map((r) => {
      let rounds = [];
      try {
        rounds = JSON.parse(r.rounds_json || "[]");
      } catch (e) {}

      return {
        id: r.trace_id || r.session_id,
        sessionId: r.session_id,
        title: r.title,
        cost: r.cost,
        duration: r.duration,
        nodesCount: r.nodes_count,
        cached: !!r.cached,
        pinned: !!r.pinned,
        timestamp: new Date(r.updated_at).getTime() || Date.now(),
        rounds
      };
    });

    return new Response(JSON.stringify({ sessions }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" }
    });
  } catch (err: any) {
    console.error("Failed to fetch history:", err);
    const isDev = env.ENVIRONMENT === "development";
    const errorMessage = isDev
      ? err?.message || "Failed to fetch history"
      : "Failed to fetch history";
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
}

export async function handleSaveHistory(request: Request, env: Env): Promise<Response> {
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
    const parsedBody = await readJsonWithSizeLimit<any>(request, 1024 * 1024);
    if (!parsedBody.ok) {
      return new Response(
        JSON.stringify({
          error:
            parsedBody.status === 413 ? "History payload too large (max 1MB)" : "Invalid JSON body"
        }),
        {
          status: parsedBody.status,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    const rawBody = parsedBody.data;
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return new Response(JSON.stringify({ error: "Invalid JSON object" }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }
    const body = rawBody;
    const sessionId = body.sessionId || body.session_id;
    if (
      !sessionId ||
      typeof sessionId !== "string" ||
      !sessionId.trim() ||
      sessionId.trim().length > 64
    ) {
      return new Response(
        JSON.stringify({ error: "Invalid sessionId (must be non-empty string <= 64 chars)" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    const cleanSessionId = sessionId.trim();

    const rawTraceId = body.id ?? body.trace_id;
    if (
      rawTraceId !== undefined &&
      rawTraceId !== null &&
      typeof rawTraceId !== "string" &&
      typeof rawTraceId !== "number"
    ) {
      return new Response(JSON.stringify({ error: "Invalid traceId" }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }
    const traceIdStr =
      typeof rawTraceId === "string" || typeof rawTraceId === "number"
        ? String(rawTraceId).trim()
        : "";
    const traceId = (traceIdStr || `trace-${Date.now()}`).slice(0, 128);
    const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
    const title = (rawTitle || "多模态任务编排").slice(0, 100);
    const cost = String(body.cost ?? "0").slice(0, 32);
    const duration = String(body.duration ?? "0s").slice(0, 32);
    const rawNodesCount = Number(body.nodesCount ?? body.nodes_count ?? 1);
    const nodesCount = Number.isFinite(rawNodesCount)
      ? Math.min(1000, Math.max(0, Math.floor(rawNodesCount)))
      : 1;
    const cached = body.cached ? 1 : 0;
    const pinned = body.pinned ? 1 : 0;

    const fullRounds = Array.isArray(body.rounds) ? body.rounds : [];
    const rawRounds = fullRounds.slice(-100);
    for (const rnd of rawRounds) {
      if (rnd && typeof rnd === "object" && !Array.isArray(rnd)) {
        for (const idKey of ["runId", "baseRunId"] as const) {
          const val = (rnd as any)[idKey];
          if (
            val !== undefined &&
            val !== null &&
            (typeof val !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(val))
          ) {
            return new Response(JSON.stringify({ error: `Invalid ${idKey} in history rounds` }), {
              status: 400,
              headers: { "Content-Type": "application/json" }
            });
          }
        }
      }
    }
    const truncatedOlderCount = Math.max(0, fullRounds.length - rawRounds.length);
    const roundsJson = JSON.stringify(rawRounds);
    if (roundsJson.length > 512 * 1024) {
      return new Response(JSON.stringify({ error: "History payload too large (max 512KB)" }), {
        status: 413,
        headers: { "Content-Type": "application/json" }
      });
    }

    const stateRow = await env.DB.prepare(
      "SELECT deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
      .bind(session.userId, cleanSessionId)
      .first<{ deleted_at: string | null }>()
      .catch(() => null);
    if (stateRow?.deleted_at) {
      return new Response(JSON.stringify({ error: "session_deleted" }), {
        status: 410,
        headers: { "Content-Type": "application/json" }
      });
    }

    // Atomic update-first + INSERT OR IGNORE + update-fallback prevents both >200 cap TOCTOU races and concurrent same-session PK 500s
    const runSessionUpdate = () =>
      env.DB.prepare(
        `UPDATE user_chat_sessions
         SET trace_id = ?, title = ?, cost = ?, duration = ?, nodes_count = ?, cached = ?, pinned = ?, rounds_json = ?, updated_at = datetime('now')
         WHERE user_id = ? AND session_id = ?`
      )
        .bind(
          traceId,
          title,
          cost,
          duration,
          nodesCount,
          cached,
          pinned,
          roundsJson,
          session.userId,
          cleanSessionId
        )
        .run();

    const updateRes = await runSessionUpdate();

    if (!updateRes.meta?.changes) {
      const insertRes = await env.DB.prepare(
        `INSERT OR IGNORE INTO user_chat_sessions (session_id, user_id, trace_id, title, cost, duration, nodes_count, cached, pinned, rounds_json, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now')
         WHERE (SELECT COUNT(*) FROM user_chat_sessions WHERE user_id = ?) < 200`
      )
        .bind(
          cleanSessionId,
          session.userId,
          traceId,
          title,
          cost,
          duration,
          nodesCount,
          cached,
          pinned,
          roundsJson,
          session.userId
        )
        .run();
      if (!insertRes.meta?.changes) {
        const concurrentUpdateRes = await runSessionUpdate();
        if (!concurrentUpdateRes.meta?.changes) {
          return new Response(
            JSON.stringify({
              error: "history_session_limit_exceeded",
              message: "保存的历史会话数量已达上限（200 个），请清理旧会话后再试。"
            }),
            {
              status: 429,
              headers: { "Content-Type": "application/json" }
            }
          );
        }
      }
    }

    return new Response(
      JSON.stringify({ success: true, sessionId, truncated_older_count: truncatedOlderCount }),
      {
        headers: { "Content-Type": "application/json" }
      }
    );
  } catch (err: any) {
    console.error("Failed to save history:", err);
    const isDev = env.ENVIRONMENT === "development";
    const errorMessage = isDev
      ? err?.message || "Failed to save history"
      : "Failed to save history";
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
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
