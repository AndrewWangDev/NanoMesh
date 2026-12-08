import { Env } from "../types";

export function bufferToBase64Url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBuffer(base64url: string): Uint8Array {
  const padding = "=".repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function getRpId(request: Request, env?: Env): string {
  const url = new URL(request.url);
  const isProd = env?.ENVIRONMENT === "production";
  if (!isProd && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) {
    return "localhost";
  }
  if (env?.FRONTEND_URL) {
    try {
      return new URL(env.FRONTEND_URL).hostname;
    } catch {
      // Fallback if FRONTEND_URL is malformed
    }
  }
  return url.hostname;
}

export function isOriginAllowed(origin: string, request: Request, env: Env): boolean {
  const reqUrl = new URL(request.url);
  const isProd = env.ENVIRONMENT === "production";
  const isLocalRequest =
    !isProd && (reqUrl.hostname === "localhost" || reqUrl.hostname === "127.0.0.1");

  if (env.FRONTEND_URL) {
    try {
      if (origin === new URL(env.FRONTEND_URL).origin) return true;
    } catch {}
  } else if (!isProd && origin === reqUrl.origin) {
    return true;
  }

  // Allow localhost and loopback origins strictly in non-production local development and testing environments
  if (isLocalRequest) {
    if (origin === reqUrl.origin) return true;
    try {
      const originUrl = new URL(origin);
      if (originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1") {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export async function createChallenge(
  action: "register" | "login",
  secret: string,
  boundUserId?: string
): Promise<{ challenge: string; cookieHeader: string }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const challenge = bufferToBase64Url(randomBytes);
  const timestamp = Math.floor(Date.now() / 1000);
  const userPart = boundUserId ? encodeURIComponent(boundUserId) : "";

  const payload = `${action}:${userPart}:${challenge}:${timestamp}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  const sigB64 = bufferToBase64Url(signature);

  const cookieVal = `${payload}:${sigB64}`;
  const cookieHeader = `passkey_challenge=${cookieVal}; HttpOnly; Path=/; Max-Age=300; SameSite=Lax; Secure`;

  return { challenge, cookieHeader };
}

export async function verifyChallenge(
  request: Request,
  action: "register" | "login",
  clientChallenge: string,
  secret: string,
  expectedUserId?: string
): Promise<boolean> {
  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return false;

  const match = cookieHeader.match(/(?:^|;\s*)passkey_challenge=([^;]+)/);
  if (!match) return false;

  let cookieVal: string;
  try {
    cookieVal = decodeURIComponent(match[1]);
  } catch {
    return false;
  }
  const parts = cookieVal.split(":");
  if (parts.length !== 5) return false;

  const [cookieAction, cookieUserPart, challenge, timestampStr, sigB64] = parts;
  if (cookieAction !== action) return false;
  const expectedUserPart = expectedUserId ? encodeURIComponent(expectedUserId) : "";
  if (cookieUserPart !== expectedUserPart) return false;
  if (challenge !== clientChallenge) return false;

  const timestamp = parseInt(timestampStr, 10);
  const now = Math.floor(Date.now() / 1000);
  if (isNaN(timestamp) || now - timestamp > 300 || timestamp > now + 60) {
    return false;
  }

  const payload = `${action}:${cookieUserPart}:${challenge}:${timestampStr}`;
  const enc = new TextEncoder();
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlToBuffer(sigB64);
  } catch {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes as any,
      enc.encode(payload) as any
    );

    return valid;
  } catch {
    return false;
  }
}

export function clearChallengeCookie(): string {
  return "passkey_challenge=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax; Secure";
}

export function derToP1363(der: Uint8Array): Uint8Array {
  if (!(der instanceof Uint8Array) || der.length < 8 || der.length > 139) {
    throw new Error("Invalid DER signature length");
  }
  let offset = 0;
  if (der[offset++] !== 0x30) throw new Error("Invalid DER sequence");
  let seqLen = der[offset++];
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > der.length) {
      throw new Error("Invalid DER sequence length");
    }
    seqLen = 0;
    for (let i = 0; i < lenBytes; i++) {
      seqLen = (seqLen << 8) | der[offset++];
    }
  }
  if (offset + seqLen !== der.length) {
    throw new Error("DER sequence length mismatch");
  }
  if (offset >= der.length || der[offset++] !== 0x02) throw new Error("Invalid integer r in DER");
  if (offset >= der.length) throw new Error("Missing r length in DER");
  const rLen = der[offset++];
  if (rLen === 0 || rLen > 33 || offset + rLen > der.length) {
    throw new Error("Invalid integer r length in DER");
  }
  let r = der.slice(offset, offset + rLen);
  offset += rLen;

  if (offset >= der.length || der[offset++] !== 0x02) throw new Error("Invalid integer s in DER");
  if (offset >= der.length) throw new Error("Missing s length in DER");
  const sLen = der[offset++];
  if (sLen === 0 || sLen > 33 || offset + sLen !== der.length) {
    throw new Error("Invalid integer s length in DER");
  }
  let s = der.slice(offset, offset + sLen);

  if (r.length === 33 && r[0] === 0) r = r.slice(1);
  if (s.length === 33 && s[0] === 0) s = s.slice(1);
  if (r.length > 32 || s.length > 32) {
    throw new Error("DER integer component exceeds P-256 scalar size");
  }

  const raw = new Uint8Array(64);
  raw.set(r, 32 - r.length);
  raw.set(s, 64 - s.length);
  return raw;
}

export function decodeCbor(buffer: Uint8Array): { value: any; bytesRead: number } {
  let offset = 0;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const MAX_CBOR_DEPTH = 16;

  function ensureBytes(n: number) {
    if (n < 0 || !Number.isSafeInteger(n) || offset + n > buffer.byteLength) {
      throw new Error("Unexpected end of CBOR buffer");
    }
  }

  function decodeItem(depth: number): any {
    if (depth > MAX_CBOR_DEPTH) throw new Error("CBOR recursion depth exceeded");
    if (offset >= buffer.byteLength) throw new Error("Unexpected end of CBOR buffer");
    const initialByte = buffer[offset++];
    const majorType = initialByte >> 5;
    const additionalInfo = initialByte & 0x1f;

    let length = 0;
    if (additionalInfo < 24) {
      length = additionalInfo;
    } else if (additionalInfo === 24) {
      ensureBytes(1);
      length = view.getUint8(offset++);
    } else if (additionalInfo === 25) {
      ensureBytes(2);
      length = view.getUint16(offset);
      offset += 2;
    } else if (additionalInfo === 26) {
      ensureBytes(4);
      length = view.getUint32(offset);
      offset += 4;
    } else if (additionalInfo === 27) {
      ensureBytes(8);
      const high = view.getUint32(offset);
      const low = view.getUint32(offset + 4);
      offset += 8;
      length = high * 4294967296 + low;
    } else {
      throw new Error("Unsupported CBOR additional info: " + additionalInfo);
    }

    if (majorType === 0) {
      return length;
    } else if (majorType === 1) {
      return -1 - length;
    } else if (majorType === 2) {
      ensureBytes(length);
      const data = buffer.slice(offset, offset + length);
      offset += length;
      return data;
    } else if (majorType === 3) {
      ensureBytes(length);
      const data = buffer.slice(offset, offset + length);
      offset += length;
      return new TextDecoder().decode(data);
    } else if (majorType === 4) {
      if (length > buffer.byteLength - offset) throw new Error("CBOR array length out of bounds");
      const arr: any[] = [];
      for (let i = 0; i < length; i++) {
        arr.push(decodeItem(depth + 1));
      }
      return arr;
    } else if (majorType === 5) {
      if (length * 2 > buffer.byteLength - offset) throw new Error("CBOR map length out of bounds");
      const map = new Map<any, any>();
      for (let i = 0; i < length; i++) {
        const key = decodeItem(depth + 1);
        const value = decodeItem(depth + 1);
        map.set(key, value);
      }
      return map;
    } else if (majorType === 7) {
      if (additionalInfo === 20) return false;
      if (additionalInfo === 21) return true;
      if (additionalInfo === 22) return null;
      return undefined;
    }
    throw new Error("Unsupported CBOR major type: " + majorType);
  }

  const value = decodeItem(0);
  return { value, bytesRead: offset };
}

export async function parseAttestationObject(attestationObjectBytes: Uint8Array): Promise<{
  authData: Uint8Array;
  rpIdHash: Uint8Array;
  flags: number;
  counter: number;
  aaguid: string;
  credentialId: Uint8Array;
  publicKeySpki: Uint8Array;
  alg: number;
}> {
  const { value: decoded, bytesRead } = decodeCbor(attestationObjectBytes);
  if (bytesRead !== attestationObjectBytes.byteLength) {
    throw new Error("Trailing bytes in attestationObject");
  }
  if (!(decoded instanceof Map)) {
    throw new Error("Invalid attestation object format");
  }
  const authData: Uint8Array = decoded.get("authData");
  if (!authData || authData.length < 37) {
    throw new Error("Invalid authData");
  }

  const rpIdHash = authData.slice(0, 32);
  const flags = authData[32];
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const counter = view.getUint32(33);

  // Check bit 6 (AT flag)
  if (!(flags & 0x40)) {
    throw new Error("Attested credential data missing in authData");
  }
  if (authData.length < 55) {
    throw new Error("Invalid authData length for attested credential data");
  }

  const aaguidBytes = authData.slice(37, 53);
  let aaguid = "";
  for (let i = 0; i < aaguidBytes.length; i++) {
    aaguid += aaguidBytes[i].toString(16).padStart(2, "0");
    if (i === 3 || i === 5 || i === 7 || i === 9) aaguid += "-";
  }

  const credLen = view.getUint16(53);
  if (55 + credLen >= authData.length) {
    throw new Error("Invalid credentialId length in authData");
  }
  const credentialId = authData.slice(55, 55 + credLen);

  const coseKeyBytes = authData.slice(55 + credLen);
  const { value: coseMap, bytesRead: coseBytesRead } = decodeCbor(coseKeyBytes);
  const hasExtensionData = Boolean(flags & 0x80);
  if (hasExtensionData) {
    const extBytes = coseKeyBytes.slice(coseBytesRead);
    if (extBytes.byteLength === 0) {
      throw new Error("Missing WebAuthn extension data");
    }
    const { value: extMap, bytesRead: extBytesRead } = decodeCbor(extBytes);
    if (!(extMap instanceof Map) || extBytesRead !== extBytes.byteLength) {
      throw new Error("Trailing bytes in COSE key extension data");
    }
  } else if (coseBytesRead !== coseKeyBytes.byteLength) {
    throw new Error("Trailing bytes in COSE key");
  }
  if (!(coseMap instanceof Map)) {
    throw new Error("Invalid COSE key structure");
  }

  const kty = coseMap.get(1); // 2 = EC2, 3 = RSA
  const rawAlg = coseMap.get(3);
  const alg = rawAlg ?? (kty === 3 ? -257 : kty === 2 ? -7 : undefined);

  let publicKeySpki: Uint8Array;

  if (kty === 2 && alg === -7) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (
      crv !== 1 ||
      !(x instanceof Uint8Array) ||
      !(y instanceof Uint8Array) ||
      x.length !== 32 ||
      y.length !== 32
    ) {
      throw new Error("Invalid EC2 P-256 coordinates or curve");
    }
    const spkiPrefix = new Uint8Array([
      0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
      0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04
    ]);
    publicKeySpki = new Uint8Array(spkiPrefix.length + 64);
    publicKeySpki.set(spkiPrefix, 0);
    publicKeySpki.set(x, spkiPrefix.length);
    publicKeySpki.set(y, spkiPrefix.length + 32);
    // Validate point-on-curve via Web Crypto import
    await crypto.subtle.importKey(
      "spki",
      publicKeySpki as any,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
  } else if (kty === 3 && alg === -257) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!n || !e || !(n instanceof Uint8Array) || !(e instanceof Uint8Array)) {
      throw new Error("Invalid RSA key parameters: modulus n or exponent e missing");
    }
    let firstNonZero = 0;
    while (firstNonZero < n.length && n[firstNonZero] === 0) {
      firstNonZero++;
    }
    const nTrimmed = n.slice(firstNonZero);
    const modulusBits =
      nTrimmed.length > 0 ? (nTrimmed.length - 1) * 8 + (32 - Math.clz32(nTrimmed[0])) : 0;
    if (modulusBits < 2048 || !e.some((b) => b !== 0)) {
      throw new Error("Invalid RSA key strength: modulus must be >= 2048 bits");
    }
    const jwk = {
      kty: "RSA",
      n: bufferToBase64Url(nTrimmed),
      e: bufferToBase64Url(e),
      alg: "RS256",
      ext: true
    };
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      true,
      ["verify"]
    );
    const spkiBuffer = await crypto.subtle.exportKey("spki", cryptoKey);
    publicKeySpki = new Uint8Array(spkiBuffer);
  } else {
    throw new Error(`Unsupported COSE key algorithm: kty=${kty}, alg=${alg}`);
  }

  return {
    authData,
    rpIdHash,
    flags,
    counter,
    aaguid,
    credentialId,
    publicKeySpki,
    alg: Number(alg)
  };
}

export async function verifyAssertionSignature(params: {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
  publicKeySpki: Uint8Array;
  alg: number;
  expectedRpId: string;
}): Promise<boolean> {
  const { authenticatorData, clientDataJSON, signature, publicKeySpki, alg, expectedRpId } = params;

  if (authenticatorData.length < 37) {
    return false;
  }

  // 1. Verify rpIdHash
  const enc = new TextEncoder();
  const expectedRpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(expectedRpId))
  );
  const actualRpIdHash = authenticatorData.slice(0, 32);
  for (let i = 0; i < 32; i++) {
    if (expectedRpIdHash[i] !== actualRpIdHash[i]) {
      return false;
    }
  }

  // 2. Verify User Present (UP, bit 0) and User Verified (UV, bit 2) flags
  const flags = authenticatorData[32];
  if (!(flags & 0x01) || !(flags & 0x04)) {
    return false;
  }

  // 3. Construct signed data = authenticatorData || SHA-256(clientDataJSON)
  const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataJSON as any));
  const signedData = new Uint8Array(authenticatorData.length + clientHash.length);
  signedData.set(authenticatorData, 0);
  signedData.set(clientHash, authenticatorData.length);

  // 4. Verify cryptographic signature
  if (alg === -7) {
    // ES256
    let ieeeSig: Uint8Array;
    try {
      ieeeSig = derToP1363(signature);
    } catch {
      // If client already provided raw 64 bytes
      if (signature.length === 64) {
        ieeeSig = signature;
      } else {
        return false;
      }
    }

    const key = await crypto.subtle.importKey(
      "spki",
      publicKeySpki as any,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      ieeeSig as any,
      signedData as any
    );
  } else if (alg === -257) {
    // RS256
    const key = await crypto.subtle.importKey(
      "spki",
      publicKeySpki as any,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature as any,
      signedData as any
    );
  }

  return false;
}
