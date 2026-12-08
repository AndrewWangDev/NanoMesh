import type { Env } from "../types";
import { safeJsonBody, safeParseInt, sanitizeUploadFilename } from "../lib/utils";
import { signJWT, verifyJWT } from "../auth/jwt";
import { AwsClient } from "aws4fetch";
import { getCloudflareAccountId, getSinglePresignedPutUrl } from "../lib/r2s3";
import { hashGiftCode, normalizeGiftCode, getPersistentSalt } from "./billing";
import { resolveRoleCompetence } from "../orchestration/competence";
import { isSafeExternalUrl } from "../orchestration/dispatcher";
import { getBillingQueueStatus, retryPendingBillingSettlements } from "./session";
import type { DAGRole, ModelMetadata } from "../orchestration/types";

function safeJsonParse<T>(val: any, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val !== "string") return (val as T) ?? fallback;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

// Crockford Base32 alphabet (32 characters, no I, L, O, U)
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function generateCrockfordCode(): { raw: string; formatted: string } {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let chars = "";
  for (let i = 0; i < 16; i++) {
    chars += CROCKFORD_ALPHABET[bytes[i] & 31];
  }
  const formatted = `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
  return { raw: chars, formatted };
}

async function timingSafeEqual(a: Uint8Array, b: Uint8Array): Promise<boolean> {
  // Normalize arbitrary-length secrets via SHA-256 digests so comparison is fixed 32 bytes
  // with zero password-length timing side channel (NM-AUD-06).
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", a as BufferSource),
    crypto.subtle.digest("SHA-256", b as BufferSource)
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0 && a.length === b.length;
}

export async function getAdminSigningSecret(env: Env): Promise<string> {
  const enc = new TextEncoder();
  const salt = `nanomesh_admin_sign_v1:${env.ADMIN_PASSWORD || ""}:${env.JWT_SECRET}`;
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(salt));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function getAdminSession(request: Request, env: Env) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)admin_session=([^;]+)/);
  if (!match) return null;
  const token = match[1];
  try {
    const adminSecret = await getAdminSigningSecret(env);
    const payload = await verifyJWT(token, adminSecret);
    if (!payload || payload.role !== "admin") return null;
    if (payload.typ !== "admin_session") return null;
    if (typeof payload.jti !== "string" || !payload.jti) return null;

    const revoked = await env.DB.prepare("SELECT value FROM system_counters WHERE key = ?")
      .bind(`admin_revoked_${payload.jti}`)
      .first<{ value: number }>();
    if (revoked) return null;

    return payload;
  } catch (e) {}
  return null;
}

export async function handleAdminLogin(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  // Opportunistic cleanup of stale admin login attempts (> 1 day old) and expired admin revocation markers
  const nowEpoch = Math.floor(Date.now() / 1000);
  const cleanupPromise = Promise.all([
    env.DB.prepare("DELETE FROM admin_login_attempts WHERE created_at < datetime('now', '-1 day')")
      .run()
      .catch(() => {}),
    env.DB.prepare("DELETE FROM system_counters WHERE key LIKE 'admin_revoked_%' AND value < ?")
      .bind(nowEpoch)
      .run()
      .catch(() => {})
  ]);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(cleanupPromise);
  }

  const adminPass = env.ADMIN_PASSWORD;
  // Security hardening: reject login if ADMIN_PASSWORD secret is not configured
  if (!adminPass) {
    return new Response(JSON.stringify({ error: "Admin access not configured on server" }), {
      status: 503,
      headers: { "Content-Type": "application/json" }
    });
  }

  const ip =
    request.headers.get("CF-Connecting-IP") ||
    (env.ENVIRONMENT !== "production"
      ? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      : undefined) ||
    "unknown";

  if (env.ENVIRONMENT === "production" && ip === "unknown") {
    return new Response(JSON.stringify({ error: "Client IP verification required" }), {
      status: 403,
      headers: { "Content-Type": "application/json" }
    });
  }

  // Historical per-IP failure lockout check first (5 failed attempts / 15m)
  const failRecord = await env.DB.prepare(
    "SELECT COUNT(*) as count FROM admin_login_attempts WHERE ip = ? AND created_at > datetime('now', '-15 minutes')"
  )
    .bind(ip)
    .first<{ count: number }>();

  if (failRecord && failRecord.count >= 5) {
    return new Response(
      JSON.stringify({ error: "Too many failed login attempts. Please wait 15 minutes." }),
      {
        status: 429,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  // Atomic per-IP burst slot (prevents concurrent TOCTOU bursts without a low global unauthenticated lockout)
  const window15m = Math.floor(Date.now() / (15 * 60 * 1000));
  const adminIpTryKey = `admin_ip_try_${window15m}_${ip}`;
  const ipTryRow = await env.DB.prepare("SELECT value FROM system_counters WHERE key = ?")
    .bind(adminIpTryKey)
    .first<{ value: number }>();
  if (ipTryRow && ipTryRow.value >= 10) {
    return new Response(
      JSON.stringify({ error: "Too many failed login attempts. Please wait 15 minutes." }),
      {
        status: 429,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
  const ipSlot = await env.DB.prepare(
    "INSERT INTO system_counters (key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1 WHERE system_counters.value < 10"
  )
    .bind(adminIpTryKey)
    .run();
  if (!ipSlot.meta?.changes) {
    return new Response(
      JSON.stringify({ error: "Too many failed login attempts. Please wait 15 minutes." }),
      {
        status: 429,
        headers: { "Content-Type": "application/json" }
      }
    );
  }

  const body = (await safeJsonBody(request)) as { password?: string };
  const enc = new TextEncoder();
  const inputBuffer = enc.encode(typeof body.password === "string" ? body.password : "");
  const passBuffer = enc.encode(adminPass);
  const isMatch = await timingSafeEqual(inputBuffer, passBuffer);

  if (!isMatch) {
    await env.DB.prepare("INSERT INTO admin_login_attempts (ip) VALUES (?)").bind(ip).run();
    return new Response(JSON.stringify({ error: "Invalid admin password" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  // Clear failed attempts and release current-window IP try slot on successful authentication
  await Promise.all([
    env.DB.prepare("DELETE FROM admin_login_attempts WHERE ip = ?").bind(ip).run(),
    env.DB.prepare("DELETE FROM system_counters WHERE key = ?").bind(adminIpTryKey).run()
  ]);

  const adminSecret = await getAdminSigningSecret(env);
  const token = await signJWT(
    { role: "admin", typ: "admin_session", jti: crypto.randomUUID() },
    adminSecret,
    2 * 3600
  );
  const headers = new Headers();
  headers.set(
    "Set-Cookie",
    `admin_session=${token}; HttpOnly; Path=/; Max-Age=${2 * 3600}; SameSite=Strict; Secure`
  );
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ success: true }), { headers });
}

export async function handleAdminLogout(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const adminSession = await getAdminSession(request, env);
  if (adminSession && adminSession.jti) {
    const expEpoch =
      typeof adminSession.exp === "number"
        ? adminSession.exp
        : Math.floor(Date.now() / 1000) + 2 * 3600;
    try {
      await env.DB.prepare("INSERT OR IGNORE INTO system_counters (key, value) VALUES (?, ?)")
        .bind(`admin_revoked_${adminSession.jti}`, expEpoch)
        .run();
    } catch (err) {
      console.warn("[Admin] Failed to revoke admin session jti:", err);
      return Response.json({ error: "Failed to revoke admin session" }, { status: 503 });
    }
  }
  const headers = new Headers();
  headers.set("Set-Cookie", "admin_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax; Secure");
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ success: true }), { headers });
}

// =========================================================================
// Compute Topology & Node Registry (Light / Medium / Heavy)
// =========================================================================

const RETIRED_MODEL_ENDPOINTS = new Set<string>([
  "@cf/meta/llama-3.1-8b-instruct-fp8",
  "@cf/qwen/qwq-32b",
  "@cf/meta/llama-3.2-3b-instruct",
  "@cf/llava-hf/llava-1.5-7b-hf"
]);

const VALID_MODALITIES = new Set<string>(["text", "image", "audio"]);
const EXAMPLE_PLACEHOLDER_ENDPOINTS = new Set<string>([
  "https://vps.example.com/v1/chat/completions",
  "https://vps.example.com/v1"
]);

function isRetiredEndpoint(endpoint: string): boolean {
  return RETIRED_MODEL_ENDPOINTS.has(String(endpoint || "").trim());
}

function parseModalityInput(raw: any): string[] | undefined {
  if (raw === undefined) return undefined;
  let items: string[] = [];
  if (Array.isArray(raw)) {
    items = raw.map((s) =>
      String(s || "")
        .trim()
        .toLowerCase()
    );
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      const parsed = safeJsonParse<any[]>(trimmed, []);
      items = Array.isArray(parsed)
        ? parsed.map((s) =>
            String(s || "")
              .trim()
              .toLowerCase()
          )
        : [];
    } else {
      items = trimmed.split(",").map((s) => s.trim().toLowerCase());
    }
  }
  const unique: string[] = [];
  for (const item of items) {
    if (VALID_MODALITIES.has(item) && !unique.includes(item)) {
      unique.push(item);
    }
  }
  return unique;
}

function resolveModalitiesForCreate(
  body: any
):
  | { ok: true; modalities: string[]; inModalities: string[]; outModalities: string[] }
  | { ok: false; error: string } {
  const parsedUnion = parseModalityInput(body.modalities);
  const parsedIn = parseModalityInput(body.in_modalities);
  const parsedOut = parseModalityInput(body.out_modalities);
  const fallback = parsedUnion ?? ["text"];

  if (parsedUnion !== undefined && parsedUnion.length === 0) {
    return { ok: false, error: "节点支持模态不能为空，至少需包含 text、image 或 audio" };
  }
  if (parsedIn !== undefined && parsedIn.length === 0) {
    return { ok: false, error: "输入模态 (in_modalities) 不能为空" };
  }
  if (parsedOut !== undefined && parsedOut.length === 0) {
    return { ok: false, error: "输出模态 (out_modalities) 不能为空" };
  }

  const inModalities = parsedIn ?? fallback;
  const outModalities = parsedOut ?? fallback;
  const modalities = Array.from(new Set([...inModalities, ...outModalities]));
  return { ok: true, modalities, inModalities, outModalities };
}

function resolveModalitiesForUpdate(
  body: any,
  existing: any
):
  | { ok: true; modalities: string[]; inModalities: string[]; outModalities: string[] }
  | { ok: false; error: string } {
  const existingUnion = parseModalityInput(existing.modalities) || ["text"];
  const existingIn = parseModalityInput(existing.in_modalities) || existingUnion;
  const existingOut = parseModalityInput(existing.out_modalities) || existingUnion;

  const parsedUnion = parseModalityInput(body.modalities);
  const parsedIn = parseModalityInput(body.in_modalities);
  const parsedOut = parseModalityInput(body.out_modalities);

  if (parsedUnion !== undefined && parsedUnion.length === 0) {
    return { ok: false, error: "节点支持模态不能为空，至少需包含 text、image 或 audio" };
  }
  if (parsedIn !== undefined && parsedIn.length === 0) {
    return { ok: false, error: "输入模态 (in_modalities) 不能为空" };
  }
  if (parsedOut !== undefined && parsedOut.length === 0) {
    return { ok: false, error: "输出模态 (out_modalities) 不能为空" };
  }

  const inModalities =
    parsedIn !== undefined
      ? parsedIn
      : parsedUnion !== undefined && body.out_modalities === undefined
        ? parsedUnion
        : existingIn;
  const outModalities =
    parsedOut !== undefined
      ? parsedOut
      : parsedUnion !== undefined && body.in_modalities === undefined
        ? parsedUnion
        : existingOut;
  const modalities = Array.from(new Set([...inModalities, ...outModalities]));

  return { ok: true, modalities, inModalities, outModalities };
}

const JANUS_BROWSER_ENDPOINT = "onnx-community/Janus-Pro-1B-ONNX";

function parseBrowserRevision(value: unknown, target: string, endpoint: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (
    target !== "browser" ||
    endpoint === JANUS_BROWSER_ENDPOINT ||
    typeof value !== "string" ||
    !/^[a-f0-9]{40}$/i.test(value)
  ) {
    throw new Error("仅通用浏览器节点可配置模型版本，必须是完整的 40 位提交 SHA");
  }
  return value.toLowerCase();
}

function validateNodeEndpoint(
  endpoint: string,
  inferenceTarget: string,
  apiFormat: string,
  authMode: string,
  env: Env,
  requireLiveEndpoint: boolean,
  enforceRetiredCheck: boolean = requireLiveEndpoint
): string | null {
  if (inferenceTarget === "browser") {
    if (!/^[\w][\w.-]*\/[\w][\w.-]*$/.test(endpoint) || /\.onnx$/i.test(endpoint)) {
      return "浏览器算力节点需要 Hugging Face 模型仓库 ID，例如 onnx-community/SmolLM2-135M-Instruct-ONNX-GQA";
    }
    if (authMode !== "none" || apiFormat !== "workers_ai") {
      return "浏览器算力节点使用本地加载器，不能配置外部 API 协议或鉴权";
    }
    return null;
  }
  if (endpoint.startsWith("http://") || endpoint.startsWith("https://")) {
    if (EXAMPLE_PLACEHOLDER_ENDPOINTS.has(endpoint.toLowerCase())) {
      return "请将示例 VPS 地址替换为真实的算力服务地址";
    }
    if (!isSafeExternalUrl(endpoint, env.ENVIRONMENT === "production")) {
      return "非法算力终端地址：生产环境强制要求 HTTPS，禁止绑定本地回环、内网私有地址（RFC1918）或受保护的网络接口";
    }
  } else if (!endpoint.startsWith("@cf/")) {
    return requireLiveEndpoint
      ? "无法启用节点：必须具备合法的 HTTP(S) 地址或 Workers AI 标识符（如 @cf/...）"
      : "未知节点协议：必须为合法 HTTP(S) 地址或 Workers AI 标识符（如 @cf/...）";
  } else if (apiFormat !== "workers_ai" || authMode !== "none") {
    return "Workers AI 端点由 Worker 绑定调用，请选择 Workers AI 协议和无外部鉴权";
  }

  if (requireLiveEndpoint) {
    if (!endpoint || endpoint === "/api/infer") {
      return "无法启用节点：端点无效或为已废弃的占位符 (/api/infer)";
    }
    if (enforceRetiredCheck && isRetiredEndpoint(endpoint)) {
      return `无法启用节点：端点 [${endpoint}] 已由供应商退役下线，请先在编辑中更换为可用端点后再启用`;
    }
  }

  return null;
}

function validateNodeActivationCredentials(params: {
  status: string;
  authMode: string;
  authSecret: string | null;
  env: Env;
}): string | null {
  if (params.status !== "active") return null;
  if (params.authMode === "bearer_static" && !params.authSecret) {
    return "无法启用节点：静态 API Key (bearer_static) 模式必须配置有效的 auth_secret，或先保存为已下线 (disabled) 状态";
  }
  if (params.authMode === "jwt_ephemeral" && !params.authSecret && !params.env.HEAVY_JWT_SECRET) {
    return "无法启用节点：短效 JWT (jwt_ephemeral) 模式需要配置节点密钥 auth_secret 或系统环境变量 HEAVY_JWT_SECRET，请补全密钥或先保存为已下线 (disabled) 状态";
  }
  return null;
}

function hydrateModelMetadata(r: any): ModelMetadata {
  const modalities = safeJsonParse<string[]>(r.modalities, ["text"]);
  const inModalities = r.in_modalities
    ? safeJsonParse<string[]>(r.in_modalities, modalities)
    : undefined;
  const outModalities = r.out_modalities
    ? safeJsonParse<string[]>(r.out_modalities, modalities)
    : undefined;
  return {
    model_id: r.model_id,
    display_name: r.display_name,
    provider: r.provider,
    endpoint: r.endpoint,
    modalities,
    in_modalities: inModalities,
    out_modalities: outModalities,
    tags: safeJsonParse<string[]>(r.tags, []),
    context_window: r.context_window || 4096,
    max_concurrency: r.max_concurrency || 10,
    active_connections: r.active_connections || 0,
    precision: r.precision || 0.8,
    user_rating: r.user_rating || 5.0,
    usage_count: r.usage_count || 0,
    cost_per_1k_tokens:
      r.cost_per_1k_tokens !== undefined && r.cost_per_1k_tokens !== null
        ? Number(r.cost_per_1k_tokens)
        : 1.0,
    cost_per_invocation:
      r.cost_per_invocation !== undefined && r.cost_per_invocation !== null
        ? Number(r.cost_per_invocation)
        : 0.0,
    status: r.status,
    is_generalist: r.is_generalist || 0,
    prior_score: r.prior_score || 0.0,
    scenario_anchors: safeJsonParse<string[]>(r.scenario_anchors, []),
    inference_target: r.inference_target || "edge",
    auth_mode: r.auth_mode || "none",
    api_format: r.api_format || "workers_ai"
  };
}

async function loadActiveModelsForAdmin(
  env: Env,
  excludeModelId?: string
): Promise<ModelMetadata[]> {
  const modelsRes = await env.DB.prepare("SELECT * FROM models WHERE status = 'active'").all<any>();
  return (modelsRes.results || [])
    .filter((r) => r.status === "active" && (!excludeModelId || r.model_id !== excludeModelId))
    .map(hydrateModelMetadata);
}

interface ImpactedTemplateSummary {
  template_id: string;
  name_zh: string;
  name_en: string;
  orphaned_roles: Array<{ role_id: string; name_zh: string }>;
}

function roleHasCompetentCandidate(role: DAGRole, models: ModelMetadata[]): boolean {
  if (models.length === 0) return false;
  try {
    const res = resolveRoleCompetence(role, models);
    return res.selectedModels.length > 0;
  } catch {
    return false;
  }
}

async function findImpactedActiveTemplates(
  env: Env,
  targetModelId: string,
  nextNodeMetadata: ModelMetadata | null = null
): Promise<ImpactedTemplateSummary[]> {
  const [beforeModels, rolesRes, templatesRes] = await Promise.all([
    loadActiveModelsForAdmin(env),
    env.DB.prepare("SELECT * FROM dag_roles").all<any>(),
    env.DB.prepare("SELECT * FROM dag_templates").all<any>()
  ]);

  const afterModels = beforeModels.filter((m) => m.model_id !== targetModelId);
  if (nextNodeMetadata && nextNodeMetadata.status === "active") {
    afterModels.push(nextNodeMetadata);
  }

  const rolesMap = new Map<string, DAGRole>();
  for (const r of rolesRes.results || []) {
    rolesMap.set(r.role_id, {
      role_id: r.role_id,
      name_zh: r.name_zh,
      name_en: r.name_en,
      in_modalities: safeJsonParse<string[]>(r.in_modalities, ["text"]),
      out_modalities: safeJsonParse<string[]>(r.out_modalities, ["text"]),
      in_degree: 0,
      out_degree: 0,
      requisition_tags: safeJsonParse<string[]>(r.requisition_tags, ["#general"]),
      compensation_prompts: safeJsonParse<Record<string, string>>(r.compensation_prompts, {})
    });
  }

  const impacted: ImpactedTemplateSummary[] = [];
  for (const tpl of templatesRes.results || []) {
    const tplStatus =
      tpl.status === "disabled" || tpl.status === "inactive" ? tpl.status : "active";
    if (tplStatus !== "active") continue;
    const roleSequence = safeJsonParse<string[]>(tpl.role_sequence, []);
    const newlyOrphanedRoles: Array<{ role_id: string; name_zh: string }> = [];

    for (const rid of roleSequence) {
      const role = rolesMap.get(rid);
      if (!role) continue;
      // Only attribute templates that had a valid candidate before this mutation and lose all candidates after it
      const hadBefore = roleHasCompetentCandidate(role, beforeModels);
      const hasAfter = roleHasCompetentCandidate(role, afterModels);
      if (hadBefore && !hasAfter) {
        newlyOrphanedRoles.push({ role_id: rid, name_zh: role.name_zh || rid });
      }
    }

    if (newlyOrphanedRoles.length > 0) {
      impacted.push({
        template_id: tpl.template_id,
        name_zh: tpl.name_zh || tpl.name || tpl.template_id,
        name_en: tpl.name_en || tpl.name || tpl.template_id,
        orphaned_roles: newlyOrphanedRoles
      });
    }
  }

  return impacted;
}

export async function handleAdminRetryBilling(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });
  try {
    if (request.method === "GET") {
      return Response.json(await getBillingQueueStatus(env), {
        headers: { "Cache-Control": "no-store" }
      });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (request.headers.get("Origin") !== new URL(request.url).origin)
      return new Response("Forbidden", { status: 403 });
    const result = await retryPendingBillingSettlements(env);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[BillingRetry] Admin recovery failed:", err);
    return Response.json({ error: "billing_retry_unavailable" }, { status: 503 });
  }
}

export async function handleAdminListNodes(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const url = new URL(request.url);
  const filter = url.searchParams.get("filter") || "all";

  let whereClause = "";
  const params: any[] = [];
  if (filter === "active") {
    whereClause = "WHERE status = 'active'";
  } else if (filter === "disabled") {
    whereClause = "WHERE status IN ('disabled', 'inactive')";
  } else if (filter === "browser") {
    whereClause = "WHERE inference_target = 'browser'";
  } else if (filter === "edge") {
    whereClause = "WHERE inference_target = 'edge'";
  } else if (filter === "heavy") {
    whereClause = "WHERE inference_target = 'heavy'";
  }

  const query = `SELECT * FROM models ${whereClause} ORDER BY created_at DESC`;
  const rows = await env.DB.prepare(query)
    .bind(...params)
    .all<any>();

  const nodes = (rows.results || []).map((r) => {
    const modalities = safeJsonParse<string[]>(r.modalities, ["text"]);
    const inModalities = r.in_modalities
      ? safeJsonParse<string[]>(r.in_modalities, modalities)
      : modalities;
    const outModalities = r.out_modalities
      ? safeJsonParse<string[]>(r.out_modalities, modalities)
      : modalities;
    return {
      model_id: r.model_id,
      display_name: r.display_name,
      provider: r.provider,
      endpoint: r.endpoint,
      modalities: Array.from(new Set([...inModalities, ...outModalities])),
      in_modalities: inModalities,
      out_modalities: outModalities,
      tags: safeJsonParse<string[]>(r.tags, []),
      context_window: r.context_window ?? 4096,
      max_concurrency: r.max_concurrency ?? 10,
      active_connections: r.active_connections ?? 0,
      precision: r.precision ?? 0.8,
      user_rating: r.user_rating ?? 5.0,
      usage_count: r.usage_count ?? 0,
      cost_per_1k_tokens: r.cost_per_1k_tokens ?? 1.0,
      cost_per_invocation: r.cost_per_invocation ?? 0.0,
      status: r.status,
      is_retired: isRetiredEndpoint(r.endpoint),
      inference_target: r.inference_target || "edge",
      browser_revision: r.browser_revision ?? null,
      auth_mode: r.auth_mode || "none",
      // Mask secret credentials before response serialization
      auth_secret: r.auth_secret ? "••••••••" : "",
      has_secret: !!r.auth_secret,
      api_format: r.api_format || "workers_ai",
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  });

  return Response.json({ success: true, nodes });
}

export async function handleAdminCreateNode(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const body = (await safeJsonBody(request)) as any;
  const modelId = (body.model_id || "").trim();
  const displayName = (body.display_name || "").trim();
  const provider = (body.provider || "").trim();
  const endpoint = (body.endpoint || "").trim();

  if (!modelId || !displayName || !provider || !endpoint) {
    return Response.json(
      { error: "Missing required fields: model_id, display_name, provider, endpoint" },
      { status: 400 }
    );
  }

  if (!/^[a-zA-Z0-9_\-\.]+$/.test(modelId)) {
    return Response.json(
      {
        error: "Invalid model_id format: only letters, numbers, dash, underscore, and dot allowed"
      },
      { status: 400 }
    );
  }

  const existingNode = await env.DB.prepare("SELECT model_id FROM models WHERE model_id = ?")
    .bind(modelId)
    .first<{ model_id: string }>();
  if (existingNode) {
    return Response.json(
      {
        error: `节点 ID「${modelId}」已存在，新增操作不允许覆盖现有节点，请更换唯一 ID 或使用「编辑」修改原节点`
      },
      { status: 409 }
    );
  }

  const inferenceTarget = ["browser", "edge", "cloud", "heavy"].includes(body.inference_target)
    ? body.inference_target
    : "edge";
  const status = body.status === "disabled" ? "disabled" : "active";
  const authMode = ["none", "bearer_static", "jwt_ephemeral"].includes(body.auth_mode)
    ? body.auth_mode
    : "none";
  const apiFormat = ["workers_ai", "openai_compat", "google_ai"].includes(body.api_format)
    ? body.api_format
    : "workers_ai";
  const authSecret =
    typeof body.auth_secret === "string" &&
    body.auth_secret !== "••••••••" &&
    body.auth_secret !== "******" &&
    body.auth_secret.trim().length > 0
      ? body.auth_secret.trim()
      : null;

  const endpointErr = validateNodeEndpoint(
    endpoint,
    inferenceTarget,
    apiFormat,
    authMode,
    env,
    status === "active"
  );
  if (endpointErr) {
    return Response.json({ error: endpointErr }, { status: 400 });
  }

  const credErr = validateNodeActivationCredentials({ status, authMode, authSecret, env });
  if (credErr) {
    return Response.json({ error: credErr }, { status: 400 });
  }

  const modResult = resolveModalitiesForCreate(body);
  if (!modResult.ok) {
    return Response.json({ error: modResult.error }, { status: 400 });
  }
  const { modalities, inModalities, outModalities } = modResult;

  const rawCostPerInvocation = Number(body.cost_per_invocation);
  const costPerInvocation = Number.isFinite(rawCostPerInvocation)
    ? Math.max(0, rawCostPerInvocation)
    : 0.0;
  const tags = Array.isArray(body.tags)
    ? body.tags
    : typeof body.tags === "string"
      ? body.tags
          .split(",")
          .map((s: string) => s.trim())
          .filter(Boolean)
      : ["#chat"];
  const contextWindow =
    Number.isFinite(Number(body.context_window)) && Number(body.context_window) > 0
      ? Number(body.context_window)
      : 4096;
  const maxConcurrency =
    Number.isFinite(Number(body.max_concurrency)) && Number(body.max_concurrency) > 0
      ? Number(body.max_concurrency)
      : 10;
  const precision = Number.isFinite(Number(body.precision)) ? Number(body.precision) : 0.8;
  const cost = Number.isFinite(Number(body.cost_per_1k_tokens))
    ? Math.max(0, Number(body.cost_per_1k_tokens))
    : 0.0;

  let browserRevision: string | null;
  try {
    browserRevision = parseBrowserRevision(body.browser_revision, inferenceTarget, endpoint);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }

  await env.DB.prepare(
    `
    INSERT INTO models (
      model_id, display_name, provider, endpoint, modalities, tags,
      in_modalities, out_modalities, cost_per_invocation,
      context_window, max_concurrency, precision, cost_per_1k_tokens,
      status, auth_mode, auth_secret, api_format, inference_target, browser_revision,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
  `
  )
    .bind(
      modelId,
      displayName,
      provider,
      endpoint,
      JSON.stringify(modalities),
      JSON.stringify(tags),
      JSON.stringify(inModalities),
      JSON.stringify(outModalities),
      costPerInvocation,
      contextWindow,
      maxConcurrency,
      precision,
      cost,
      status,
      authMode,
      authSecret,
      apiFormat,
      inferenceTarget,
      browserRevision
    )
    .run();

  return Response.json({ success: true, model_id: modelId, status });
}

export async function handleAdminUpdateNode(
  request: Request,
  env: Env,
  nodeId: string
): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  if (!nodeId) return Response.json({ error: "Missing node_id" }, { status: 400 });

  const existing = await env.DB.prepare("SELECT * FROM models WHERE model_id = ?")
    .bind(nodeId)
    .first<any>();
  if (!existing) return Response.json({ error: "Node not found" }, { status: 404 });

  const body = (await safeJsonBody(request)) as any;

  const displayName =
    typeof body.display_name === "string" ? body.display_name.trim() : existing.display_name;
  const provider = typeof body.provider === "string" ? body.provider.trim() : existing.provider;
  const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : existing.endpoint;
  const inferenceTarget =
    body.inference_target !== undefined
      ? ["browser", "edge", "cloud", "heavy"].includes(body.inference_target)
        ? body.inference_target
        : existing.inference_target
      : existing.inference_target;
  const status =
    body.status !== undefined
      ? body.status === "disabled" || body.status === "offline"
        ? "disabled"
        : "active"
      : existing.status;
  const authMode =
    body.auth_mode !== undefined
      ? ["none", "bearer_static", "jwt_ephemeral"].includes(body.auth_mode)
        ? body.auth_mode
        : existing.auth_mode
      : existing.auth_mode;
  const apiFormat =
    body.api_format !== undefined
      ? ["workers_ai", "openai_compat", "google_ai"].includes(body.api_format)
        ? body.api_format
        : existing.api_format
      : existing.api_format;

  let authSecret: string | null = existing.auth_secret ?? null;
  if (body.clear_auth_secret === true || body.auth_secret === null) {
    authSecret = null;
  } else if (
    typeof body.auth_secret === "string" &&
    body.auth_secret !== "••••••••" &&
    body.auth_secret !== "******"
  ) {
    const trimmed = body.auth_secret.trim();
    if (trimmed.length > 0) {
      authSecret = trimmed;
    }
  }

  const executionConfigChanged =
    endpoint !== existing.endpoint ||
    inferenceTarget !== existing.inference_target ||
    apiFormat !== existing.api_format ||
    authMode !== existing.auth_mode;
  if (executionConfigChanged || (status === "active" && existing.status !== "active")) {
    const enforceRetiredCheck =
      status === "active" && (existing.status !== "active" || body.endpoint !== undefined);
    const endpointErr = validateNodeEndpoint(
      endpoint,
      inferenceTarget,
      apiFormat || "workers_ai",
      authMode || "none",
      env,
      status === "active",
      enforceRetiredCheck
    );
    if (endpointErr) {
      return Response.json({ error: endpointErr }, { status: 400 });
    }
  }

  const credErr = validateNodeActivationCredentials({ status, authMode, authSecret, env });
  if (credErr) {
    return Response.json({ error: credErr }, { status: 400 });
  }

  const modResult = resolveModalitiesForUpdate(body, existing);
  if (!modResult.ok) {
    return Response.json({ error: modResult.error }, { status: 400 });
  }
  const modalities = JSON.stringify(modResult.modalities);
  const inModalities = JSON.stringify(modResult.inModalities);
  const outModalities = JSON.stringify(modResult.outModalities);

  const rawCostPerInvocation =
    body.cost_per_invocation !== undefined ? Number(body.cost_per_invocation) : NaN;
  const costPerInvocation = Number.isFinite(rawCostPerInvocation)
    ? Math.max(0, rawCostPerInvocation)
    : (existing.cost_per_invocation ?? 0.0);
  const tags =
    body.tags !== undefined
      ? Array.isArray(body.tags)
        ? JSON.stringify(body.tags)
        : typeof body.tags === "string" && !body.tags.trim().startsWith("[")
          ? JSON.stringify(
              body.tags
                .split(",")
                .map((s: string) => s.trim())
                .filter(Boolean)
            )
          : body.tags
      : existing.tags;
  const contextWindow =
    body.context_window !== undefined &&
    Number.isFinite(Number(body.context_window)) &&
    Number(body.context_window) > 0
      ? Number(body.context_window)
      : existing.context_window;
  const maxConcurrency =
    body.max_concurrency !== undefined &&
    Number.isFinite(Number(body.max_concurrency)) &&
    Number(body.max_concurrency) > 0
      ? Number(body.max_concurrency)
      : existing.max_concurrency;
  const precision =
    body.precision !== undefined && Number.isFinite(Number(body.precision))
      ? Number(body.precision)
      : existing.precision;
  const cost =
    body.cost_per_1k_tokens !== undefined && Number.isFinite(Number(body.cost_per_1k_tokens))
      ? Math.max(0, Number(body.cost_per_1k_tokens))
      : existing.cost_per_1k_tokens;

  let affectedTemplates: ImpactedTemplateSummary[] = [];
  if (existing.status === "active") {
    const nextModelMetadata =
      status === "active"
        ? hydrateModelMetadata({
            ...existing,
            display_name: displayName,
            provider,
            endpoint,
            modalities,
            tags,
            in_modalities: inModalities,
            out_modalities: outModalities,
            cost_per_invocation: costPerInvocation,
            context_window: contextWindow,
            max_concurrency: maxConcurrency,
            precision,
            cost_per_1k_tokens: cost,
            status,
            auth_mode: authMode,
            api_format: apiFormat,
            inference_target: inferenceTarget
          })
        : null;
    affectedTemplates = await findImpactedActiveTemplates(env, nodeId, nextModelMetadata);
    if (affectedTemplates.length > 0 && body.cascade_disable_templates !== true) {
      const names = affectedTemplates.map((t) => `${t.name_zh}(${t.template_id})`).join("、");
      return Response.json(
        {
          error: `变更或下线节点「${nodeId}」将导致以下已启用工作流模板失去唯一胜任节点而无法执行：${names}。请先配置替代节点，或确认同时停用受影响模板`,
          code: "DEPENDENT_TEMPLATES_AFFECTED",
          affected_templates: affectedTemplates
        },
        { status: 409 }
      );
    }
  }

  let browserRevision: string | null;
  try {
    const revision =
      body.browser_revision === undefined &&
      endpoint === existing.endpoint &&
      inferenceTarget === existing.inference_target
        ? existing.browser_revision
        : body.browser_revision;
    browserRevision = parseBrowserRevision(revision, inferenceTarget, endpoint);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }

  const updateModelStmt = env.DB.prepare(
    `
    UPDATE models SET
      display_name = ?,
      provider = ?,
      endpoint = ?,
      modalities = ?,
      tags = ?,
      in_modalities = ?,
      out_modalities = ?,
      cost_per_invocation = ?,
      context_window = ?,
      max_concurrency = ?,
      precision = ?,
      cost_per_1k_tokens = ?,
      status = ?,
      auth_mode = ?,
      auth_secret = ?,
      api_format = ?,
      inference_target = ?,
      browser_revision = ?,
      updated_at = datetime('now')
    WHERE model_id = ?
  `
  ).bind(
    displayName,
    provider,
    endpoint,
    modalities,
    tags,
    inModalities,
    outModalities,
    costPerInvocation,
    contextWindow,
    maxConcurrency,
    precision,
    cost,
    status,
    authMode,
    authSecret,
    apiFormat,
    inferenceTarget,
    browserRevision,
    nodeId
  );

  if (affectedTemplates.length > 0 && body.cascade_disable_templates === true) {
    const cascadeStmts = affectedTemplates.map((t) =>
      env.DB.prepare("UPDATE dag_templates SET status = 'disabled' WHERE template_id = ?").bind(
        t.template_id
      )
    );
    await env.DB.batch([updateModelStmt, ...cascadeStmts]);
  } else {
    await updateModelStmt.run();
  }

  return Response.json({
    success: true,
    model_id: nodeId,
    status,
    disabled_templates: affectedTemplates.map((t) => t.template_id)
  });
}

export async function handleAdminDeleteNode(
  request: Request,
  env: Env,
  nodeId: string
): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  if (!nodeId) return Response.json({ error: "Missing node_id" }, { status: 400 });

  const url = new URL(request.url);
  const permanent = url.searchParams.get("permanent") === "true";
  const cascadeDisable = url.searchParams.get("cascade_disable") === "true";

  const existing = await env.DB.prepare("SELECT model_id, status FROM models WHERE model_id = ?")
    .bind(nodeId)
    .first<{ model_id: string; status: string }>();

  let affectedTemplates: ImpactedTemplateSummary[] = [];
  if (existing && existing.status === "active") {
    affectedTemplates = await findImpactedActiveTemplates(env, nodeId);
    if (affectedTemplates.length > 0 && !cascadeDisable) {
      const names = affectedTemplates.map((t) => `${t.name_zh}(${t.template_id})`).join("、");
      return Response.json(
        {
          error: `删除/下线节点「${nodeId}」将导致以下已启用工作流模板失去唯一胜任节点而无法执行：${names}。请先配置替代节点，或确认同时停用受影响模板`,
          code: "DEPENDENT_TEMPLATES_AFFECTED",
          affected_templates: affectedTemplates
        },
        { status: 409 }
      );
    }
  }

  const nodeStmt = permanent
    ? env.DB.prepare("DELETE FROM models WHERE model_id = ?").bind(nodeId)
    : env.DB.prepare(
        "UPDATE models SET status = 'disabled', updated_at = datetime('now') WHERE model_id = ?"
      ).bind(nodeId);

  if (affectedTemplates.length > 0 && cascadeDisable) {
    const cascadeStmts = affectedTemplates.map((t) =>
      env.DB.prepare("UPDATE dag_templates SET status = 'disabled' WHERE template_id = ?").bind(
        t.template_id
      )
    );
    await env.DB.batch([nodeStmt, ...cascadeStmts]);
  } else {
    await nodeStmt.run();
  }

  return Response.json({
    success: true,
    model_id: nodeId,
    permanent,
    disabled_templates: affectedTemplates.map((t) => t.template_id)
  });
}

export async function handleAdminUploadLightNode(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const body = (await safeJsonBody(request)) as { filename?: unknown; file_size?: unknown };
  if (typeof body.filename !== "string") {
    return Response.json({ error: "Invalid filename" }, { status: 400 });
  }
  const filename = sanitizeUploadFilename(body.filename, "");
  if (!filename) {
    return Response.json({ error: "Invalid filename" }, { status: 400 });
  }
  const allowedExt = /\.(onnx|json|bin|wasm|txt|safetensors)$/i;
  if (!allowedExt.test(filename)) {
    return Response.json({ error: "Unsupported light node asset extension" }, { status: 400 });
  }
  const rawSize = Number(body.file_size);
  if (!Number.isFinite(rawSize) || rawSize < 1 || rawSize > 500 * 1024 * 1024) {
    return Response.json({ error: "Invalid file_size (1 byte - 500MB)" }, { status: 400 });
  }
  const fileSize = Math.floor(rawSize);

  const objectKey = `models/light/${Date.now()}_${filename}`;
  const uploadUrl = await getSinglePresignedPutUrl(
    env,
    objectKey,
    "application/octet-stream",
    fileSize,
    300
  );

  return Response.json({
    success: true,
    upload_url: uploadUrl,
    r2_key: objectKey,
    public_url: `/api/assets/${objectKey}`
  });
}

// =========================================================================
// Role Dictionary & Competence Health Matrix
// =========================================================================

export async function handleAdminListRoles(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const rows = await env.DB.prepare("SELECT * FROM dag_roles ORDER BY role_id ASC").all<any>();
  const roles = (rows.results || []).map((r) => ({
    role_id: r.role_id,
    name_zh: r.name_zh,
    name_en: r.name_en,
    in_modalities: safeJsonParse<string[]>(r.in_modalities, ["text"]),
    out_modalities: safeJsonParse<string[]>(r.out_modalities, ["text"]),
    requisition_tags: safeJsonParse<string[]>(r.requisition_tags, []),
    compensation_prompts: safeJsonParse<Record<string, string>>(r.compensation_prompts, {}),
    created_at: r.created_at
  }));

  return Response.json({ success: true, roles });
}

function sameModalities(before: string[], after: string[]): boolean {
  return before.length === after.length && before.every((modality) => after.includes(modality));
}

export async function handleAdminCreateOrUpdateRole(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const body = (await safeJsonBody(request)) as any;
  const roleId = (body.role_id || "").trim();
  const nameZh = (body.name_zh || "").trim();
  const nameEn = (body.name_en || roleId).trim();

  if (!roleId || !nameZh) {
    return Response.json({ error: "Missing required fields: role_id, name_zh" }, { status: 400 });
  }
  if (!/^[a-zA-Z0-9_\-\.]+$/.test(roleId) || roleId.length > 128) {
    return Response.json(
      { error: "role_id 仅允许字母、数字、下划线、中划线和点号" },
      { status: 400 }
    );
  }

  const roleRows = await env.DB.prepare("SELECT * FROM dag_roles").all<any>();
  const roles = new Map<string, DAGRole>(
    (roleRows.results || []).map((row) => [
      row.role_id,
      {
        role_id: row.role_id,
        name_zh: row.name_zh,
        name_en: row.name_en,
        in_modalities: safeJsonParse<string[]>(row.in_modalities, ["text"]),
        out_modalities: safeJsonParse<string[]>(row.out_modalities, ["text"]),
        requisition_tags: safeJsonParse<string[]>(row.requisition_tags, ["#general"]),
        compensation_prompts: safeJsonParse<Record<string, string>>(row.compensation_prompts, {}),
        in_degree: 0,
        out_degree: 0
      }
    ])
  );
  const previous = roles.get(roleId);
  const inModalities = parseModalityInput(body.in_modalities) ??
    previous?.in_modalities ?? ["text"];
  const outModalities = parseModalityInput(body.out_modalities) ??
    previous?.out_modalities ?? ["text"];
  if (!inModalities.length || !outModalities.length) {
    return Response.json(
      { error: "Role input and output modalities must be non-empty" },
      { status: 400 }
    );
  }
  const tags = Array.isArray(body.requisition_tags)
    ? body.requisition_tags
    : (previous?.requisition_tags ?? ["#general"]);
  const compensationPrompts =
    typeof body.compensation_prompts === "object" && body.compensation_prompts !== null
      ? body.compensation_prompts
      : (previous?.compensation_prompts ?? {});

  const templateUpdates: D1PreparedStatement[] = [];
  if (previous) {
    const next = {
      ...previous,
      in_modalities: inModalities,
      out_modalities: outModalities,
      requisition_tags: tags
    };
    const nextRoles = new Map(roles).set(roleId, next);
    const [models, templates] = await Promise.all([
      loadActiveModelsForAdmin(env),
      env.DB.prepare("SELECT * FROM dag_templates").all<any>()
    ]);
    const lostCandidate =
      roleHasCompetentCandidate(previous, models) && !roleHasCompetentCandidate(next, models);
    const affectedTemplates: string[] = [];

    for (const template of templates.results || []) {
      const sequence = safeJsonParse<string[]>(template.role_sequence, []);
      if (!sequence.includes(roleId)) continue;
      const changesHead =
        sequence[0] === roleId && !sameModalities(previous.in_modalities, inModalities);
      const changesTail =
        sequence.at(-1) === roleId && !sameModalities(previous.out_modalities, outModalities);
      const breaksConnection = sequence.slice(1).some((rightId, index) => {
        const leftId = sequence[index];
        if (leftId !== roleId && rightId !== roleId) return false;
        const left = roles.get(leftId);
        const right = roles.get(rightId);
        if (!left || !right) return false;
        return (
          right.in_modalities.some((m) => left.out_modalities.includes(m)) &&
          !nextRoles
            .get(rightId)!
            .in_modalities.some((m) => nextRoles.get(leftId)!.out_modalities.includes(m))
        );
      });

      if (
        template.status === "active" &&
        (changesHead || changesTail || breaksConnection || lostCandidate)
      ) {
        affectedTemplates.push(template.template_id);
      } else if (changesHead || changesTail) {
        templateUpdates.push(
          env.DB.prepare(
            "UPDATE dag_templates SET head_modalities = ?, tail_modalities = ? WHERE template_id = ?"
          ).bind(
            changesHead ? JSON.stringify(inModalities) : template.head_modalities,
            changesTail ? JSON.stringify(outModalities) : template.tail_modalities,
            template.template_id
          )
        );
      }
    }
    if (affectedTemplates.length) {
      return Response.json(
        {
          error: `此岗位修改影响已启用模板：${affectedTemplates.join("、")}。请先停用这些模板，再修改岗位并验证模板后重新启用。`,
          code: "DEPENDENT_TEMPLATES_AFFECTED",
          affected_templates: affectedTemplates
        },
        { status: 409 }
      );
    }
  }

  const updateRole = env.DB.prepare(
    `
    INSERT INTO dag_roles (role_id, name_zh, name_en, in_modalities, out_modalities, requisition_tags, compensation_prompts)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(role_id) DO UPDATE SET
      name_zh = excluded.name_zh,
      name_en = excluded.name_en,
      in_modalities = excluded.in_modalities,
      out_modalities = excluded.out_modalities,
      requisition_tags = excluded.requisition_tags,
      compensation_prompts = excluded.compensation_prompts
  `
  ).bind(
    roleId,
    nameZh,
    nameEn,
    JSON.stringify(inModalities),
    JSON.stringify(outModalities),
    JSON.stringify(tags),
    JSON.stringify(compensationPrompts)
  );
  if (templateUpdates.length) {
    await env.DB.batch([updateRole, ...templateUpdates]);
  } else {
    await updateRole.run();
  }

  return Response.json({ success: true, role_id: roleId });
}

export async function handleAdminCompetenceMatrix(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const [rolesRes, activeModels] = await Promise.all([
    env.DB.prepare("SELECT * FROM dag_roles ORDER BY role_id ASC").all<any>(),
    loadActiveModelsForAdmin(env)
  ]);

  const matrix = (rolesRes.results || []).map((r) => {
    const role: DAGRole = {
      role_id: r.role_id,
      name_zh: r.name_zh,
      name_en: r.name_en,
      in_modalities: safeJsonParse<string[]>(r.in_modalities, ["text"]),
      out_modalities: safeJsonParse<string[]>(r.out_modalities, ["text"]),
      in_degree: 0,
      out_degree: 0,
      requisition_tags: safeJsonParse<string[]>(r.requisition_tags, ["#general"]),
      compensation_prompts: safeJsonParse<Record<string, string>>(r.compensation_prompts, {})
    };

    let matching: any[] = [];
    let downgraded = false;
    try {
      const resolution = resolveRoleCompetence(role, activeModels);
      matching = resolution.selectedModels.map((m) => ({
        model_id: m.model_id,
        display_name: m.display_name,
        provider: m.provider,
        inference_target: m.inference_target,
        cost_per_1k_tokens: m.cost_per_1k_tokens
      }));
      downgraded = resolution.downgraded;
    } catch (e) {
      // 0 matching models in pool -> orphaned role
      matching = [];
      downgraded = false;
    }

    let healthStatus: "healthy" | "warning_single_point" | "critical_orphaned" = "healthy";
    if (matching.length === 0) {
      healthStatus = "critical_orphaned";
    } else if (matching.length === 1) {
      healthStatus = "warning_single_point";
    }

    return {
      role_id: role.role_id,
      name_zh: role.name_zh,
      name_en: role.name_en,
      in_modalities: role.in_modalities,
      out_modalities: role.out_modalities,
      requisition_tags: role.requisition_tags,
      matching_models: matching,
      count: matching.length,
      health_status: healthStatus,
      downgraded
    };
  });

  return Response.json({ success: true, matrix });
}

// =========================================================================
// Linear Workflow Templates & Validation Gate
// =========================================================================

export async function handleAdminListTemplates(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const rows = await env.DB.prepare(
    "SELECT * FROM dag_templates ORDER BY created_at DESC"
  ).all<any>();
  const templates = (rows.results || []).map((r) => {
    const tplStatus = r.status === "disabled" || r.status === "inactive" ? r.status : "active";
    return {
      template_id: r.template_id,
      name: r.name_zh || r.name || "",
      name_zh: r.name_zh || r.name || "",
      name_en: r.name_en || r.name || "",
      description: r.desc_zh || r.description || "",
      desc_zh: r.desc_zh || r.description || "",
      desc_en: r.desc_en || r.description || "",
      original_media: Object.fromEntries(
        safeJsonParse<DAGRole[]>(r.roles, [])
          .filter((r) => r.original_media)
          .map((r) => [r.role_id, r.original_media])
      ),
      role_sequence: safeJsonParse<string[]>(r.role_sequence, []),
      in_modalities: safeJsonParse<string[]>(r.head_modalities || r.in_modalities, []),
      out_modalities: safeJsonParse<string[]>(r.tail_modalities || r.out_modalities, []),
      status: tplStatus,
      is_active: tplStatus === "active",
      created_at: r.created_at
    };
  });

  return Response.json({ success: true, templates });
}

async function validateTemplatePipeline(
  env: Env,
  roleSequence: string[],
  requireActiveModels: boolean = true
): Promise<
  | { ok: true; rolesMap: Map<string, DAGRole>; inModalities: string[]; outModalities: string[] }
  | { ok: false; error: string }
> {
  if (!roleSequence || roleSequence.length === 0) {
    return { ok: false, error: "Pipeline role_sequence cannot be empty" };
  }
  if (new Set(roleSequence).size !== roleSequence.length) {
    return { ok: false, error: "同一模板内不能重复使用同一个岗位，请移除重复工序" };
  }

  const rolesRows = await env.DB.prepare("SELECT * FROM dag_roles").all<any>();
  const rolesMap = new Map<string, DAGRole>();
  for (const r of rolesRows.results || []) {
    rolesMap.set(r.role_id, {
      role_id: r.role_id,
      name_zh: r.name_zh,
      name_en: r.name_en,
      in_modalities: safeJsonParse<string[]>(r.in_modalities, ["text"]),
      out_modalities: safeJsonParse<string[]>(r.out_modalities, ["text"]),
      in_degree: 0,
      out_degree: 0,
      requisition_tags: safeJsonParse<string[]>(r.requisition_tags, ["#general"]),
      compensation_prompts: safeJsonParse<Record<string, string>>(r.compensation_prompts, {})
    });
  }

  for (let i = 0; i < roleSequence.length; i++) {
    const rid = roleSequence[i];
    if (!rolesMap.has(rid)) {
      return { ok: false, error: `Step ${i + 1}: Role '${rid}' does not exist in dag_roles` };
    }
  }

  // Linear Modality Continuity Check (R_i.out ∩ R_{i+1}.in ≠ ∅)
  for (let i = 0; i < roleSequence.length - 1; i++) {
    const currentRole = rolesMap.get(roleSequence[i])!;
    const nextRole = rolesMap.get(roleSequence[i + 1])!;
    const outSet = new Set(currentRole.out_modalities);
    const hasIntersection = nextRole.in_modalities.some((m) => outSet.has(m));
    if (!hasIntersection) {
      return {
        ok: false,
        error: `Modality Discontinuity: Step ${i + 1} (${currentRole.name_zh || currentRole.role_id}) outputs [${currentRole.out_modalities.join(", ")}], but Step ${i + 2} (${nextRole.name_zh || nextRole.role_id}) requires inputs [${nextRole.in_modalities.join(", ")}]. Pipeline connection rejected.`
      };
    }
  }

  // Role Subsistence Check (Active compute node availability for active templates)
  if (requireActiveModels) {
    const activeModels = await loadActiveModelsForAdmin(env);

    for (let i = 0; i < roleSequence.length; i++) {
      const role = rolesMap.get(roleSequence[i])!;
      let hasModels = false;
      try {
        const res = resolveRoleCompetence(role, activeModels);
        hasModels = res.selectedModels.length > 0;
      } catch {
        hasModels = false;
      }
      if (!hasModels) {
        return {
          ok: false,
          error: `Subsistence Check Failed: Step ${i + 1} Role '${role.name_zh || role.role_id}' currently has 0 active models in the compute pool. An un-executable pipeline cannot be saved.`
        };
      }
    }
  }

  const firstRole = rolesMap.get(roleSequence[0])!;
  const lastRole = rolesMap.get(roleSequence[roleSequence.length - 1])!;
  return {
    ok: true,
    rolesMap,
    inModalities: firstRole.in_modalities,
    outModalities: lastRole.out_modalities
  };
}

export async function handleAdminCreateOrUpdateTemplate(
  request: Request,
  env: Env
): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const body = (await safeJsonBody(request)) as any;
  const nameZh = (body.name_zh || body.name || "").trim();
  const nameEn = (body.name_en || body.name || nameZh).trim();
  const descZh = (body.desc_zh || body.description || "").trim();
  const descEn = (body.desc_en || body.description || descZh).trim();
  const roleSequence: string[] = Array.isArray(body.role_sequence)
    ? (body.role_sequence as string[])
    : [];
  let templateId = (body.template_id || "").trim();

  if (!nameZh || roleSequence.length === 0) {
    return Response.json(
      { error: "Missing required fields: name and non-empty role_sequence" },
      { status: 400 }
    );
  }
  if (templateId && (!/^[a-zA-Z0-9_\-\.]+$/.test(templateId) || templateId.length > 128)) {
    return Response.json(
      { error: "template_id 仅允许字母、数字、下划线、中划线和点号" },
      { status: 400 }
    );
  }

  const existingTpl = templateId
    ? await env.DB.prepare("SELECT * FROM dag_templates WHERE template_id = ?")
        .bind(templateId)
        .first<{
          status: string;
          role_sequence: string;
          head_modalities: string;
          tail_modalities: string;
          roles: string;
          priority: number;
        }>()
    : null;
  const previousSequence = safeJsonParse<string[]>(existingTpl?.role_sequence, []);
  const sameSequence =
    !!existingTpl &&
    previousSequence.length === roleSequence.length &&
    previousSequence.every((id, idx) => id === roleSequence[idx]);

  let status: string;
  if (typeof body.status === "string" && body.status.trim().length > 0) {
    status = body.status.trim() === "active" ? "active" : "disabled";
  } else if (body.is_active !== undefined) {
    status =
      body.is_active === false || body.is_active === 0 || body.is_active === "false"
        ? "disabled"
        : "active";
  } else if (existingTpl?.status === "disabled" || existingTpl?.status === "inactive") {
    status = existingTpl.status;
  } else {
    status = "active";
  }

  const validation = await validateTemplatePipeline(env, roleSequence, status === "active");
  if (!validation.ok) {
    return Response.json({ error: validation.error }, { status: 400 });
  }
  const { rolesMap, inModalities, outModalities } = validation;

  const previousMedia = Object.fromEntries(
    safeJsonParse<DAGRole[]>(existingTpl?.roles, [])
      .filter((r) => r.original_media && roleSequence.includes(r.role_id))
      .map((r) => [r.role_id, r.original_media])
  );
  const originalMedia = body.original_media ?? previousMedia;
  if (typeof originalMedia !== "object" || Array.isArray(originalMedia))
    return Response.json({ error: "原件配置无效" }, { status: 400 });
  for (const [id, modality] of Object.entries(originalMedia)) {
    const role = rolesMap.get(id);
    if (
      !roleSequence.includes(id) ||
      (modality !== "image" && modality !== "audio") ||
      !role?.in_modalities.includes(modality)
    ) {
      return Response.json({ error: "岗位 " + id + " 无法读取指定的原件类型" }, { status: 400 });
    }
  }
  if (!templateId) {
    templateId = `tpl-custom-${Date.now().toString(36)}`;
  }

  // 6. Build linear roles snapshot for backward compatibility
  const fullRoles = roleSequence.map((rid: string, idx: number) => {
    const roleDef = rolesMap.get(rid);
    return {
      ...(roleDef || {
        role_id: rid,
        name_zh: rid,
        name_en: rid,
        in_modalities: ["text"],
        out_modalities: ["text"],
        requisition_tags: ["#general"]
      }),
      ...(originalMedia[rid] ? { original_media: originalMedia[rid] } : {}),
      in_degree: idx === 0 ? 0 : 1,
      out_degree: idx === roleSequence.length - 1 ? 0 : 1
    };
  });

  await env.DB.prepare(
    `
    INSERT INTO dag_templates (
      template_id, name_zh, name_en, desc_zh, desc_en,
      head_modalities, tail_modalities, roles, role_sequence, priority, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(template_id) DO UPDATE SET
      name_zh = excluded.name_zh,
      name_en = excluded.name_en,
      desc_zh = excluded.desc_zh,
      desc_en = excluded.desc_en,
      head_modalities = excluded.head_modalities,
      tail_modalities = excluded.tail_modalities,
      roles = excluded.roles,
      role_sequence = excluded.role_sequence,
      priority = excluded.priority,
      status = excluded.status
  `
  )
    .bind(
      templateId,
      nameZh,
      nameEn,
      descZh,
      descEn,
      sameSequence && existingTpl ? existingTpl.head_modalities : JSON.stringify(inModalities),
      sameSequence && existingTpl ? existingTpl.tail_modalities : JSON.stringify(outModalities),
      sameSequence && existingTpl && JSON.stringify(previousMedia) === JSON.stringify(originalMedia)
        ? existingTpl.roles
        : JSON.stringify(fullRoles),
      JSON.stringify(roleSequence),
      body.priority ?? existingTpl?.priority ?? 1,
      status
    )
    .run();

  return Response.json({ success: true, template_id: templateId, status });
}

export async function handleAdminToggleTemplate(
  request: Request,
  env: Env,
  templateId: string
): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  if (!templateId) return Response.json({ error: "Missing template_id" }, { status: 400 });

  const body = (await safeJsonBody(request)) as any;
  const newStatus = body.status
    ? body.status === "active"
      ? "active"
      : "disabled"
    : body.is_active === false || body.is_active === 0
      ? "disabled"
      : "active";

  if (newStatus === "active") {
    const tpl = await env.DB.prepare(
      "SELECT role_sequence FROM dag_templates WHERE template_id = ?"
    )
      .bind(templateId)
      .first<{ role_sequence: string }>();
    if (!tpl) {
      return Response.json({ error: "Template not found" }, { status: 404 });
    }
    const roleSequence = safeJsonParse<string[]>(tpl.role_sequence, []);
    const validation = await validateTemplatePipeline(env, roleSequence);
    if (!validation.ok) {
      return Response.json({ error: validation.error }, { status: 400 });
    }
  }

  await env.DB.prepare("UPDATE dag_templates SET status = ? WHERE template_id = ?")
    .bind(newStatus, templateId)
    .run();

  return Response.json({
    success: true,
    template_id: templateId,
    status: newStatus,
    is_active: newStatus === "active"
  });
}

export async function handleAdminDeleteTemplate(
  request: Request,
  env: Env,
  templateId: string
): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  if (!templateId) return Response.json({ error: "Missing templateId" }, { status: 400 });

  await env.DB.prepare("DELETE FROM dag_templates WHERE template_id = ?").bind(templateId).run();
  return Response.json({ success: true, template_id: templateId });
}

// ----------------- Model Management -----------------

export async function handleAdminListModels(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const url = new URL(request.url);
  const statusFilter = url.searchParams.get("status") || "all";

  const allowedStatuses = ["pending", "approved", "published", "rejected"];
  let whereClause = "WHERE uum.status != 'uploading'";
  const queryParams: any[] = [];
  if (statusFilter !== "all" && allowedStatuses.includes(statusFilter)) {
    whereClause += " AND uum.status = ?";
    queryParams.push(statusFilter);
  }

  let stmt = env.DB.prepare(
    `SELECT uum.*, u.username, u.email 
     FROM user_uploaded_models uum
     LEFT JOIN users u ON uum.user_id = u.user_id 
     ${whereClause}
     ORDER BY uum.created_at DESC`
  );
  if (queryParams.length > 0) {
    stmt = stmt.bind(...queryParams);
  }
  const { results } = await stmt.all();

  // Pending counts for sidebar badge
  const pendingCount = await env.DB.prepare(
    "SELECT COUNT(*) as count FROM user_uploaded_models WHERE status = 'pending'"
  ).first<{ count: number }>();

  return Response.json({
    models: results,
    pendingCount: pendingCount?.count || 0
  });
}

export async function handleAdminDownload(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const url = new URL(request.url);
  const pathParts = url.pathname.replace(/\/+$/, "").split("/");
  const id = pathParts[pathParts.length - 2];

  const model = await env.DB.prepare(
    "SELECT r2_object_key FROM user_uploaded_models WHERE upload_id = ?"
  )
    .bind(id)
    .first<{ r2_object_key: string }>();
  if (!model) return new Response("Not found", { status: 404 });

  const key = typeof model.r2_object_key === "string" ? model.r2_object_key : "";
  const hasUnsafeControlChar = [...key].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (
    !key.startsWith("models/") ||
    key.includes("..") ||
    key.includes("\\") ||
    key.includes("//") ||
    key.includes("?") ||
    key.includes("#") ||
    hasUnsafeControlChar
  ) {
    return Response.json({ error: "Invalid model object key" }, { status: 400 });
  }

  const aws = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto"
  });
  const bucket = (env as any).R2_BUCKET_NAME || "nanomesh-assets";
  const accountId = getCloudflareAccountId(env);
  const encodedKey = key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const objectUrl = new URL(
    `https://${accountId}.r2.cloudflarestorage.com/${bucket}/${encodedKey}`
  );
  objectUrl.searchParams.set("X-Amz-Expires", "3600");
  objectUrl.searchParams.set("response-content-disposition", "attachment");
  const req = await aws.sign(objectUrl, {
    method: "GET",
    aws: { signQuery: true }
  });

  return Response.json({ url: req.url });
}

async function demoteLiveModelWithTemplateCheck(
  env: Env,
  liveModelId: string | null | undefined,
  cascadeDisable: boolean
): Promise<Response | null> {
  if (!liveModelId) return null;
  const liveNode = await env.DB.prepare("SELECT status FROM models WHERE model_id = ?")
    .bind(liveModelId)
    .first<{ status: string }>();
  let cascadeStmts: D1PreparedStatement[] = [];
  if (liveNode?.status === "active") {
    const affectedTemplates = await findImpactedActiveTemplates(env, liveModelId, null);
    if (affectedTemplates.length > 0 && !cascadeDisable) {
      const names = affectedTemplates.map((t) => `${t.name_zh}(${t.template_id})`).join("、");
      return Response.json(
        {
          error: `下线或停用模型「${liveModelId}」将导致以下已启用工作流模板失去唯一胜任节点而无法执行：${names}。请先配置替代节点，或确认同时停用受影响模板`,
          code: "DEPENDENT_TEMPLATES_AFFECTED",
          affected_templates: affectedTemplates
        },
        { status: 409 }
      );
    }
    cascadeStmts = affectedTemplates.map((t) =>
      env.DB.prepare("UPDATE dag_templates SET status = 'disabled' WHERE template_id = ?").bind(
        t.template_id
      )
    );
  }
  const disableModelStmt = env.DB.prepare(
    "UPDATE models SET status = 'disabled', updated_at = datetime('now') WHERE model_id = ?"
  ).bind(liveModelId);
  if (cascadeStmts.length > 0) {
    await env.DB.batch([disableModelStmt, ...cascadeStmts]);
  } else {
    await disableModelStmt.run();
  }
  return null;
}

export async function handleAdminUpdateModel(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  try {
    const url = new URL(request.url);
    const id = url.pathname.replace(/\/+$/, "").split("/").pop();
    if (!id) return Response.json({ error: "Missing model id" }, { status: 400 });

    const body = (await safeJsonBody(request)) as {
      status: string;
      reason?: string;
      endpoint?: string;
      inference_target?: string;
      auth_mode?: string;
      api_format?: string;
      auth_secret?: string;
      cascade_disable_templates?: boolean;
    };
    if (!body.status || !["pending", "approved", "published", "rejected"].includes(body.status)) {
      return Response.json(
        { error: "Invalid status (allowed: pending, approved, published, rejected)" },
        { status: 400 }
      );
    }

    const model = await env.DB.prepare("SELECT * FROM user_uploaded_models WHERE upload_id = ?")
      .bind(id)
      .first<any>();
    if (!model) return new Response("Not found", { status: 404 });

    const { dispatchNotification } = await import("./notifications");

    if (
      body.status === "published" &&
      (model.status === "approved" || model.status === "pending" || model.status === "published")
    ) {
      const liveModelId = model.live_model_id || "um-" + id;
      const existingModel = model.live_model_id
        ? await env.DB.prepare("SELECT * FROM models WHERE model_id = ?")
            .bind(model.live_model_id)
            .first<any>()
        : null;

      const targetEndpoint = (body.endpoint || existingModel?.endpoint || "").trim();
      if (!targetEndpoint || targetEndpoint === "/api/infer") {
        return Response.json(
          {
            error: "error.validEndpointRequired",
            message:
              "A valid endpoint and inference_target are required to publish this model into the network topology."
          },
          { status: 400 }
        );
      }

      const inferenceTarget = ["browser", "edge", "cloud", "heavy"].includes(
        body.inference_target || ""
      )
        ? body.inference_target
        : existingModel?.inference_target || (targetEndpoint.startsWith("@cf/") ? "edge" : "heavy");
      const authMode = ["none", "bearer_static", "jwt_ephemeral"].includes(body.auth_mode || "")
        ? body.auth_mode
        : existingModel?.auth_mode || "none";
      const apiFormat = ["workers_ai", "openai_compat", "google_ai"].includes(body.api_format || "")
        ? body.api_format
        : existingModel?.api_format || "workers_ai";
      const authSecret =
        body.auth_secret && body.auth_secret !== "••••••••" && body.auth_secret !== "******"
          ? body.auth_secret.trim()
          : existingModel?.auth_secret || null;

      const endpointErr = validateNodeEndpoint(
        targetEndpoint,
        inferenceTarget,
        apiFormat,
        authMode,
        env,
        true
      );
      if (endpointErr) {
        return Response.json({ error: endpointErr }, { status: 400 });
      }
      const credErr = validateNodeActivationCredentials({
        status: "active",
        authMode,
        authSecret,
        env
      });
      if (credErr) {
        return Response.json({ error: credErr }, { status: 400 });
      }

      // Use ON CONFLICT to gracefully handle re-publishing previously published/taken-down models
      await env.DB.prepare(
        `INSERT INTO models 
         (model_id, display_name, provider, endpoint, modalities, tags, context_window, max_concurrency, precision, user_rating, usage_count, cost_per_1k_tokens, status, auth_mode, auth_secret, api_format, inference_target)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(model_id) DO UPDATE SET 
           display_name = excluded.display_name,
           endpoint = excluded.endpoint,
           modalities = excluded.modalities,
           tags = excluded.tags,
           context_window = excluded.context_window,
           status = 'active',
           auth_mode = excluded.auth_mode,
           auth_secret = COALESCE(excluded.auth_secret, models.auth_secret),
           api_format = excluded.api_format,
           inference_target = excluded.inference_target,
           updated_at = datetime('now')`
      )
        .bind(
          liveModelId,
          model.display_name || "User Model",
          "user-upload",
          targetEndpoint,
          model.in_modalities || "[]",
          model.capability_tags || "[]",
          model.context_window || 4096,
          10,
          0.8,
          5.0,
          0,
          1.0,
          "active",
          authMode,
          authSecret,
          apiFormat,
          inferenceTarget
        )
        .run();

      await env.DB.prepare(
        "UPDATE user_uploaded_models SET status = ?, live_model_id = ?, published_at = datetime('now') WHERE upload_id = ?"
      )
        .bind("published", liveModelId, id)
        .run();

      if (model.user_id && model.status !== "published") {
        await dispatchNotification(env, {
          userId: model.user_id,
          category: "model",
          eventType: "model_published",
          priority: "normal",
          titleZh: "模型已成功发布上线",
          titleEn: "Model Published Successfully",
          contentZh: `您的模型「${model.display_name || "自定义模型"}」已通过审核并正式加入 NanoMesh 全网调度池。`,
          contentEn: `Your model "${model.display_name || "Custom Model"}" has passed review and is now live on the NanoMesh network.`,
          actionType: "route",
          actionPayload: JSON.stringify({ modal: "settings", tab: "models" }),
          relatedId: id
        });
      }
    } else if (body.status === "approved" && model.status === "published") {
      // Take down / unpublish (guard dependent active DAG templates first)
      const blockedRes = await demoteLiveModelWithTemplateCheck(
        env,
        model.live_model_id,
        body.cascade_disable_templates === true
      );
      if (blockedRes) return blockedRes;
      await env.DB.prepare("UPDATE user_uploaded_models SET status = ? WHERE upload_id = ?")
        .bind("approved", id)
        .run();

      if (model.user_id) {
        const reasonZh = body.reason?.trim()
          ? `原因：${body.reason.trim()}`
          : "如需重新上线，请联系平台支持或更新模型。";
        const reasonEn = body.reason?.trim()
          ? `Reason: ${body.reason.trim()}`
          : "To republish, please contact support or update the model.";
        await dispatchNotification(env, {
          userId: model.user_id,
          category: "model",
          eventType: "model_delisted",
          priority: "urgent",
          titleZh: "模型已下架",
          titleEn: "Model Delisted",
          contentZh: `您的模型「${model.display_name || "自定义模型"}」已被下架。${reasonZh}`,
          contentEn: `Your model "${model.display_name || "Custom Model"}" has been delisted from the network. ${reasonEn}`,
          actionType: "route",
          actionPayload: JSON.stringify({ modal: "settings", tab: "models" }),
          relatedId: id,
          extraData: body.reason ? JSON.stringify({ reason: body.reason }) : undefined
        });
      }
    } else {
      // If taking down to rejected, disable live model if it was active (with dependent template check)
      if (model.status === "published" && model.live_model_id) {
        const blockedRes = await demoteLiveModelWithTemplateCheck(
          env,
          model.live_model_id,
          body.cascade_disable_templates === true
        );
        if (blockedRes) return blockedRes;
      }
      await env.DB.prepare(
        "UPDATE user_uploaded_models SET status = ?, reviewed_at = datetime('now') WHERE upload_id = ?"
      )
        .bind(body.status, id)
        .run();

      if (model.user_id) {
        if (body.status === "rejected") {
          const reasonZh = body.reason?.trim()
            ? `原因：${body.reason.trim()}`
            : "未符合平台合规条款或格式规范。";
          const reasonEn = body.reason?.trim()
            ? `Reason: ${body.reason.trim()}`
            : "Did not meet compliance guidelines or format specifications.";
          await dispatchNotification(env, {
            userId: model.user_id,
            category: "model",
            eventType: "model_rejected",
            priority: "urgent",
            titleZh: "模型审核未通过",
            titleEn: "Model Review Rejected",
            contentZh: `您的模型「${model.display_name || "自定义模型"}」未能通过审核。${reasonZh}`,
            contentEn: `Your model "${model.display_name || "Custom Model"}" was rejected. ${reasonEn}`,
            actionType: "route",
            actionPayload: JSON.stringify({ modal: "settings", tab: "models" }),
            relatedId: id,
            extraData: body.reason ? JSON.stringify({ reason: body.reason }) : undefined
          });
        } else if (body.status === "approved") {
          await dispatchNotification(env, {
            userId: model.user_id,
            category: "model",
            eventType: "model_approved",
            priority: "normal",
            titleZh: "模型审核通过",
            titleEn: "Model Approved",
            contentZh: `您的模型「${model.display_name || "自定义模型"}」已通过安全合规与模型结构审核，等待上线调度。`,
            contentEn: `Your model "${model.display_name || "Custom Model"}" has passed review and is awaiting scheduling activation.`,
            actionType: "route",
            actionPayload: JSON.stringify({ modal: "settings", tab: "models" }),
            relatedId: id
          });
        }
      }
    }

    return Response.json({ success: true, upload_id: id, status: body.status });
  } catch (err: any) {
    console.error("handleAdminUpdateModel error:", err);
    const isDev = env.ENVIRONMENT === "development";
    const errorMessage = isDev
      ? err?.message || "Failed to update model status"
      : "Failed to update model status";
    return Response.json({ error: errorMessage }, { status: 500 });
  }
}

// ----------------- Gift Code Management -----------------

export async function handleAdminCreateGiftCodes(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const body = (await safeJsonBody(request)) as {
    amount?: number;
    count?: number;
    expires_at?: string | null; // ISO string from client e.g. "2026-12-31T15:00:00.000Z"
    note?: string;
  };

  const amount = Number(body.amount);
  if (!Number.isInteger(amount) || amount <= 0 || amount > 10000000) {
    return Response.json(
      { error: "Invalid credit amount (integer 1 - 10,000,000)" },
      { status: 400 }
    );
  }

  const count = Math.min(500, Math.max(1, Math.floor(Number(body.count) || 1)));
  const note = (body.note || "").trim().slice(0, 100);

  let expiresAtDb: string | null = null;
  if (body.expires_at) {
    const expDate = new Date(body.expires_at);
    if (isNaN(expDate.getTime()) || expDate.getTime() <= Date.now()) {
      return Response.json({ error: "Expiration date must be in the future" }, { status: 400 });
    }
    // SQLite UTC format 'YYYY-MM-DD HH:MM:SS'
    expiresAtDb = expDate
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d+Z$/, "");
  }

  const batchId = crypto.randomUUID();
  const generatedCodes: Array<{ id: string; hash: string; hint: string; displayCode: string }> = [];

  for (let i = 0; i < count; i++) {
    const { raw, formatted } = generateCrockfordCode();
    const hash = await hashGiftCode(raw, getPersistentSalt(env));
    generatedCodes.push({
      id: crypto.randomUUID(),
      hash,
      hint: raw.slice(-4),
      displayCode: formatted
    });
  }

  // One statement commits the whole batch atomically and binds only hashed code rows.
  const codeRows = generatedCodes.map(({ id, hash, hint }) => [id, hash, hint]);
  await env.DB.prepare(
    `INSERT INTO gift_codes (code_id, code_hash, code_hint, amount, status, expires_at, batch_id, note)
     SELECT value ->> 0, value ->> 1, value ->> 2, ?, 'active', ?, ?, ?
     FROM json_each(?)`
  )
    .bind(amount, expiresAtDb, batchId, note || null, JSON.stringify(codeRows))
    .run();

  return Response.json({
    success: true,
    batch_id: batchId,
    count: generatedCodes.length,
    amount,
    expires_at: expiresAtDb,
    note,
    codes: generatedCodes.map((c) => c.displayCode)
  });
}

export async function handleAdminListGiftCodes(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const url = new URL(request.url);
  const status = url.searchParams.get("status") || "all";
  const batch = url.searchParams.get("batch") || "all";
  const q = (url.searchParams.get("q") || "").trim();
  const page = safeParseInt(url.searchParams.get("page"), 1, 1, 10000);
  const limit = safeParseInt(url.searchParams.get("limit"), 50, 1, 100);
  const offset = (page - 1) * limit;

  // 1. Stats calculation
  const activeStats = await env.DB.prepare(
    `
    SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total_credits 
    FROM gift_codes 
    WHERE status = 'active' AND (expires_at IS NULL OR expires_at > datetime('now'))
  `
  ).first<{ count: number; total_credits: number }>();

  const redeemedStats = await env.DB.prepare(
    `
    SELECT COUNT(*) as count 
    FROM gift_codes 
    WHERE status = 'redeemed'
  `
  ).first<{ count: number }>();

  const revokedStats = await env.DB.prepare(
    `
    SELECT COUNT(*) as count 
    FROM gift_codes 
    WHERE status = 'revoked'
  `
  ).first<{ count: number }>();

  const expiredStats = await env.DB.prepare(
    `
    SELECT COUNT(*) as count 
    FROM gift_codes 
    WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= datetime('now')
  `
  ).first<{ count: number }>();

  // 2. Query filter assembly
  const conditions: string[] = [];
  const params: any[] = [];

  if (status === "active") {
    conditions.push(
      "g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > datetime('now'))"
    );
  } else if (status === "expired") {
    conditions.push(
      "g.status = 'active' AND g.expires_at IS NOT NULL AND g.expires_at <= datetime('now')"
    );
  } else if (status === "redeemed") {
    conditions.push("g.status = 'redeemed'");
  } else if (status === "revoked") {
    conditions.push("g.status = 'revoked'");
  }

  if (batch && batch !== "all") {
    conditions.push("g.batch_id = ?");
    params.push(batch);
  }

  if (q) {
    conditions.push("(g.code_hint LIKE ? OR g.note LIKE ?)");
    params.push(`%${q}%`, `%${q}%`);
  }

  const whereStr = conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : "";

  const countQuery = `SELECT COUNT(*) as total FROM gift_codes g ${whereStr}`;
  const totalRes = await env.DB.prepare(countQuery)
    .bind(...params)
    .first<{ total: number }>();

  const listQuery = `
    SELECT g.code_id, g.code_hint, g.amount, g.status, g.expires_at, g.redeemed_at, g.revoked_at, 
           g.batch_id, g.note, g.created_at,
           CASE 
             WHEN g.status = 'active' AND g.expires_at IS NOT NULL AND g.expires_at <= datetime('now') THEN 'expired'
             ELSE g.status 
           END as computed_status,
           u.username as redeemed_username, u.email as redeemed_email
    FROM gift_codes g
    LEFT JOIN users u ON g.redeemed_by = u.user_id
    ${whereStr}
    ORDER BY g.created_at DESC, g.code_id DESC
    LIMIT ? OFFSET ?
  `;
  const listParams = [...params, limit, offset];
  const items = await env.DB.prepare(listQuery)
    .bind(...listParams)
    .all();

  // 3. Batches dropdown list
  const batches = await env.DB.prepare(
    `
    SELECT batch_id, note, amount, created_at, COUNT(*) as code_count
    FROM gift_codes
    GROUP BY batch_id
    ORDER BY created_at DESC
    LIMIT 50
  `
  ).all();

  return Response.json({
    items: items.results,
    total: totalRes?.total || 0,
    page,
    limit,
    stats: {
      active: activeStats?.count || 0,
      activeCredits: activeStats?.total_credits || 0,
      redeemed: redeemedStats?.count || 0,
      revoked: revokedStats?.count || 0,
      expired: expiredStats?.count || 0
    },
    batches: batches.results
  });
}

export async function handleAdminRevokeGiftCode(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const url = new URL(request.url);
  // Match /api/admin/gift-codes/:id/revoke
  const parts = url.pathname.replace(/\/+$/, "").split("/");
  const codeId = parts[parts.length - 2];

  if (!codeId) return Response.json({ error: "Missing code id" }, { status: 400 });

  const res = await env.DB.prepare(
    `
    UPDATE gift_codes 
    SET status = 'revoked', revoked_at = datetime('now') 
    WHERE code_id = ? AND status = 'active'
      AND (expires_at IS NULL OR expires_at > datetime('now'))
  `
  )
    .bind(codeId)
    .run();

  if (res.meta.changes === 0) {
    return Response.json(
      { error: "Code is missing, expired, already redeemed, or already revoked" },
      { status: 400 }
    );
  }

  return Response.json({ success: true, code_id: codeId });
}

export async function handleAdminRevokeBatch(request: Request, env: Env): Promise<Response> {
  const session = await getAdminSession(request, env);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const body = (await safeJsonBody(request)) as { batch_id?: string };
  if (!body.batch_id) {
    return Response.json({ error: "Missing batch_id" }, { status: 400 });
  }

  const res = await env.DB.prepare(
    `
    UPDATE gift_codes 
    SET status = 'revoked', revoked_at = datetime('now') 
    WHERE batch_id = ? AND status = 'active'
      AND (expires_at IS NULL OR expires_at > datetime('now'))
  `
  )
    .bind(body.batch_id)
    .run();

  return Response.json({
    success: true,
    batch_id: body.batch_id,
    revokedCount: res.meta.changes || 0
  });
}
