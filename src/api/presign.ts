import { Env } from "../types";
import { getSession } from "../auth/middleware";
import { verifyJWT } from "../auth/jwt";
import { getSinglePresignedPutUrl } from "../lib/r2s3";
import {
  normalizeUploadModality,
  parseUtcTimestampMs,
  registerPresignedAssetTicket
} from "./session";
import {
  parseMultipartWithLimit,
  readJsonWithSizeLimit,
  safeDecodeURIComponent,
  sanitizeUploadFilename
} from "../lib/utils";

const MAX_CHAT_FILE_SIZE = 25 * 1024 * 1024; // 25MB hard limit
const DAILY_UPLOAD_QUOTA = 50;

const BLOCKED_ACTIVE_UPLOAD_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "text/xml",
  "application/xml"
]);

const SAFE_INLINE_ASSET_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "application/pdf",
  "text/plain"
]);

function normalizeUploadMimeType(rawMime: string | undefined): string {
  const base = String(rawMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!base || BLOCKED_ACTIVE_UPLOAD_MIMES.has(base)) {
    return "application/octet-stream";
  }
  return base;
}

async function reserveDailyUploadQuota(env: Env, counterKey: string): Promise<boolean> {
  const res = await env.DB.prepare(
    "INSERT INTO system_counters (key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1 WHERE system_counters.value < ?"
  )
    .bind(counterKey, DAILY_UPLOAD_QUOTA)
    .run();
  return !!res.meta?.changes;
}

async function checkDailyUploadQuota(
  env: Env,
  userId: string,
  ctx?: ExecutionContext
): Promise<{ allowed: boolean; counterKey: string }> {
  const todayStr = new Date().toISOString().slice(0, 10);
  const counterKey = `presign_daily_${todayStr}_${userId}`;

  // Opportunistically prune expired daily upload counters (> 2 days old)
  const prunePromise = env.DB.prepare(
    "DELETE FROM system_counters WHERE key LIKE 'presign_daily_%' AND key < 'presign_daily_' || date('now', '-2 days')"
  )
    .run()
    .catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(prunePromise);
  }

  const counter = await env.DB.prepare("SELECT value FROM system_counters WHERE key = ?")
    .bind(counterKey)
    .first<{ value: number }>();

  return {
    allowed: !counter || counter.value < DAILY_UPLOAD_QUOTA,
    counterKey
  };
}

async function sha256HexLocal(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hasValidBrowserOutputMagicBytes(head: Uint8Array, modality: "image" | "audio"): boolean {
  if (modality === "image") {
    return (
      head.byteLength >= 8 &&
      head[0] === 0x89 &&
      head[1] === 0x50 &&
      head[2] === 0x4e &&
      head[3] === 0x47 &&
      head[4] === 0x0d &&
      head[5] === 0x0a &&
      head[6] === 0x1a &&
      head[7] === 0x0a
    );
  }
  return (
    head.byteLength >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x41 &&
    head[10] === 0x56 &&
    head[11] === 0x45
  );
}

function nodeCanRunInBrowserWithOutput(node: any, modality: "image" | "audio"): boolean {
  if (!node || !Array.isArray(node?.role?.out_modalities)) return false;
  if (!node.role.out_modalities.includes(modality)) return false;
  if (node?.selected_model?.inference_target === "browser") return true;
  if (
    Array.isArray(node?.standby_models) &&
    node.standby_models.some((m: any) => m?.inference_target === "browser")
  ) {
    return true;
  }
  return false;
}

async function authorizeZeroCreditBrowserOutputUpload(
  env: Env,
  params: {
    userId: string;
    modality: string;
    contentType: string;
    file: File;
    continuationToken?: string | null;
    runId?: string | null;
    clientCommitToken?: string | null;
  }
): Promise<boolean> {
  if (params.modality !== "image" && params.modality !== "audio") return false;
  const expectedMimeOk =
    params.modality === "image"
      ? params.contentType === "image/png"
      : params.contentType === "audio/wav" ||
        params.contentType === "audio/x-wav" ||
        params.contentType === "audio/wave";
  if (!expectedMimeOk) return false;

  const headBuf = await params.file.slice(0, 12).arrayBuffer();
  if (!hasValidBrowserOutputMagicBytes(new Uint8Array(headBuf), params.modality)) {
    return false;
  }

  // Case 1: Intermediate browser node authenticated by signed continuation_token
  if (params.continuationToken && typeof params.continuationToken === "string") {
    const claims = await verifyJWT(params.continuationToken, env.JWT_SECRET);
    if (!claims || claims.sub !== params.userId || !claims.jti || claims.nxt === undefined) {
      return false;
    }
    const hs = await env.DB.prepare(
      "SELECT session_id, status, expires_at FROM dag_handshakes WHERE handshake_id = ? AND user_id = ?"
    )
      .bind(claims.jti, params.userId)
      .first<{ session_id: string; status: string; expires_at: string }>();
    const hsExpMs = parseUtcTimestampMs(hs?.expires_at);
    if (!hs || hs.status !== "ISSUED" || (hsExpMs !== null && hsExpMs <= Date.now())) {
      return false;
    }
    const targetRunId = typeof claims.rid === "string" ? claims.rid : params.runId || "";
    if (!targetRunId) return false;
    const plan = await env.DB.prepare(
      "SELECT dag_json, commit_state FROM dag_run_plans WHERE user_id = ? AND run_id = ? AND session_id = ?"
    )
      .bind(params.userId, targetRunId, hs.session_id)
      .first<{ dag_json: string; commit_state: string }>();
    if (!plan || plan.commit_state !== "PENDING") return false;
    try {
      const dag = JSON.parse(plan.dag_json);
      const stepIdx = Number(claims.nxt) - 1;
      return nodeCanRunInBrowserWithOutput(dag?.nodes?.[stepIdx], params.modality);
    } catch {
      return false;
    }
  }

  // Case 2: Browser tail node authenticated by run_id + client_commit_token
  if (
    params.runId &&
    typeof params.runId === "string" &&
    params.clientCommitToken &&
    typeof params.clientCommitToken === "string"
  ) {
    const nonceHash = await sha256HexLocal(params.clientCommitToken);
    const plan = await env.DB.prepare(
      "SELECT dag_json, commit_state, exec_owner, client_commit_nonce_hash FROM dag_run_plans WHERE user_id = ? AND run_id = ?"
    )
      .bind(params.userId, params.runId)
      .first<{
        dag_json: string;
        commit_state: string;
        exec_owner: string;
        client_commit_nonce_hash: string | null;
      }>();
    if (
      !plan ||
      plan.commit_state !== "PENDING" ||
      plan.exec_owner !== "BROWSER_TAIL" ||
      plan.client_commit_nonce_hash !== nonceHash
    ) {
      return false;
    }
    try {
      const dag = JSON.parse(plan.dag_json);
      const nodes = Array.isArray(dag?.nodes) ? dag.nodes : [];
      return nodeCanRunInBrowserWithOutput(nodes[nodes.length - 1], params.modality);
    } catch {
      return false;
    }
  }

  return false;
}

export async function handleChatPresign(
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

  // 1. Quota check: Query DB for user credits
  const userRow = await env.DB.prepare("SELECT credits FROM users WHERE user_id = ?")
    .bind(session.userId)
    .first<{ credits: number }>();

  const credits = userRow?.credits ?? 0;
  if (credits <= 0) {
    return new Response(
      JSON.stringify({
        error: "insufficient_quota",
        message: "当前可用积分余额为 0 ⚡，无法上传附件或提交任务，请先充值额度。"
      }),
      {
        status: 403,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // 1b. Per-user daily upload quota check to prevent unmetered tmp/ R2 exhaustion (NM-AUD-02)
  const quota = await checkDailyUploadQuota(env, session.userId, ctx);
  if (!quota.allowed) {
    return new Response(
      JSON.stringify({
        error: "presign_daily_limit",
        message: "今日临时文件上传次数已达上限（50 次/日），请明日再试。"
      }),
      {
        status: 429,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const presignCounterKey = quota.counterKey;

  // 2. Parse request with strict size bound (16KB)
  const parsedPresign = await readJsonWithSizeLimit<{
    file_name?: string;
    file_size?: number;
    mime_type?: string;
    modality?: unknown;
  }>(request, 16 * 1024);
  if (!parsedPresign.ok) {
    return new Response(
      JSON.stringify({
        error: parsedPresign.status === 413 ? "payload_too_large" : "Invalid JSON body"
      }),
      {
        status: parsedPresign.status,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const body = parsedPresign.data;
  if (!body || typeof body !== "object") {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  const fileName = sanitizeUploadFilename(body.file_name || (body as any).fileName, "upload.bin");
  if (!fileName) {
    return new Response(
      JSON.stringify({
        error: "invalid_file_name",
        message: "文件名包含非法路径片段，请重新命名后重试。"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const rawFileSize = Number(
    body.file_size !== undefined ? body.file_size : (body as any).fileSize
  );
  if (!Number.isFinite(rawFileSize) || rawFileSize < 1 || rawFileSize > MAX_CHAT_FILE_SIZE) {
    return new Response(
      JSON.stringify({
        error: "invalid_file_size",
        message: "文件大小无效或超出 25MB 大小限制，请精简后重试。"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const fileSize = Math.floor(rawFileSize);
  if (fileSize < 1) {
    return new Response(
      JSON.stringify({
        error: "invalid_file_size",
        message: "文件大小无效，必须大于等于 1 字节。"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const modality = normalizeUploadModality(body.modality);
  if (!modality) return Response.json({ error: "invalid_modality" }, { status: 400 });
  const mimeType = normalizeUploadMimeType(body.mime_type || (body as any).fileType);

  // 3. Generate presigned URL targeting tmp/ directory
  const assetId = crypto.randomUUID();
  const r2Key = `tmp/${session.userId}/${assetId}/${fileName}`;

  try {
    if (!(await reserveDailyUploadQuota(env, presignCounterKey))) {
      return new Response(
        JSON.stringify({
          error: "presign_daily_limit",
          message: "今日临时文件上传次数已达上限（50 次/日），请明日再试。"
        }),
        {
          status: 429,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    const uploadUrl = await getSinglePresignedPutUrl(env, r2Key, mimeType, fileSize, 300);
    await registerPresignedAssetTicket(env, {
      assetId,
      userId: session.userId,
      filename: fileName,
      modality,
      mimeType,
      fileSize,
      r2Key,
      origin: "upload"
    });
    return new Response(
      JSON.stringify({
        assetId,
        r2Key,
        uploadUrl,
        modality
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({
        error: "presign_failed",
        message:
          env.ENVIRONMENT === "production"
            ? "Failed to generate presigned upload URL"
            : err.message || "Failed to generate presigned upload URL"
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}

export async function handleChatUpload(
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

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  // 1. Query user credits & daily upload quota (zero-credit users may still upload authorized browser outputs)
  const userRow = await env.DB.prepare("SELECT credits FROM users WHERE user_id = ?")
    .bind(session.userId)
    .first<{ credits: number }>();

  const credits = userRow?.credits ?? 0;

  // 1b. Unified per-user daily upload quota check
  const uploadQuota = await checkDailyUploadQuota(env, session.userId, ctx);
  if (!uploadQuota.allowed) {
    return new Response(
      JSON.stringify({
        error: "presign_daily_limit",
        message: "今日临时文件上传次数已达上限（50 次/日），请明日再试。"
      }),
      {
        status: 429,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // 2. Enforce streaming byte limit BEFORE buffering multipart FormData into 128MB Worker memory
  const parsedMultipart = await parseMultipartWithLimit(request, MAX_CHAT_FILE_SIZE + 65536);
  if (!parsedMultipart.ok) {
    if (parsedMultipart.status === 413) {
      return new Response(
        JSON.stringify({
          error: "file_too_large",
          message: "请求体积超出 25MB 上传限制，已拒绝解析。"
        }),
        {
          status: 413,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    return new Response(JSON.stringify({ error: "Invalid multipart form data" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  const formData = parsedMultipart.formData;

  const rawFile = formData.get("file");
  const modality = normalizeUploadModality(formData.get("modality"));
  if (!modality) return Response.json({ error: "invalid_modality" }, { status: 400 });

  if (
    !rawFile ||
    typeof rawFile === "string" ||
    typeof (rawFile as File).stream !== "function" ||
    !Number.isFinite((rawFile as File).size) ||
    (rawFile as File).size < 1
  ) {
    return new Response(JSON.stringify({ error: "Missing or empty file payload" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }
  const file = rawFile as File;

  if (file.size > MAX_CHAT_FILE_SIZE) {
    return new Response(
      JSON.stringify({
        error: "file_too_large",
        message: "单文件超出 25MB 大小限制，请精简后重试。"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  const contentType = normalizeUploadMimeType(file.type);
  if (credits <= 0) {
    const rawContToken = formData.get("continuation_token");
    const rawRunId = formData.get("run_id");
    const rawCommitToken = formData.get("client_commit_token");
    const authorizedBrowserOutput = await authorizeZeroCreditBrowserOutputUpload(env, {
      userId: session.userId,
      modality,
      contentType,
      file,
      continuationToken: typeof rawContToken === "string" ? rawContToken : null,
      runId: typeof rawRunId === "string" ? rawRunId : null,
      clientCommitToken: typeof rawCommitToken === "string" ? rawCommitToken : null
    });
    if (!authorizedBrowserOutput) {
      return new Response(
        JSON.stringify({
          error: "insufficient_quota",
          message: "当前可用积分余额为 0 ⚡，无法上传附件，请先充值额度。"
        }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  }

  const fileName = sanitizeUploadFilename(file.name, "upload.bin");
  if (!fileName) {
    return new Response(
      JSON.stringify({
        error: "invalid_file_name",
        message: "文件名包含非法路径片段，请重新命名后重试。"
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const assetId = crypto.randomUUID();
  const r2Key = `tmp/${session.userId}/${assetId}/${fileName}`;

  try {
    if (!(await reserveDailyUploadQuota(env, uploadQuota.counterKey))) {
      return new Response(
        JSON.stringify({
          error: "presign_daily_limit",
          message: "今日临时文件上传次数已达上限（50 次/日），请明日再试。"
        }),
        {
          status: 429,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
    await env.R2.put(r2Key, file.stream(), {
      httpMetadata: {
        contentType: contentType
      },
      customMetadata: {
        userId: session.userId,
        originalName: fileName,
        assetId: assetId
      }
    });

    await registerPresignedAssetTicket(env, {
      assetId,
      userId: session.userId,
      filename: fileName,
      modality,
      mimeType: contentType,
      fileSize: file.size,
      r2Key,
      origin: "upload"
    });

    return new Response(
      JSON.stringify({
        assetId,
        r2Key,
        file_name: fileName,
        file_size: file.size,
        mime_type: contentType,
        modality
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  } catch (putErr: any) {
    console.error("Direct R2 upload error:", putErr);
    return new Response(
      JSON.stringify({
        error: "upload_failed",
        message:
          env.ENVIRONMENT === "production"
            ? "Failed to store file to R2"
            : putErr.message || "Failed to store file to R2"
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}

export async function handleGetAsset(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }
  const url = new URL(request.url);
  let key = url.searchParams.get("key");
  if (!key) {
    if (url.pathname.startsWith("/api/assets/")) {
      key = safeDecodeURIComponent(url.pathname.slice("/api/assets/".length));
      if (key === null) {
        return new Response("Invalid asset key encoding", { status: 400 });
      }
    } else if (url.pathname.startsWith("/api/asset/")) {
      key = safeDecodeURIComponent(url.pathname.slice("/api/asset/".length));
      if (key === null) {
        return new Response("Invalid asset key encoding", { status: 400 });
      }
    }
  }

  if (!key) {
    return new Response("Missing asset key", { status: 400 });
  }

  // Defend against path traversal, backslashes, and directory confusion in CDN and cache layers
  if (key.includes("..") || key.includes("\\") || key.includes("//")) {
    return new Response("Invalid asset key: path traversal sequences prohibited", { status: 400 });
  }

  // 1. Public Light Node Models: accessible without user session for WebGPU/browser runtimes
  if (key.startsWith("models/light/")) {
    const object = await env.R2.get(key);
    if (!object) {
      return new Response("Not Found", { status: 404 });
    }
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", "public, max-age=31536000, immutable");
    headers.set("access-control-allow-origin", "*");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    headers.set("Content-Disposition", "attachment");
    return new Response(object.body, { headers });
  }

  // 2. Private Temporary User Assets: strictly require user session and isolation
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  // Security check: Only allow user to access their own assets
  if (!key.startsWith(`tmp/${session.userId}/`)) {
    return new Response("Forbidden", { status: 403 });
  }

  const object = await env.R2.get(key);
  if (!object) {
    return new Response("Not Found", { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  const contentTypeBase = (headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!SAFE_INLINE_ASSET_MIMES.has(contentTypeBase)) {
    headers.set("Content-Disposition", "attachment");
  }
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "private, max-age=86400");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  return new Response(object.body, { headers });
}
