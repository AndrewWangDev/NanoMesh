import { Env, SessionPayload } from "../types";
import { verifyJWT } from "./jwt";

/**
 * SQL predicate matching active (non-deleted) accounts.
 * Account deletion anonymizes email to `'deleted_' || user_id` (no `@`),
 * whereas valid user emails always contain `@`. Escapes SQLite `_` wildcard.
 */
export const ACTIVE_USER_EMAIL_SQL =
  "NOT (email LIKE 'deleted\\_%' ESCAPE '\\' AND instr(email, '@') = 0)";

/**
 * TypeScript predicate matching anonymized deleted accounts (`'deleted_' || user_id`, no `@`),
 * without misclassifying legitimate emails such as `deleted_user@gmail.com`.
 */
export function isDeletedAccountEmail(email?: string | null): boolean {
  if (!email || typeof email !== "string") return false;
  return email.startsWith("deleted_") && !email.includes("@");
}

/**
 * Normalizes email for anti-abuse tombstone/rate checks (strips Gmail/Googlemail `+alias` and dots).
 */
export function canonicalizeEmailForAntiAbuse(email: string): string {
  const normalized = String(email || "")
    .toLowerCase()
    .trim();
  const atIdx = normalized.lastIndexOf("@");
  if (atIdx <= 0) return normalized;
  let local = normalized.slice(0, atIdx);
  let domain = normalized.slice(atIdx + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") {
    const plusIdx = local.indexOf("+");
    if (plusIdx >= 0) local = local.slice(0, plusIdx);
    local = local.replace(/\./g, "");
  }
  return `${local}@${domain}`;
}

export async function getSession(request: Request, env: Env): Promise<SessionPayload | null> {
  let token: string | null = null;

  // 1. Check Authorization header (Bearer token)
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.slice(7).trim();
  }

  // 2. Fall back to Cookie
  if (!token) {
    const cookieHeader = request.headers.get("Cookie");
    if (cookieHeader) {
      const match = cookieHeader.match(/(?:^|;\s*)session=([^;]+)/);
      if (match) token = match[1];
    }
  }

  if (!token) return null;

  const payload = await verifyJWT(token, env.JWT_SECRET);
  if (!payload || !payload.userId) return null;

  // Enforce strict token purpose isolation (NM-AUD-01 / NM-AUD-17):
  // Reject OAuth state tokens, continuation tokens, heavy node tokens, or admin tokens.
  if (payload.typ !== undefined && payload.typ !== "session") {
    return null;
  }
  if (
    payload.action !== undefined ||
    payload.nonce !== undefined ||
    payload.jti !== undefined ||
    payload.nxt !== undefined ||
    payload.role === "admin"
  ) {
    return null;
  }
  if (typeof payload.tokenVersion !== "number" || !Number.isFinite(payload.tokenVersion)) {
    return null;
  }

  // Verify token_version and active status against database (supports immediate session revocation and blocks deleted accounts)
  let user: { token_version: number | null; email: string } | null = null;
  try {
    user = await env.DB.prepare("SELECT token_version, email FROM users WHERE user_id = ?")
      .bind(payload.userId)
      .first<{ token_version: number | null; email: string }>();
  } catch (dbErr: any) {
    // Only fall back when the legacy schema lacks token_version; fail closed on storage outages
    if (
      String(dbErr?.message || "")
        .toLowerCase()
        .includes("no such column")
    ) {
      user = await env.DB.prepare("SELECT email FROM users WHERE user_id = ?")
        .bind(payload.userId)
        .first<{ email: string }>()
        .then((r) => (r ? { token_version: 1, email: r.email } : null));
    } else {
      return null;
    }
  }

  if (!user || isDeletedAccountEmail(user.email)) return null;

  const currentVersion = user.token_version ?? 1;
  if (payload.tokenVersion < currentVersion) {
    return null;
  }

  return payload as SessionPayload;
}

export async function requireAuth(request: Request, env: Env): Promise<SessionPayload | Response> {
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  return session;
}
