import { Env } from "../types";
import { safeJsonBody } from "../lib/utils";
import { isDeletedAccountEmail, requireAuth } from "../auth/middleware";
import { signJWT } from "../auth/jwt";
import {
  bufferToBase64Url,
  base64UrlToBuffer,
  getRpId,
  isOriginAllowed,
  createChallenge,
  verifyChallenge,
  clearChallengeCookie,
  parseAttestationObject,
  verifyAssertionSignature
} from "../auth/webauthn";

const SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const VALID_WEBAUTHN_TRANSPORTS = new Set([
  "usb",
  "nfc",
  "ble",
  "smart-card",
  "hybrid",
  "internal"
]);

function sanitizePasskeyTransports(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ["internal"];
  const filtered = Array.from(
    new Set(
      raw
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => VALID_WEBAUTHN_TRANSPORTS.has(item))
    )
  ).slice(0, 6);
  return filtered.length > 0 ? filtered : ["internal"];
}

function getPasskeyClientIp(request: Request, env: Env): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  if (env.ENVIRONMENT !== "production") {
    const xff = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
    if (xff) return xff;
  }
  return "unknown";
}

export async function handlePasskeyRegisterOptions(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;

  const user = await env.DB.prepare("SELECT user_id, username, email FROM users WHERE user_id = ?")
    .bind(auth.userId)
    .first<{ user_id: string; username: string; email: string }>();

  if (!user) {
    return Response.json({ error: "User not found" }, { status: 404 });
  }

  const existingKeys = await env.DB.prepare(
    "SELECT credential_id, transports FROM user_passkeys WHERE user_id = ?"
  )
    .bind(auth.userId)
    .all<{ credential_id: string; transports: string }>();

  const rpId = getRpId(request, env);
  const { challenge, cookieHeader } = await createChallenge(
    "register",
    env.JWT_SECRET,
    auth.userId
  );

  // Opportunistic cleanup of stale challenge CAS entries (> 10m old)
  env.DB.prepare(
    "DELETE FROM system_counters WHERE key LIKE 'pk_used_%' AND value < strftime('%s', 'now', '-10 minutes')"
  )
    .run()
    .catch(() => {});

  const excludeCredentials = (existingKeys.results || []).map((k) => {
    let transports = ["internal"];
    try {
      if (k.transports) transports = JSON.parse(k.transports);
    } catch {}
    return {
      id: k.credential_id,
      type: "public-key",
      transports
    };
  });

  const encoder = new TextEncoder();
  const userIdBytes = encoder.encode(user.user_id);

  const options = {
    challenge,
    rp: {
      name: "NanoMesh",
      id: rpId
    },
    user: {
      id: bufferToBase64Url(userIdBytes),
      name: user.email,
      displayName: user.username || user.email
    },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 }, // ES256
      { type: "public-key", alg: -257 } // RS256
    ],
    timeout: 60000,
    attestation: "none",
    authenticatorSelection: {
      residentKey: "preferred",
      requireResidentKey: false,
      userVerification: "required"
    },
    excludeCredentials
  };

  const headers = new Headers({ "Content-Type": "application/json" });
  headers.set("Set-Cookie", cookieHeader);

  return new Response(JSON.stringify(options), { status: 200, headers });
}

export async function handlePasskeyRegisterVerify(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;

  const body: any = await safeJsonBody(request);
  const { id, rawId, response, deviceName } = body;

  if (!id || !response || !response.clientDataJSON || !response.attestationObject) {
    return Response.json({ error: "error.passkeyInvalidPayload" }, { status: 400 });
  }

  // 1. Verify clientDataJSON
  let clientData: any;
  try {
    const clientDataStr = new TextDecoder().decode(base64UrlToBuffer(response.clientDataJSON));
    clientData = JSON.parse(clientDataStr);
  } catch {
    return Response.json({ error: "error.passkeyMalformedClientData" }, { status: 400 });
  }

  if (clientData.type !== "webauthn.create") {
    return Response.json({ error: "error.passkeyUnexpectedType" }, { status: 400 });
  }

  if (!isOriginAllowed(clientData.origin, request, env)) {
    return Response.json({ error: "error.passkeyOriginMismatch" }, { status: 400 });
  }

  const isChallengeValid = await verifyChallenge(
    request,
    "register",
    clientData.challenge,
    env.JWT_SECRET,
    auth.userId
  );
  if (!isChallengeValid) {
    return Response.json({ error: "error.passkeyChallengeExpired" }, { status: 400 });
  }

  // Single-use challenge consumption via CAS in system_counters with creation timestamp
  const nowEpoch = Math.floor(Date.now() / 1000);
  const regChallengeKey = `pk_used_${clientData.challenge}`;
  const regCasResult = await env.DB.prepare(
    "INSERT OR IGNORE INTO system_counters (key, value) VALUES (?, ?)"
  )
    .bind(regChallengeKey, nowEpoch)
    .run();

  if (regCasResult.meta.changes === 0) {
    console.error(`[Passkey Security Violation] Challenge replayed: ${regChallengeKey}`);
    return Response.json({ error: "error.passkeyChallengeAlreadyUsed" }, { status: 403 });
  }

  // 2. Parse attestationObject
  let parsedAttestation: Awaited<ReturnType<typeof parseAttestationObject>>;
  try {
    parsedAttestation = await parseAttestationObject(base64UrlToBuffer(response.attestationObject));
  } catch (err: any) {
    console.error("[Passkey] Attestation parsing failed:", err);
    return Response.json(
      {
        error:
          env.ENVIRONMENT === "development"
            ? err?.message || "error.passkeyAttestationFailed"
            : "error.passkeyAttestationFailed"
      },
      { status: 400 }
    );
  }

  // 3. Verify rpIdHash
  const enc = new TextEncoder();
  const rpId = getRpId(request, env);
  const expectedRpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(rpId)));
  for (let i = 0; i < 32; i++) {
    if (expectedRpIdHash[i] !== parsedAttestation.rpIdHash[i]) {
      return Response.json({ error: "error.passkeyRpMismatch" }, { status: 400 });
    }
  }

  // 4. Verify User Present (bit 0) and User Verified (bit 2) flags
  if (!(parsedAttestation.flags & 0x01) || !(parsedAttestation.flags & 0x04)) {
    return Response.json({ error: "error.passkeyUserNotPresent" }, { status: 400 });
  }

  // 5. Store credential into database
  const expectedCredentialId = bufferToBase64Url(parsedAttestation.credentialId);
  if (id && id !== expectedCredentialId) {
    return Response.json({ error: "error.credentialIdMismatch" }, { status: 400 });
  }
  const credentialId = expectedCredentialId;
  const publicKeyB64 = bufferToBase64Url(parsedAttestation.publicKeySpki);
  const transportsJson = JSON.stringify(sanitizePasskeyTransports(response.transports));
  const friendlyName =
    typeof deviceName === "string" && deviceName.trim()
      ? deviceName.trim().slice(0, 50)
      : "Passkey";

  const existing = await env.DB.prepare(
    "SELECT credential_id FROM user_passkeys WHERE credential_id = ?"
  )
    .bind(credentialId)
    .first();

  if (existing) {
    return Response.json({ error: "error.passkeyAlreadyExists" }, { status: 400 });
  }

  await env.DB.prepare(
    `
    INSERT INTO user_passkeys (
      credential_id, user_id, public_key, public_key_alg, counter, device_name, aaguid, transports
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `
  )
    .bind(
      credentialId,
      auth.userId,
      publicKeyB64,
      parsedAttestation.alg,
      parsedAttestation.counter,
      friendlyName,
      parsedAttestation.aaguid,
      transportsJson
    )
    .run();

  const headers = new Headers({ "Content-Type": "application/json" });
  headers.append("Set-Cookie", clearChallengeCookie());

  return new Response(JSON.stringify({ success: true, credential_id: credentialId }), {
    status: 200,
    headers
  });
}

export async function handlePasskeyList(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;

  const { results } = await env.DB.prepare(
    `
    SELECT credential_id, device_name, aaguid, transports, created_at, last_used_at
    FROM user_passkeys
    WHERE user_id = ?
    ORDER BY created_at DESC
  `
  )
    .bind(auth.userId)
    .all();

  return Response.json({ passkeys: results || [] });
}

export async function handlePasskeyDelete(
  request: Request,
  env: Env,
  credentialId: string
): Promise<Response> {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;

  if (!credentialId) {
    return Response.json({ error: "error.invalidCredentialId" }, { status: 400 });
  }

  // 1. Verify existence & ownership
  const keyRecord = await env.DB.prepare(
    "SELECT credential_id FROM user_passkeys WHERE credential_id = ? AND user_id = ?"
  )
    .bind(credentialId, auth.userId)
    .first();

  if (!keyRecord) {
    return Response.json({ error: "error.passkeyNotFound" }, { status: 404 });
  }

  // 2. Anti-lockout guard:
  // If user has no password and no OAuth binding, ensure this is not their last passkey
  const user = await env.DB.prepare("SELECT password_hash FROM users WHERE user_id = ?")
    .bind(auth.userId)
    .first<{ password_hash: string | null }>();

  const oauthCount = await env.DB.prepare(
    "SELECT COUNT(*) as cnt FROM user_oauth_bindings WHERE user_id = ?"
  )
    .bind(auth.userId)
    .first<{ cnt: number }>();

  const passkeyCount = await env.DB.prepare(
    "SELECT COUNT(*) as cnt FROM user_passkeys WHERE user_id = ?"
  )
    .bind(auth.userId)
    .first<{ cnt: number }>();

  const hasPassword = !!(user && user.password_hash);
  const hasOAuth = (oauthCount?.cnt ?? 0) > 0;
  const totalPasskeys = passkeyCount?.cnt ?? 0;

  if (!hasPassword && !hasOAuth && totalPasskeys <= 1) {
    return Response.json({ error: "error.passkeyLastAuthMethod" }, { status: 400 });
  }

  // 3. Delete passkey
  await env.DB.prepare("DELETE FROM user_passkeys WHERE credential_id = ? AND user_id = ?")
    .bind(credentialId, auth.userId)
    .run();

  return Response.json({ success: true });
}

export async function handlePasskeyLoginOptions(request: Request, env: Env): Promise<Response> {
  const body: any = await safeJsonBody(request);
  let email = body?.email;
  if (typeof email === "string") email = email.toLowerCase().trim();

  const rpId = getRpId(request, env);
  const { challenge, cookieHeader } = await createChallenge("login", env.JWT_SECRET);

  // WebAuthn Resident Key (Discoverable Credentials): keep allowCredentials empty to eliminate email enumeration surface
  const allowCredentials: any[] = [];

  const options = {
    challenge,
    rpId,
    timeout: 60000,
    userVerification: "required",
    allowCredentials
  };

  const headers = new Headers({ "Content-Type": "application/json" });
  headers.set("Set-Cookie", cookieHeader);

  // Opportunistic cleanup of stale challenge CAS entries (> 10m old)
  env.DB.prepare(
    "DELETE FROM system_counters WHERE key LIKE 'pk_used_%' AND value < strftime('%s', 'now', '-10 minutes')"
  )
    .run()
    .catch(() => {});

  return new Response(JSON.stringify(options), { status: 200, headers });
}

export async function handlePasskeyLoginVerify(request: Request, env: Env): Promise<Response> {
  const body: any = await safeJsonBody(request);
  const { id, rawId, response } = body;

  if (
    !id ||
    typeof id !== "string" ||
    !response ||
    typeof response.clientDataJSON !== "string" ||
    typeof response.authenticatorData !== "string" ||
    typeof response.signature !== "string"
  ) {
    return Response.json({ error: "error.passkeyInvalidPayload" }, { status: 400 });
  }

  // Per-IP rate limit before D1 credential queries or crypto verification
  const clientIp = getPasskeyClientIp(request, env);
  if (clientIp !== "unknown" || env.ENVIRONMENT === "production") {
    const minuteStr = new Date().toISOString().slice(0, 16);
    const ipRateKey = `ip_pwd_rate_${minuteStr}_pk_${clientIp}`;
    const existingCount = await env.DB.prepare("SELECT value FROM system_counters WHERE key = ?")
      .bind(ipRateKey)
      .first<{ value: number }>();
    if (existingCount && existingCount.value >= 20) {
      return Response.json({ error: "error.ipRateLimit" }, { status: 429 });
    }
    const slotRes = await env.DB.prepare(
      "INSERT INTO system_counters (key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1 WHERE system_counters.value < 20"
    )
      .bind(ipRateKey)
      .run();
    if (!slotRes.meta?.changes) {
      return Response.json({ error: "error.ipRateLimit" }, { status: 429 });
    }
  }

  // 1. Verify clientDataJSON, Origin, and HMAC challenge BEFORE any credential DB lookup (eliminates enumeration oracle)
  let clientData: any;
  let clientDataJSONBytes: Uint8Array;
  let authenticatorDataBytes: Uint8Array;
  let signatureBytes: Uint8Array;
  try {
    clientDataJSONBytes = base64UrlToBuffer(response.clientDataJSON);
    const clientDataStr = new TextDecoder().decode(clientDataJSONBytes);
    clientData = JSON.parse(clientDataStr);
  } catch {
    return Response.json({ error: "error.passkeyMalformedClientData" }, { status: 400 });
  }

  if (clientData.type !== "webauthn.get") {
    return Response.json({ error: "error.passkeyUnexpectedType" }, { status: 400 });
  }

  if (!isOriginAllowed(clientData.origin, request, env)) {
    return Response.json({ error: "error.passkeyOriginMismatch" }, { status: 400 });
  }

  const isChallengeValid = await verifyChallenge(
    request,
    "login",
    clientData.challenge,
    env.JWT_SECRET
  );
  if (!isChallengeValid) {
    return Response.json({ error: "error.passkeyChallengeExpired" }, { status: 400 });
  }

  try {
    authenticatorDataBytes = base64UrlToBuffer(response.authenticatorData);
    signatureBytes = base64UrlToBuffer(response.signature);
  } catch {
    return Response.json({ error: "error.passkeyInvalidPayload" }, { status: 400 });
  }

  // Single-use challenge consumption via atomic CAS in system_counters
  const nowEpoch = Math.floor(Date.now() / 1000);
  const loginChallengeKey = `pk_used_${clientData.challenge}`;
  const loginCasResult = await env.DB.prepare(
    "INSERT OR IGNORE INTO system_counters (key, value) VALUES (?, ?)"
  )
    .bind(loginChallengeKey, nowEpoch)
    .run();

  if (loginCasResult.meta.changes === 0) {
    console.error(`[Passkey Security Violation] Challenge replayed: ${loginChallengeKey}`);
    return Response.json({ error: "error.passkeyChallengeAlreadyUsed" }, { status: 403 });
  }

  // 2. Fetch passkey and user AFTER challenge verification; return uniform 401 on any credential/account/signature failure
  const passkey = await env.DB.prepare(
    `
    SELECT credential_id, user_id, public_key, public_key_alg, counter
    FROM user_passkeys
    WHERE credential_id = ?
  `
  )
    .bind(id)
    .first<{
      credential_id: string;
      user_id: string;
      public_key: string;
      public_key_alg: number;
      counter: number;
    }>();

  if (!passkey) {
    return Response.json({ error: "error.passkeyVerifyFailed" }, { status: 401 });
  }

  const user = await env.DB.prepare("SELECT * FROM users WHERE user_id = ?")
    .bind(passkey.user_id)
    .first<any>();

  if (!user || isDeletedAccountEmail(user.email)) {
    return Response.json({ error: "error.passkeyVerifyFailed" }, { status: 401 });
  }

  // 3. Verify cryptographic assertion signature
  let publicKeySpkiBytes: Uint8Array;
  try {
    publicKeySpkiBytes = base64UrlToBuffer(passkey.public_key);
  } catch {
    return Response.json({ error: "error.passkeyVerifyFailed" }, { status: 401 });
  }
  const rpId = getRpId(request, env);

  const isSignatureValid = await verifyAssertionSignature({
    authenticatorData: authenticatorDataBytes,
    clientDataJSON: clientDataJSONBytes,
    signature: signatureBytes,
    publicKeySpki: publicKeySpkiBytes,
    alg: passkey.public_key_alg,
    expectedRpId: rpId
  });

  if (!isSignatureValid) {
    return Response.json({ error: "error.passkeyVerifyFailed" }, { status: 401 });
  }

  // 5. Counter check & update
  const view = new DataView(
    authenticatorDataBytes.buffer,
    authenticatorDataBytes.byteOffset,
    authenticatorDataBytes.byteLength
  );
  const newCounter = view.getUint32(33);

  // If counter is enabled on credential (> 0), any non-increasing counter (including 0 downgrade or repeat)
  // indicates replay or cloned authenticator per W3C WebAuthn spec Section 7.2
  if (passkey.counter > 0 && newCounter <= passkey.counter) {
    console.error(
      `[Passkey Security Violation] Cloned authenticator or replay detected: newCounter=${newCounter}, storedCounter=${passkey.counter}`
    );
    return Response.json({ error: "error.clonedAuthenticatorDetected" }, { status: 403 });
  }

  const counterUpdate = await env.DB.prepare(
    `
    UPDATE user_passkeys
    SET counter = ?, last_used_at = datetime('now')
    WHERE credential_id = ? AND ((counter = 0 AND ? = 0) OR counter < ?)
  `
  )
    .bind(newCounter, passkey.credential_id, newCounter, newCounter)
    .run();
  if (!counterUpdate.meta?.changes) {
    return Response.json({ error: "error.clonedAuthenticatorDetected" }, { status: 403 });
  }

  // 6. Issue JWT session token
  const token = await signJWT(
    { userId: user.user_id, tokenVersion: user.token_version || 1, typ: "session" },
    env.JWT_SECRET,
    SESSION_TTL_SECONDS
  );

  const headers = new Headers({ "Content-Type": "application/json" });
  headers.append(
    "Set-Cookie",
    `session=${token}; HttpOnly; Path=/; Max-Age=${SESSION_TTL_SECONDS}; SameSite=Lax; Secure`
  );
  headers.append("Set-Cookie", clearChallengeCookie());

  return new Response(
    JSON.stringify({
      user_id: user.user_id,
      username: user.username,
      email: user.email,
      credits: user.credits
    }),
    { status: 200, headers }
  );
}
