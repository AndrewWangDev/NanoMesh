// src/orchestration/dispatcher.ts
import { Env } from "../types";
import { estimateInputTokensFromTexts, inputTokenBudget } from "./subsistence";
import {
  DispatchedBrowserHandshakeMeta,
  extractHandoverBundleFromStepOutputs,
  serializeHandoverBundleToStepOutputs,
  sliceEnvelopeForNode
} from "./slicing";
import {
  computeDeterministicSignature,
  lookupDeterministicCache,
  storeDeterministicCache
} from "./signature";
import {
  ArtifactBundle,
  AssetDescriptor,
  CompletedBrowserNodeReceipt,
  InstantiatedDAG,
  InstantiatedDAGNode,
  MediaArtifact,
  ModelMetadata,
  NodeInputCoverage,
  NodeInputFact,
  NodeOutputFact,
  PerceptualCacheEntry,
  PerceptualTaskScope,
  UnifiedProtocolEnvelope
} from "./types";
import { signHeavyNodeToken, signJWT } from "../auth/jwt";
import { checkAndNotifyLowBalance } from "../api/notifications";
import {
  reservePhaseCredits,
  buildPublicSessionSnapshot,
  VerifyAssetAccessResult
} from "../api/session";

export interface ExecutionOptions {
  userId: string;
  sessionId?: string;
  hasPreDeducted?: boolean;
  preDeductedCredits?: number;
  startStepIndex?: number;
  injectedUpstreamText?: string;
  continuationHandshakeId?: string;
  completedBrowserNode?: CompletedBrowserNodeReceipt;
  billingPhaseLabel?: string;
  billingRunId?: string;
  allowStandbyFailover?: boolean;
  runId?: string;
  planHash?: string;
  stepOutputs?: Record<string, string>;
  initialGeneratedMedia?: MediaArtifact[];
  consumedAssetIds?: string[];
  initialPerceptualUpdates?: PerceptualCacheEntry[];
  verifyAssetAccess?: (asset: AssetDescriptor) => Promise<boolean | VerifyAssetAccessResult>;
  onRenewExecutionLock?: () => Promise<boolean>;
  onStepOutputsPersist?: (outputs: Record<string, string>) => Promise<void>;
  onIssueBrowserTailToken?: () => Promise<string>;
  onRegisterStagingAsset?: (info: {
    assetId: string;
    modality: "image" | "audio";
    mimeType: string;
    r2Key: string;
    fileSize?: number;
  }) => Promise<void>;
  onSettlePhaseBilling?: (params: {
    phase: string;
    actualCost: number;
    reservedCredits: number;
    detailLabel?: string;
  }) => Promise<"settled" | "pending" | "unconfirmed">;
  onSaveCloudTailResult?: (payload: {
    finalOutput: string;
    generatedMedia: MediaArtifact[];
    perceptualCacheUpdates: PerceptualCacheEntry[];
  }) => Promise<{ ok: boolean; tailResultHash?: string }>;
  onCompleteStateCommit?: (payload: {
    finalOutput: string;
    perceptualCacheUpdates: PerceptualCacheEntry[];
    generatedMedia: MediaArtifact[];
    dag: InstantiatedDAG;
  }) => Promise<any>;
  onMarkAwaitingCommit?: () => Promise<boolean>;
  onFinishWithoutCommit?: (params: {
    outcome: "FAILED" | "ABORTED";
    failureStatus?: number | null;
    failureCode?: string | null;
    failureMessage?: string | null;
  }) => Promise<void>;
  ctx?: ExecutionContext;
  clientCapabilities?: {
    webgpu_handover_v3?: boolean;
    browser_model_revision?: boolean;
  };
}

function triggerLowBalanceCheckAsync(env: Env, userId: string, ctx?: ExecutionContext) {
  if (!userId) return;
  const task = (async () => {
    try {
      const user = await env.DB.prepare("SELECT credits FROM users WHERE user_id = ?")
        .bind(userId)
        .first<{ credits: number }>();
      if (user && user.credits < 500) {
        await checkAndNotifyLowBalance(env, userId, user.credits);
      }
    } catch (err) {
      console.error("[LowBalanceCheck] Error during low balance notification check:", err);
    }
  })();
  if (ctx?.waitUntil) {
    ctx.waitUntil(task);
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 16384;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk as any);
  }
  return btoa(binary);
}

async function computeSha256Hex(data: string): Promise<string> {
  const msgUint8 = new TextEncoder().encode(data);
  const hashBuffer = await crypto.subtle.digest("SHA-256", msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function computeSha256BytesHex(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Bounded async worker pool to keep parallel R2 fetches and vision/audio invocations capped per session.
 */
async function runWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  onFailure: () => void
): Promise<R[]> {
  const cap = Math.max(1, Math.min(limit, items.length || 1));
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failed = false;
  let firstError: unknown;

  async function runWorker() {
    while (!failed && cursor < items.length) {
      const index = cursor++;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
          onFailure();
        }
      }
    }
  }

  await Promise.all(Array.from({ length: cap }, () => runWorker()));
  if (failed) throw firstError;
  return results;
}

function isPrivateIPv4Octets(o1: number, o2: number): boolean {
  if (o1 === 10 || o1 === 127 || (o1 === 169 && o2 === 254)) return true;
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  if (o1 === 192 && o2 === 168) return true;
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
  if (o1 === 0) return true;
  return false;
}

export function isSafeExternalUrl(urlStr: string, requireHttps: boolean = false): boolean {
  try {
    const parsed = new URL(urlStr);
    if (requireHttps) {
      if (parsed.protocol !== "https:") return false;
    } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }

    // Disallow embedded user credentials (e.g. http://user:pass@evil.com)
    if (parsed.username || parsed.password) return false;

    // Disallow dangerous internal service ports (SSH, SMTP, DNS, SMB, DBs)
    if (parsed.port) {
      const portNum = parseInt(parsed.port, 10);
      const forbiddenPorts = [
        21, 22, 23, 25, 53, 110, 143, 445, 1433, 1521, 3306, 5432, 6379, 27017
      ];
      if (forbiddenPorts.includes(portNum)) return false;
    }

    // Clean IPv6 host brackets and trailing DNS root dot (e.g. "[::1]" -> "::1", "localhost." -> "localhost")
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.+$/, "");
    if (!host) return false;

    // Loopback, all-interfaces, and unroutable addresses (IPv4 & IPv6)
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "::"
    )
      return false;
    if (host.endsWith(".local") || host.endsWith(".internal")) return false;

    // Wildcard dynamic DNS rebinding services commonly used to proxy to localhost/private IPs
    const WILDCARD_DNS_PATTERNS = [
      /\.nip\.io$/i,
      /\.sslip\.io$/i,
      /\.traefik\.me$/i,
      /\.localtest\.me$/i,
      /\.vcap\.me$/i,
      /\.lacolhost\.com$/i,
      /\.spoofed\.net$/i
    ];
    if (WILDCARD_DNS_PATTERNS.some((pat) => pat.test(host))) return false;

    // Block hosts that embed private IPs in dynamic DNS naming schemes (e.g., 127.0.0.1.x, 127-0-0-1.x, 10-0-0-1.x)
    // Note: Must require digits following the separator to avoid false-flagging legitimate domains (e.g., 10-ai.com, 0-shot.ai)
    if (
      /^(127[-.]\d+|10[-.]\d+|192[-.]168[-.]\d+|172[-.](1[6-9]|2[0-9]|3[01])[-.]\d+|169[-.]254[-.]\d+|0[-.]\d+)/i.test(
        host
      )
    ) {
      return false;
    }

    // IPv6 Private, Link-Local, Multicast, Transition & Reserved Ranges:
    // - fc00::/7 (Unique Local Address), fe80::/10 (Link-Local), ff00::/8 (Multicast)
    // - 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64), 2002::/16 (6to4), 2001::/32 (Teredo), 2001:db8::/32 (Docs), 100::/64 (Discard)
    if (host.includes(":")) {
      if (
        /^f[cd][0-9a-f]{2}:/i.test(host) ||
        /^fe[89ab][0-9a-f]:/i.test(host) ||
        /^ff[0-9a-f]{2}:/i.test(host) ||
        /^64:ff9b(?::1)?:/i.test(host) ||
        /^2002:/i.test(host) ||
        /^2001:(?:0{1,4}(?=:|$)|:)/i.test(host) ||
        /^2001:0?db8:/i.test(host) ||
        /^(?:0{1,4}:)*100::/i.test(host)
      ) {
        return false;
      }
      // IPv4-compatible IPv6 (::127.0.0.1 or ::7f00:1)
      if (/^::(?!ffff:)/i.test(host) && host !== "::" && host !== "::1") {
        const compat = host.slice(2);
        const dotCompat = compat.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
        if (dotCompat) {
          if (isPrivateIPv4Octets(parseInt(dotCompat[1], 10), parseInt(dotCompat[2], 10))) {
            return false;
          }
        } else {
          const hexCompat = compat.split(":");
          if (hexCompat.length === 2 && hexCompat.every((p) => /^[0-9a-f]{1,4}$/i.test(p))) {
            const hi = parseInt(hexCompat[0], 16);
            if (isPrivateIPv4Octets((hi >> 8) & 0xff, hi & 0xff)) return false;
          }
        }
      }
    }

    // IPv4-Mapped IPv6 (e.g. ::ffff:127.0.0.1 or WHATWG hex format ::ffff:7f00:1)
    if (host.startsWith("::ffff:")) {
      const remainder = host.slice(7);
      const dotMatch = remainder.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
      if (dotMatch) {
        if (isPrivateIPv4Octets(parseInt(dotMatch[1], 10), parseInt(dotMatch[2], 10))) return false;
      } else {
        const hexParts = remainder.split(":");
        if (hexParts.length === 2) {
          const hi = parseInt(hexParts[0], 16);
          const o1 = (hi >> 8) & 0xff;
          const o2 = hi & 0xff;
          if (isPrivateIPv4Octets(o1, o2)) return false;
        } else {
          return false;
        }
      }
    }

    // IPv4 Private & Link-Local Ranges:
    const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (ip) {
      const [o1, o2] = [parseInt(ip[1], 10), parseInt(ip[2], 10)];
      if (isPrivateIPv4Octets(o1, o2)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const MAX_GENERATED_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_JSON_BYTES = Math.ceil((MAX_GENERATED_IMAGE_BYTES * 4) / 3) + 64 * 1024;
const IMAGE_RESPONSE_TIMEOUT_MS = 45_000;
const IMAGE_CANDIDATE_TIMEOUT_MS = 90_000;

function getSupportedImageFormat(buffer: ArrayBuffer, maxBytes = MAX_GENERATED_IMAGE_BYTES) {
  const len = buffer.byteLength;
  if (len === 0 || len > maxBytes) {
    throw new Error(`解码后图像大小异常 (${len} bytes)`);
  }
  const view = new DataView(buffer);
  if (
    len >= 45 &&
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    view.getUint32(12) === 0x49484452 && // IHDR
    view.getUint32(16) > 0 &&
    view.getUint32(20) > 0
  ) {
    let hasImageData = false;
    for (let offset = 33; offset <= len - 12;) {
      const length = view.getUint32(offset);
      const type = view.getUint32(offset + 4);
      const next = offset + length + 12;
      if (next > len) break;
      if (type === 0x49444154 && length > 0) hasImageData = true; // IDAT
      if (type === 0x49454e44) {
        // IEND
        if (hasImageData && length === 0 && next === len) {
          return { mimeType: "image/png", extension: "png" };
        }
        break;
      }
      offset = next;
    }
  }
  if (
    len >= 10 &&
    view.getUint16(0) === 0xffd8 &&
    view.getUint8(2) === 0xff &&
    view.getUint16(len - 2) === 0xffd9
  ) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (
    len >= 20 &&
    view.getUint32(0) === 0x47494638 &&
    (view.getUint16(4) === 0x3761 || view.getUint16(4) === 0x3961) &&
    view.getUint8(len - 1) === 0x3b
  ) {
    return { mimeType: "image/gif", extension: "gif" };
  }
  if (
    len >= 21 &&
    view.getUint32(0) === 0x52494646 &&
    view.getUint32(4, true) === len - 8 &&
    view.getUint32(8) === 0x57454250 &&
    [0x56503820, 0x5650384c, 0x56503858].includes(view.getUint32(12)) &&
    view.getUint32(16, true) <= len - 20
  ) {
    return { mimeType: "image/webp", extension: "webp" };
  }
  throw new Error("图像格式无效或数据截断 (PNG/JPEG/GIF/WebP)");
}

export function assertSupportedImageBuffer(
  buffer: ArrayBuffer,
  maxBytes = MAX_GENERATED_IMAGE_BYTES
): ArrayBuffer {
  getSupportedImageFormat(buffer, maxBytes);
  return buffer;
}

export function decodeBase64ImageWithGuard(
  b64Str: string,
  maxDecodedBytes = MAX_GENERATED_IMAGE_BYTES
): ArrayBuffer {
  if (typeof b64Str !== "string" || !b64Str.trim()) {
    throw new Error("空或非法的图像 Base64 数据");
  }
  const cleanB64 = b64Str.includes("base64,") ? b64Str.split("base64,")[1].trim() : b64Str.trim();
  const maxB64Len = Math.ceil((maxDecodedBytes * 4) / 3) + 64;
  if (cleanB64.length > maxB64Len) {
    throw new Error(`图像 Base64 数据体积超出 ${Math.round(maxDecodedBytes / 1048576)}MB 安全上限`);
  }

  let binStr: string;
  try {
    binStr = atob(cleanB64);
  } catch {
    throw new Error("图像 Base64 解码失败：格式损坏");
  }

  const len = binStr.length;
  if (len === 0 || len > maxDecodedBytes) {
    throw new Error(`解码后图像大小异常 (${len} bytes)`);
  }

  const u8 = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    u8[i] = binStr.charCodeAt(i);
  }

  return assertSupportedImageBuffer(u8.buffer as ArrayBuffer, maxDecodedBytes);
}

function producesImage(model: ModelMetadata): boolean {
  return (
    model.out_modalities?.includes("image") ||
    (!model.endpoint?.startsWith("http") && model.endpoint?.includes("flux")) ||
    false
  );
}

function discardImageResponse(result: unknown): void {
  const body = result instanceof Response ? result.body : result;
  if (body instanceof ReadableStream && !body.locked) {
    void body.cancel().catch(() => {});
  }
}

interface ImageResponseReader {
  request<T>(fetchResponse: (signal: AbortSignal) => Promise<T>): Promise<T>;
  read(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<ArrayBuffer>;
}

async function executeImageCandidate(
  parentSignal: AbortSignal,
  load: (reader: ImageResponseReader) => Promise<ArrayBuffer>,
  publish: (image: ArrayBuffer, assertCandidateRunning: () => void) => Promise<string>
): Promise<string> {
  parentSignal.throwIfAborted();
  const candidate = new AbortController();
  const { signal } = candidate;
  const deadline = Date.now() + IMAGE_CANDIDATE_TIMEOUT_MS;
  const totalTimeout = new Error("图像候选超过 90 秒总时限");
  const abortCandidate = () => candidate.abort(parentSignal.reason);
  parentSignal.addEventListener("abort", abortCandidate, { once: true });
  const totalTimer = setTimeout(() => candidate.abort(totalTimeout), IMAGE_CANDIDATE_TIMEOUT_MS);
  const assertCandidateRunning = () => {
    if (Date.now() >= deadline) candidate.abort(totalTimeout);
    signal.throwIfAborted();
  };

  async function waitFor<T>(
    operation: () => Promise<T>,
    timeoutMessage?: string,
    discard?: (result: T) => void
  ): Promise<T> {
    assertCandidateRunning();
    const timer = timeoutMessage
      ? setTimeout(() => candidate.abort(new Error(timeoutMessage)), IMAGE_RESPONSE_TIMEOUT_MS)
      : undefined;
    let onAbort: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([
        interrupted,
        Promise.resolve()
          .then(() => {
            signal.throwIfAborted();
            return operation();
          })
          .then((result) => {
            if (Date.now() >= deadline) candidate.abort(totalTimeout);
            if (signal.aborted) discard?.(result);
            signal.throwIfAborted();
            return result;
          })
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async function read(
    body: ReadableStream<Uint8Array> | null,
    maxBytes: number
  ): Promise<ArrayBuffer> {
    if (!body) throw new Error("图像响应缺少正文");
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let done = false;
    try {
      while (!done) {
        const result = await waitFor(() => reader.read(), "图像响应正文连续 45 秒未收到数据");
        if (result.done) {
          done = true;
          break;
        }
        if (!result.value?.byteLength) continue;
        size += result.value.byteLength;
        if (size > maxBytes) throw new Error(`图像响应正文超过 ${maxBytes} 字节上限`);
        chunks.push(result.value);
      }
    } finally {
      if (!done) void reader.cancel(signal.reason).catch(() => {});
      reader.releaseLock();
    }
    const buffer = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      buffer.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return buffer.buffer;
  }

  try {
    const buffer = await load({
      request: (fetchResponse) =>
        waitFor(() => fetchResponse(signal), "图像接口 45 秒内未响应", discardImageResponse),
      read
    });
    assertCandidateRunning();
    return await waitFor(() => publish(buffer, assertCandidateRunning));
  } finally {
    clearTimeout(totalTimer);
    parentSignal.removeEventListener("abort", abortCandidate);
  }
}

export function normalizeGoogleAiEndpoint(
  endpoint: string,
  modelId: string,
  isStream: boolean
): string {
  const url = new URL(endpoint.trim());
  const action = isStream ? "streamGenerateContent" : "generateContent";
  let cleanPath = url.pathname.replace(/\/+$/, "");
  cleanPath = cleanPath.replace(/:(?:streamGenerateContent|generateContent)$/i, "");
  url.searchParams.delete("alt");
  if (/\/models$/i.test(cleanPath)) {
    cleanPath = `${cleanPath}/${encodeURIComponent(modelId)}:${action}`;
  } else {
    cleanPath = `${cleanPath}:${action}`;
  }
  url.pathname = cleanPath;
  if (isStream) {
    url.searchParams.set("alt", "sse");
  }
  return url.toString();
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string> {
  const declaredLen = Number(response.headers?.get?.("content-length") || "0");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {}
    throw new Error(`上游响应体超过 ${maxBytes} 字节安全上限`);
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength > maxBytes) {
      throw new Error(`上游响应体超过 ${maxBytes} 字节安全上限`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await callWithTimeout(() => reader.read(), 45000, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new Error(`上游响应体超过 ${maxBytes} 字节安全上限`);
      }
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export function extractCloudGeneratedImageFromJson(json: any): {
  base64?: string;
  imageUrl?: string;
  diagnosticError?: string;
} {
  const entry = json?.data?.[0];
  if (typeof entry?.b64_json === "string" && entry.b64_json.trim()) {
    return { base64: entry.b64_json };
  }

  let fallbackInlineBase64: string | undefined;
  const candidates = Array.isArray(json?.candidates) ? json.candidates : [];
  for (const cand of candidates) {
    const parts = cand?.content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data;
      const data = typeof inline?.data === "string" ? inline.data.trim() : "";
      if (!data) continue;
      const mime = String(inline?.mimeType || inline?.mime_type || "").toLowerCase();
      if (mime.startsWith("image/")) {
        return { base64: data };
      }
      if (!mime && !fallbackInlineBase64) {
        fallbackInlineBase64 = data;
      }
    }
  }
  if (fallbackInlineBase64) {
    return { base64: fallbackInlineBase64 };
  }

  if (typeof entry?.url === "string" && entry.url.trim()) {
    return { imageUrl: entry.url };
  }

  const blockReason = json?.promptFeedback?.blockReason || json?.prompt_feedback?.block_reason;
  const finishReason = candidates[0]?.finishReason || candidates[0]?.finish_reason;
  if (blockReason) {
    return { diagnosticError: `图像生成被上游安全策略拦截 (blockReason=${blockReason})` };
  }
  if (finishReason && String(finishReason).toUpperCase() !== "STOP") {
    return { diagnosticError: `图像接口未返回图片 (finishReason=${finishReason})` };
  }
  return { diagnosticError: "图像接口未返回图片" };
}

async function readCloudGeneratedImage(
  reader: ImageResponseReader,
  targetUrl: string,
  init: RequestInit,
  requireHttps: boolean
): Promise<ArrayBuffer> {
  const response = await reader.request((signal) =>
    fetch(targetUrl, { ...init, signal, redirect: "manual" })
  );
  if (!response.ok) {
    discardImageResponse(response);
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`[SECURITY_REJECTED] 算力终端禁止 HTTP 重定向 (Status ${response.status})`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`[SECURITY_REJECTED] 算力网关鉴权拒绝 (HTTP ${response.status})`);
    }
    throw new Error(`图像接口请求失败 (HTTP ${response.status})`);
  }

  const json = JSON.parse(
    new TextDecoder().decode(await reader.read(response.body, MAX_IMAGE_JSON_BYTES))
  );
  const extracted = extractCloudGeneratedImageFromJson(json);
  if (extracted.base64) return decodeBase64ImageWithGuard(extracted.base64);

  const imageUrl = extracted.imageUrl;
  if (!imageUrl) throw new Error(extracted.diagnosticError || "图像接口未返回图片");
  if (typeof imageUrl !== "string" || !isSafeExternalUrl(imageUrl, requireHttps)) {
    throw new Error("图像接口返回了不安全的图片地址");
  }
  const { port } = new URL(imageUrl);
  if (port && port !== "443" && (requireHttps || port !== "80")) {
    throw new Error("图像接口返回了不允许的图片端口");
  }
  const image = await reader.request((signal) => fetch(imageUrl, { signal, redirect: "manual" }));
  if (!image.ok) {
    discardImageResponse(image);
    if (image.status >= 300 && image.status < 400) {
      throw new Error(`图片地址禁止 HTTP 重定向 (Status ${image.status})`);
    }
    throw new Error(`读取图片失败 (HTTP ${image.status})`);
  }
  if (Number(image.headers.get("content-length")) > MAX_GENERATED_IMAGE_BYTES) {
    discardImageResponse(image);
    throw new Error("图像响应声明的图片大小超过 15 MiB");
  }
  return reader.read(image.body, MAX_GENERATED_IMAGE_BYTES);
}

async function readEdgeGeneratedImage(
  reader: ImageResponseReader,
  request: () => Promise<unknown>
): Promise<ArrayBuffer> {
  const image = await reader.request(request);
  if (image instanceof Response) {
    if (!image.ok) {
      discardImageResponse(image);
      throw new Error(`Workers AI 图像接口请求失败 (HTTP ${image.status})`);
    }
    return reader.read(image.body, MAX_GENERATED_IMAGE_BYTES);
  }
  if (image instanceof ReadableStream) return reader.read(image, MAX_GENERATED_IMAGE_BYTES);
  if (image instanceof ArrayBuffer) return image;
  if (image instanceof Uint8Array && image.byteLength <= MAX_GENERATED_IMAGE_BYTES) {
    return new Uint8Array(image).buffer;
  }
  if (image && typeof image === "object" && "image" in image && typeof image.image === "string") {
    return decodeBase64ImageWithGuard(image.image);
  }
  throw new Error("Workers AI 图像接口未返回有效图片或大小超限");
}

// Only match explicit internal system meta-leakage template lines (bracketed markers or internal directives),
// preserving normal business headings such as "## 输出语言选择" or "### 规则说明".
const LLM_META_MARKER_RE =
  /^(?:【(?:铁律|输出语言|内容详略|系统守则|指令规则|全局预设|规则说明|交付铁律)】|系统执行指示（仅供内部遵从|Ironclad Rule\s*[:：])/i;

export function sanitizeLLMOutput(text: string): string {
  if (!text) return "";
  // Strictly O(N) line-by-line scan avoids quadratic regex backtracking on pathological \n / * inputs
  let pos = text.indexOf("\n");
  while (pos !== -1) {
    let p = pos + 1;
    while (p < text.length) {
      const ch = text.charCodeAt(p);
      // '#', '*', ' ', '-'
      if (ch === 35 || ch === 42 || ch === 32 || ch === 45) {
        p++;
      } else {
        break;
      }
    }
    if (p < text.length && LLM_META_MARKER_RE.test(text.slice(p, p + 32))) {
      return text.slice(0, pos).trim();
    }
    pos = text.indexOf("\n", pos + 1);
  }
  return text.trim();
}

function buildConstraintDirective(targetLang?: string, outputStyle?: string): string {
  const lang =
    targetLang === "zh"
      ? "始终使用规范清晰的中文回复。"
      : targetLang === "en"
        ? "Always reply in fluent, natural English."
        : "若用户指定了特定语言（如英文、中文等），必须严格使用该语言回复；未指定时与用户指令保持一致。";

  const style =
    outputStyle === "detailed"
      ? "深入详尽分析，层级清晰。"
      : outputStyle === "creative"
        ? "富有创意与启发性。"
        : "简洁精炼，直击重点。";

  return `\n\n系统执行指示（仅供内部遵从，绝对禁止在回答末尾复述本条或打印为小标题）：\n- 语言偏好：${lang}\n- 详略偏好：${style}\n- 直接输出最终业务成果，严禁在正文附带规则声明、策略说明或思考自白。`;
}

/**
 * Heuristic head-and-tail context window compaction.
 * Uses native String.prototype.slice() to preserve head intent (30%) and trailing conclusions (70%).
 * Fast constant-time operation with zero AST parsing and zero regex backtracking.
 */
export function applyAttentionSinkCompaction(text: string, maxChars: number = 1600): string {
  if (!text || text.length <= maxChars) return text || "";
  let headLen = Math.floor(maxChars * 0.3); // Allocate 30% of character budget to preserve head intent
  let tailLen = Math.floor(maxChars * 0.7); // Allocate 70% of character budget to preserve trailing conclusions

  // Surrogate guard: prevent truncating within a UTF-16 high surrogate (0xD800-0xDBFF)
  if (headLen > 0 && headLen < text.length) {
    const code = text.charCodeAt(headLen - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      headLen -= 1;
    }
  }

  // Surrogate guard: prevent slicing within a UTF-16 low surrogate (0xDC00-0xDFFF)
  if (tailLen > 0 && tailLen < text.length) {
    const tailStart = text.length - tailLen;
    const code = text.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) {
      tailLen -= 1;
    }
  }

  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(-tailLen) : "";
  const omitted = text.length - headLen - tailLen;
  return `${head}\n\n[=== 平台协同优化：中间过程性细节共 ${omitted} 字已智能折叠，核心前提与最终事实完整保留 ===]\n\n${tail}`;
}

function truncateShortFilename(name?: string, maxLen: number = 80): string | undefined {
  if (!name || typeof name !== "string") return undefined;
  const cleaned = name.trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= maxLen) return cleaned;
  const dotIdx = cleaned.lastIndexOf(".");
  if (dotIdx > 0 && cleaned.length - dotIdx <= 12) {
    const ext = cleaned.slice(dotIdx);
    const baseBudget = Math.max(1, maxLen - ext.length - 1);
    return `${cleaned.slice(0, baseBudget)}…${ext}`;
  }
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function computeAttentionSinkRanges(
  text: string,
  maxChars: number = 1600
): Array<[number, number]> {
  if (!text) return [];
  if (text.length <= maxChars) return [[0, text.length]];
  let headLen = Math.floor(maxChars * 0.3);
  let tailLen = Math.floor(maxChars * 0.7);
  if (headLen > 0 && headLen < text.length) {
    const code = text.charCodeAt(headLen - 1);
    if (code >= 0xd800 && code <= 0xdbff) headLen -= 1;
  }
  if (tailLen > 0 && tailLen < text.length) {
    const tailStart = text.length - tailLen;
    const code = text.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) tailLen -= 1;
  }
  const ranges: Array<[number, number]> = [];
  if (headLen > 0) ranges.push([0, headLen]);
  if (tailLen > 0) ranges.push([text.length - tailLen, text.length]);
  return ranges;
}

const foldNotice =
  "[...前序冗余历史上下文已自动滑窗折叠，保留核心提炼实体与当轮最高优先级指令...]\n";
function computeContextWindowKeptRange(
  systemPrompt: string,
  promptContent: string,
  contextWindow: number = 4096,
  reserveOutputTokens: number = 1024
): [number, number] {
  if (!promptContent) return [0, 0];
  const limit = inputTokenBudget(contextWindow, reserveOutputTokens);
  if (estimateInputTokensFromTexts([systemPrompt, promptContent]) <= limit)
    return [0, promptContent.length];
  if (estimateInputTokensFromTexts([systemPrompt, foldNotice]) >= limit)
    throw new Error("模型上下文不足，无法容纳系统提示词");
  let lo = 0,
    hi = promptContent.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (estimateInputTokensFromTexts([systemPrompt, foldNotice, promptContent.slice(mid)]) <= limit)
      hi = mid;
    else lo = mid + 1;
  }
  if (/[\uDC00-\uDFFF]/.test(promptContent.charAt(lo))) lo++;
  return [lo, promptContent.length];
}

function evaluateSpanCoverage(
  span: [number, number],
  keptRanges: Array<[number, number]>
): NodeInputCoverage | null {
  const spanLen = span[1] - span[0];
  if (spanLen <= 0) return null;
  let overlap = 0;
  for (const [rStart, rEnd] of keptRanges) {
    const start = Math.max(span[0], rStart);
    const end = Math.min(span[1], rEnd);
    if (end > start) overlap += end - start;
  }
  if (overlap <= 0) return null;
  return overlap >= spanLen ? "full" : "partial";
}

function mergeCoverage(
  a?: NodeInputCoverage,
  b?: NodeInputCoverage
): NodeInputCoverage | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a === "full" && b === "full") return "full";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "partial";
}

function dedupeNodeInputFacts(facts: NodeInputFact[]): NodeInputFact[] {
  const rank: Record<NodeInputCoverage, number> = { full: 3, partial: 2, unknown: 1 };
  const map = new Map<string, NodeInputFact>();
  for (const raw of facts) {
    if (!raw || !raw.source_node_id || !raw.kind) continue;
    const isTextualNonAsset =
      raw.kind === "user_prompt" || raw.kind === "upstream_text" || raw.kind === "history_context";
    const assetId = isTextualNonAsset ? undefined : raw.asset_id || undefined;
    const filename = isTextualNonAsset ? undefined : truncateShortFilename(raw.filename);
    const key = `${raw.source_node_id}\0${raw.kind}\0${assetId || ""}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        source_node_id: raw.source_node_id,
        kind: raw.kind,
        ...(assetId ? { asset_id: assetId } : {}),
        ...(filename ? { filename } : {}),
        ...(raw.modality ? { modality: raw.modality } : {}),
        ...(raw.coverage ? { coverage: raw.coverage } : {})
      });
    } else {
      if (!existing.filename && filename) existing.filename = filename;
      if (!existing.modality && raw.modality) existing.modality = raw.modality;
      if (raw.coverage && (!existing.coverage || rank[raw.coverage] > rank[existing.coverage])) {
        existing.coverage = raw.coverage;
      }
    }
  }
  return Array.from(map.values());
}

function dedupeNodeOutputFacts(facts: NodeOutputFact[]): NodeOutputFact[] {
  const map = new Map<string, NodeOutputFact>();
  for (const raw of facts) {
    if (!raw || !raw.kind) continue;
    const isText = raw.kind === "text";
    const assetId = isText ? undefined : raw.asset_id || undefined;
    const filename = isText ? undefined : truncateShortFilename(raw.filename);
    const key = `${raw.producer_node_id || ""}\0${raw.kind}\0${assetId || ""}`;
    if (!map.has(key)) {
      map.set(key, {
        ...(raw.producer_node_id ? { producer_node_id: raw.producer_node_id } : {}),
        kind: raw.kind,
        ...(assetId ? { asset_id: assetId } : {}),
        ...(filename ? { filename } : {}),
        ...(raw.modality ? { modality: raw.modality } : {}),
        ...(raw.status ? { status: raw.status } : {}),
        ...(raw.cache_source ? { cache_source: raw.cache_source } : {})
      });
    }
  }
  return Array.from(map.values());
}

function resolveAssetInputOrigin(
  asset: AssetDescriptor,
  currentRoundGeneratedMap: Map<string, MediaArtifact>,
  roundIndex: number
): { source_node_id: string; kind: "raw_media" | "generated_media" | "document_text" } {
  const currentGen = currentRoundGeneratedMap.get(asset.asset_id);
  if (currentGen) {
    return {
      source_node_id: asset.producer_node_id || currentGen.producer_node_id || "unknown",
      kind: "generated_media"
    };
  }
  if (asset.origin === "generated") {
    return { source_node_id: "__HISTORY__", kind: "generated_media" };
  }
  const isHistorical =
    asset.is_new === false ||
    !!asset.introduced_commit_id ||
    (typeof asset.introduced_round === "number" &&
      asset.introduced_round < Math.max(1, roundIndex || 1));
  const source_node_id = isHistorical ? "__HISTORY__" : "__ORIGIN__";
  const kind =
    asset.modality === "text_doc" || asset.modality === "text" ? "document_text" : "raw_media";
  return { source_node_id, kind };
}

/**
 * Sanitizes output returned from client-side WebGPU execution before injecting downstream.
 * Strips special tokens (<|im_start|>, <|im_end|>, etc.) and system prompt override attempts.
 */
export function sanitizeClientStepOutput(text: string): string {
  if (!text) return "";
  let cleaned = text;
  // 1. Fixed-point strip special token boundaries (defeats nested tag constructions like <|<|im_start|>im_start|>)
  for (let pass = 0; pass < 16; pass++) {
    const prev = cleaned;
    cleaned = cleaned.replace(
      /<\|(?:im_start|im_end|endoftext|end|system|user|assistant|start_header_id|end_header_id|eot_id)\|>/gi,
      ""
    );
    cleaned = cleaned.replace(/<(?:start|end)_of_turn>/gi, "");
    cleaned = cleaned.replace(/\[\/?INST\]/gi, "");
    if (cleaned === prev) break;
  }
  // 2. Strip standard LLM trailing rules / confessions via sanitizeLLMOutput
  cleaned = sanitizeLLMOutput(cleaned);
  return cleaned;
}

export interface DownstreamPromptParts {
  systemPrompt: string;
  initialUserDirective: string;
  sanitizedIntermediateOutput: string;
  currentTaskDirective: string;
  flatPromptContent: string;
  attachedDocsContent?: string;
  refinementBackground?: string;
  imageB64?: string;
  imageMimeType?: string;
  extraImages?: Array<{ b64: string; mimeType: string }>;
  audioB64?: string;
  audioMimeType?: string;
  mediaFromUpstreamGeneration?: boolean;
}

function getAudioFormatFromMime(mimeType?: string): "wav" | "mp3" {
  const lower = String(mimeType || "").toLowerCase();
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  return "wav";
}

function stripDataUrlPrefix(raw: string): string {
  return raw.includes("base64,") ? raw.split("base64,")[1] : raw;
}

/**
 * Blast Radius Aware Prompt Assembler:
 * - Browser (Level 0) & Workers AI (Level 1): Flat single-user-message prompt assembly with lightweight section labels and constraint directive.
 * - Heavy VPS / External API (Level 2A): Native Roles structured physical tokenizer boundary isolation!
 */
export function buildDownstreamMessages(
  parts: DownstreamPromptParts,
  target: ModelMetadata
): {
  openaiMessages: Array<{ role: string; content: any }>;
  geminiContents: Array<{ role: string; parts: Array<any> }>;
} {
  const isHeavy = target.inference_target === "heavy";
  const hasUpstream =
    !!parts.sanitizedIntermediateOutput && parts.sanitizedIntermediateOutput.trim().length > 0;

  const allImages: Array<{ b64: string; mimeType: string }> = [];
  if (parts.imageB64) {
    allImages.push({ b64: parts.imageB64, mimeType: parts.imageMimeType || "image/jpeg" });
  }
  if (Array.isArray(parts.extraImages)) {
    for (const img of parts.extraImages) {
      if (img?.b64) allImages.push({ b64: img.b64, mimeType: img.mimeType || "image/jpeg" });
    }
  }

  const openaiMediaParts: any[] = allImages.map((img) => ({
    type: "image_url",
    image_url: { url: img.b64 }
  }));
  const geminiMediaParts: any[] = allImages.map((img) => ({
    inlineData: {
      mimeType: img.mimeType,
      data: stripDataUrlPrefix(img.b64)
    }
  }));

  if (parts.audioB64) {
    const audioClean = stripDataUrlPrefix(parts.audioB64);
    openaiMediaParts.push({
      type: "input_audio",
      input_audio: {
        data: audioClean,
        format: getAudioFormatFromMime(parts.audioMimeType)
      }
    });
    geminiMediaParts.push({
      inlineData: {
        mimeType: parts.audioMimeType || "audio/wav",
        data: audioClean
      }
    });
  }

  if (isHeavy && hasUpstream) {
    const bgBlock =
      parts.refinementBackground &&
      !parts.sanitizedIntermediateOutput.includes(parts.refinementBackground)
        ? `【跨轮/跨分支历史背景补充】\n${parts.refinementBackground}`
        : "";
    const userPromptWithDocs = [
      parts.initialUserDirective || "请处理以下输入材料",
      parts.attachedDocsContent,
      bgBlock
    ]
      .filter(Boolean)
      .join("\n\n");

    const currentTurnText = parts.currentTaskDirective || "请基于前置产出完成当前岗位的执行任务";
    const attachToCurrentTurn = !!parts.mediaFromUpstreamGeneration && openaiMediaParts.length > 0;

    const userContentOpenAI =
      !attachToCurrentTurn && openaiMediaParts.length > 0
        ? [{ type: "text", text: userPromptWithDocs }, ...openaiMediaParts]
        : userPromptWithDocs;
    const currentContentOpenAI =
      attachToCurrentTurn && openaiMediaParts.length > 0
        ? [{ type: "text", text: currentTurnText }, ...openaiMediaParts]
        : currentTurnText;

    const userGeminiParts: any[] = [{ text: userPromptWithDocs }];
    if (!attachToCurrentTurn) userGeminiParts.push(...geminiMediaParts);

    const currentGeminiParts: any[] = [{ text: currentTurnText }];
    if (attachToCurrentTurn) currentGeminiParts.push(...geminiMediaParts);

    return {
      openaiMessages: [
        { role: "system", content: parts.systemPrompt },
        { role: "user", content: userContentOpenAI },
        { role: "assistant", content: parts.sanitizedIntermediateOutput },
        { role: "user", content: currentContentOpenAI }
      ],
      geminiContents: [
        { role: "user", parts: userGeminiParts },
        { role: "model", parts: [{ text: parts.sanitizedIntermediateOutput }] },
        { role: "user", parts: currentGeminiParts }
      ]
    };
  }

  const flatUserContentOpenAI =
    openaiMediaParts.length > 0
      ? [{ type: "text", text: parts.flatPromptContent }, ...openaiMediaParts]
      : parts.flatPromptContent;

  const flatGeminiParts: any[] = [{ text: parts.flatPromptContent }, ...geminiMediaParts];

  return {
    openaiMessages: [
      { role: "system", content: parts.systemPrompt },
      { role: "user", content: flatUserContentOpenAI }
    ],
    geminiContents: [{ role: "user", parts: flatGeminiParts }]
  };
}

/**
 * Hard sliding window context guard:
 * Prevents input prompts from exhausting the physical context window of the target model (e.g. 4096 tokens for 8B models).
 * Operates on promptContent by preserving system directives and user's current-round highest priority commands,
 * while truncating earlier historical context / redundant upstream notes from the head if necessary.
 */
export function applyContextWindowGuard(
  systemPrompt: string,
  promptContent: string,
  contextWindow: number = 4096,
  reserveOutputTokens: number = 1024
): { systemPrompt: string; promptContent: string } {
  const [start] = computeContextWindowKeptRange(
    systemPrompt,
    promptContent,
    contextWindow,
    reserveOutputTokens
  );
  return {
    systemPrompt,
    promptContent: start ? foldNotice + promptContent.slice(start) : promptContent
  };
}

/**
 * Universal authentication header builder for disparate node providers:
 * - 'none': Local / Edge serverless (no special credentials)
 * - 'bearer_static': Google AI Studio Key / OpenAI API Key (Authorization: Bearer & x-goog-api-key)
 * - 'jwt_ephemeral': Private VPS / llama-server gateway with anti-tamper SHA-256 body digest & anti-replay jti
 */
export async function buildAuthHeaders(
  model: ModelMetadata,
  env: Env,
  requestBodyStr: string,
  context: {
    userId?: string;
    sessionId?: string;
    envelopeId?: string;
    roleId?: string;
  }
): Promise<Record<string, string>> {
  const authMode =
    model.auth_mode || (model.endpoint.startsWith("http") ? "jwt_ephemeral" : "none");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "NanoMesh-Edge-Dispatcher/1.0"
  };

  if (authMode === "none") {
    return headers;
  }

  if (authMode === "bearer_static") {
    const token = model.auth_secret || "";
    if (token) {
      if (model.api_format === "google_ai") {
        headers["x-goog-api-key"] = token;
      } else {
        headers["Authorization"] = `Bearer ${token}`;
      }
    }
    return headers;
  }

  if (authMode === "jwt_ephemeral") {
    // Strictly disallow fallback to JWT_SECRET to maintain cryptographic trust boundary isolation between the edge control plane and external compute nodes
    const heavySecret = model.auth_secret || env.HEAVY_JWT_SECRET;
    if (!heavySecret) {
      throw new Error(
        `[SECURITY_REJECTED] 算力节点【${model.display_name}】需要 jwt_ephemeral 鉴权，但节点未配置 auth_secret 且未配置系统全局 HEAVY_JWT_SECRET。禁止回退使用系统核心密钥！`
      );
    }
    const bodyDigest = await computeSha256Hex(requestBodyStr);
    const heavyToken = await signHeavyNodeToken(
      {
        sub: context.userId || "anonymous",
        sid: context.sessionId || "session",
        eid: context.envelopeId || "envelope",
        rid: context.roleId || "role",
        mid: model.model_id,
        bdg: bodyDigest
      },
      heavySecret
    );
    headers["Authorization"] = `Bearer ${heavyToken}`;
    return headers;
  }

  return headers;
}

function extractChunkText(it: any): string {
  if (!it || typeof it !== "object") return "";

  // 1. OpenAI-compatible delta format (Workers AI LLaMA 3.2 emits delta.content)
  if (Array.isArray(it.choices) && it.choices.length > 0) {
    const delta = it.choices[0]?.delta;
    if (delta && delta.content !== undefined && delta.content !== null) {
      return String(delta.content);
    }
  }

  // 2. Google Gemini API format: candidates[0].content.parts[0].text
  if (Array.isArray(it.candidates) && it.candidates.length > 0) {
    const parts = it.candidates[0]?.content?.parts;
    if (Array.isArray(parts) && parts.length > 0) {
      const text = parts.map((p: any) => p?.text || "").join("");
      if (text) {
        return text;
      }
    }
  }

  // 3. Cloudflare top-level response field (may be string or integer/number, e.g. {"response": 20})
  if (it.response !== undefined && it.response !== null) {
    return String(it.response);
  }

  // 4. Caption field
  if (it.caption !== undefined && it.caption !== null) {
    return String(it.caption);
  }

  // 5. Answer field
  if (it.answer !== undefined && it.answer !== null) {
    return String(it.answer);
  }

  return "";
}

interface StreamParseOptions {
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  maxTotalMs?: number;
}

async function readStreamChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  totalDeadlineMs: number,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const remainingTotal = totalDeadlineMs - Date.now();
  if (remainingTotal <= 0) {
    await reader.cancel().catch(() => {});
    throw new Error(`Stream exceeded max total timeout`);
  }
  const waitMs = Math.min(idleTimeoutMs, remainingTotal);
  return await callWithTimeout(() => reader.read(), waitMs, signal);
}

async function parseAIResponse(
  aiRes: any,
  onChunk?: (chunk: string) => void,
  streamOptions?: StreamParseOptions
): Promise<string> {
  if (!aiRes) return "";
  if (typeof aiRes === "string") return sanitizeLLMOutput(aiRes);
  if (
    aiRes.description !== undefined &&
    aiRes.description !== null &&
    String(aiRes.description).trim()
  ) {
    return sanitizeLLMOutput(String(aiRes.description));
  }
  if (aiRes.response !== undefined && aiRes.response !== null && String(aiRes.response).trim()) {
    return sanitizeLLMOutput(String(aiRes.response));
  }
  if (aiRes.answer !== undefined && aiRes.answer !== null && String(aiRes.answer).trim()) {
    return sanitizeLLMOutput(String(aiRes.answer));
  }
  if (aiRes.caption !== undefined && aiRes.caption !== null && String(aiRes.caption).trim()) {
    return sanitizeLLMOutput(String(aiRes.caption));
  }
  if (Array.isArray(aiRes.choices) && aiRes.choices.length > 0) {
    const content = aiRes.choices[0]?.message?.content;
    if (content !== undefined && content !== null && String(content).trim()) {
      return sanitizeLLMOutput(String(content));
    }
  }
  // Google Gemini JSON response: candidates[0].content.parts[0].text
  if (Array.isArray(aiRes.candidates) && aiRes.candidates.length > 0) {
    const parts = aiRes.candidates[0]?.content?.parts;
    if (Array.isArray(parts) && parts.length > 0) {
      const text = parts.map((p: any) => p?.text || "").join("");
      if (text.trim()) {
        return sanitizeLLMOutput(text);
      }
    }
  }

  // If aiRes is a ReadableStream (e.g. Workers AI or OpenAI-compatible SSE streaming)
  if (typeof aiRes.getReader === "function") {
    const reader = aiRes.getReader();
    const decoder = new TextDecoder();
    const idleTimeoutMs = streamOptions?.idleTimeoutMs ?? 30000;
    const totalDeadlineMs = Date.now() + (streamOptions?.maxTotalMs ?? 150000);
    let streamBuffer = "";
    let text = "";
    let latestAnswer = "";
    let latestReasoning = "";
    let visionAnswer = "";
    let rawAccumulated = "";
    let receivedDone = false;
    let streamError: string | undefined;
    let finishReason: string | null = null;
    const streamStartedAt = Date.now();

    const consumeSseLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith("data:")) return;
      if (trimmed === "data: [DONE]" || trimmed === "data:[DONE]") {
        receivedDone = true;
        return;
      }
      const payloadStr = trimmed.slice(5).trim();
      if (!payloadStr) return;
      try {
        const parsed = JSON.parse(payloadStr);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const it of items) {
          const upstreamError = it?.error;
          if (upstreamError) streamError = "上游返回流式错误";
          const itemFinishReason =
            it?.choices?.[0]?.finish_reason ??
            it?.chunk?.finish_reason ??
            it?.finish_reason ??
            it?.candidates?.[0]?.finishReason;
          if (typeof itemFinishReason === "string" && itemFinishReason) {
            finishReason = itemFinishReason;
          }
          if (typeof it?.chunk?.answer === "string" && it.chunk.answer) {
            visionAnswer = it.chunk.answer;
            continue;
          }
          const chunk = extractChunkText(it);
          if (chunk) {
            text += chunk;
            if (onChunk) onChunk(chunk);
          }
          if (it.answer !== undefined && it.answer !== null) {
            latestAnswer += String(it.answer);
          }
          if (it.reasoning && typeof it.reasoning.text === "string" && it.reasoning.text) {
            latestReasoning = it.reasoning.text;
          }
          const deltaReasoning =
            it.choices?.[0]?.delta?.reasoning_content ?? it.choices?.[0]?.delta?.reasoning;
          if (typeof deltaReasoning === "string" && deltaReasoning) {
            latestReasoning += deltaReasoning;
          }
        }
      } catch {}
    };

    try {
      while (true) {
        const { done, value } = await readStreamChunkWithTimeout(
          reader,
          idleTimeoutMs,
          totalDeadlineMs,
          streamOptions?.signal
        );
        if (done) break;
        const decoded = decoder.decode(value, { stream: true });
        streamBuffer += decoded;
        if (streamBuffer.length > 2 * 1024 * 1024) {
          throw new Error("上游流单行缓冲超出 2MB 安全上限");
        }
        if (rawAccumulated.length < 512 * 1024) {
          rawAccumulated += decoded.slice(0, 512 * 1024 - rawAccumulated.length);
        }

        const lines = streamBuffer.split("\n");
        streamBuffer = lines.pop() || ""; // Keep incomplete trailing fragment across chunk boundaries!

        for (const line of lines) {
          consumeSseLine(line);
        }
        if (text.length > 2 * 1024 * 1024) {
          throw new Error("上游流式文本输出超出 2MB 安全上限");
        }
        if (
          !receivedDone &&
          (streamBuffer.trim() === "data: [DONE]" || streamBuffer.trim() === "data:[DONE]")
        ) {
          receivedDone = true;
          streamBuffer = "";
        }
        if (streamError) throw new Error(streamError);
        if (receivedDone || finishReason) {
          // Stop reading immediately on OpenAI [DONE] sentinel so post-DONE socket resets never discard completed output.
          decoder.decode();
          await reader.cancel().catch(() => {});
          break;
        }
      }

      if (streamBuffer.trim()) {
        consumeSseLine(streamBuffer);
      }

      if (streamError) throw new Error(streamError);
      if (!receivedDone && !finishReason) throw new Error("上游流在返回结束信号前关闭");
      if (
        finishReason &&
        /^(error|cancelled|canceled|content_filter|safety)$/i.test(finishReason)
      ) {
        throw new Error("上游未完成生成（" + finishReason + "）");
      }
      if (visionAnswer) return sanitizeLLMOutput(visionAnswer);
      if (text.trim()) return sanitizeLLMOutput(text);
      if (latestAnswer.trim()) return sanitizeLLMOutput(latestAnswer);
      if (latestReasoning.trim()) return sanitizeLLMOutput(latestReasoning);

      // Robust fallback: search in rawAccumulated
      const reasoningMatches = rawAccumulated.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (reasoningMatches && reasoningMatches[1]) {
        try {
          const unescaped = JSON.parse(`"${reasoningMatches[1]}"`);
          if (unescaped && unescaped.trim()) return sanitizeLLMOutput(unescaped);
        } catch (e) {}
      }

      const answerMatches = rawAccumulated.match(/"answer"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (answerMatches && answerMatches[1]) {
        try {
          const unescaped = JSON.parse(`"${answerMatches[1]}"`);
          if (unescaped && unescaped.trim()) return sanitizeLLMOutput(unescaped);
        } catch (e) {}
      }
    } catch (streamErr) {
      void reader.cancel().catch(() => {});
      console.warn(
        `Error reading stream from AI endpoint (elapsedMs=${Date.now() - streamStartedAt}, receivedDone=${receivedDone}, finishReason=${finishReason || "none"}, textLen=${text.length}):`,
        streamErr
      );
      throw streamErr;
    }
  }

  return "";
}

export async function callWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<T> {
  const createAbortError = () => {
    const err = new Error("Inference aborted");
    err.name = "AbortError";
    return err;
  };
  const childController = new AbortController();
  if (parentSignal?.aborted) {
    childController.abort();
    throw createAbortError();
  }

  let timer: any;
  let onParentAbort: (() => void) | undefined;

  const racePromises: Array<Promise<T>> = [];

  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      childController.abort();
      reject(new Error(`Inference timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  racePromises.push(timeoutPromise);

  if (parentSignal) {
    const parentAbortPromise = new Promise<T>((_, reject) => {
      onParentAbort = () => {
        childController.abort();
        reject(createAbortError());
      };
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    });
    racePromises.push(parentAbortPromise);
  }

  const taskPromise = Promise.resolve().then(() => fn(childController.signal));
  // Prevent unhandled rejection if the underlying uncancelable promise rejects after abort/timeout
  taskPromise.catch(() => {});
  racePromises.unshift(taskPromise);

  try {
    return await Promise.race(racePromises);
  } finally {
    clearTimeout(timer);
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Calculates the expected billing cost for a given node model based on both token and invocation costs.
 * Strictly unifies pre-deduction and settlement formulas: Math.max(1, tokenCost + invocationCost).
 */
export function calculateExpectedNodeCost(model: ModelMetadata): number {
  if (model.inference_target === "browser") return 0;
  const tokenCost = Math.max(0, Math.round(model.cost_per_1k_tokens ?? 1));
  const invocationCost = Math.max(0, Math.round(model.cost_per_invocation ?? 0));
  return Math.max(1, tokenCost + invocationCost);
}
function publicPrice(model: ModelMetadata) {
  return {
    cost: model.cost_per_1k_tokens,
    cost_per_1k_tokens: model.cost_per_1k_tokens,
    cost_per_invocation: model.cost_per_invocation ?? 0,
    estimated_cost: calculateExpectedNodeCost(model)
  };
}
function suspiciousOutput(nodeOutput: string) {
  return (
    nodeOutput.includes("Please provide the") ||
    nodeOutput.includes("ready to assist you") ||
    nodeOutput.includes("What's the task") ||
    nodeOutput.startsWith("[执行未响应") ||
    nodeOutput.startsWith("已基于输入完成")
  );
}
/**
 * Executes an instantiated DAG via SSE (Server-Sent Events) Stream
 */
export async function executeDAGStream(
  env: Env,
  dag: InstantiatedDAG,
  envelope: UnifiedProtocolEnvelope,
  options: ExecutionOptions
): Promise<ReadableStream> {
  const encoder = new TextEncoder();
  const abortController = new AbortController();
  let heartbeatTimer: any = null;
  let leaseTimer: ReturnType<typeof setInterval> | undefined;
  let leaseLost = false;
  let parallelBatchFailed = false;
  let isStreamCancelled = false;
  let isStreamSettledOrHandedOver = false;
  let hasEmittedTokens = false;
  let hasBillableWork = false;
  let inFlightNodeCost = 0;
  let isLedgerSettled = false;
  let isSettlementUnconfirmed = false;
  let totalCost = 0;
  const phasePrepaid = !!options.hasPreDeducted;
  let exhaustedPool: { role: string; models: string[]; streamInterrupted?: boolean } | undefined;
  let quotaFailure: { code: "insufficient_quota"; status: 403; message: string } | undefined;
  const billingPhaseKey =
    options.billingPhaseLabel ||
    (options.continuationHandshakeId
      ? `resume_${options.continuationHandshakeId}`
      : "initial_stream");
  const inFlightReserves = new Set<Promise<boolean>>();
  async function reserveAdditional(amount: number, operationId: string): Promise<boolean> {
    if (isStreamCancelled) return false;
    const runReserve = (async () => {
      if (isStreamCancelled) return false;
      let reservedOk = false;
      if (options.billingRunId) {
        reservedOk =
          (await reservePhaseCredits(
            env,
            options.userId,
            options.billingRunId,
            billingPhaseKey,
            operationId,
            amount
          )) === "reserved";
      } else {
        const result = await env.DB.prepare(
          "UPDATE users SET credits = credits - ? WHERE user_id = ? AND credits >= ?"
        )
          .bind(amount, options.userId, amount)
          .run();
        reservedOk = !!result.meta.changes;
      }
      if (reservedOk) {
        options.hasPreDeducted = true;
        options.preDeductedCredits = (options.preDeductedCredits ?? 0) + amount;
      }
      return reservedOk;
    })();
    const tracked = runReserve.finally(() => {
      inFlightReserves.delete(tracked);
    });
    inFlightReserves.add(tracked);
    return tracked;
  }
  let phaseSettlement: Promise<"settled" | "pending" | "unconfirmed"> | undefined;

  function settlePhase(actualCost: number, detailLabel: string) {
    if (!options.onSettlePhaseBilling) return undefined;
    if (!phaseSettlement) {
      const reservedCredits = options.hasPreDeducted ? (options.preDeductedCredits ?? 1) : 0;
      // Capture the original reservation once before overlapping completion/cancel handlers can run.
      options.hasPreDeducted = false;
      phaseSettlement = options
        .onSettlePhaseBilling({
          phase: billingPhaseKey,
          actualCost,
          reservedCredits,
          detailLabel
        })
        .catch((err) => {
          console.error("[Dispatcher] Billing confirmation failed:", err);
          return "unconfirmed" as const;
        });
    }
    return phaseSettlement;
  }

  return new ReadableStream({
    async start(controller) {
      function sendEvent(eventType: string, data: any) {
        if (isStreamCancelled) return;
        try {
          const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
          controller.enqueue(encoder.encode(payload));
        } catch (e) {}
      }

      async function reportPhaseSettlement(
        actualCost: number,
        detailLabel: string
      ): Promise<"settled" | "pending" | "unconfirmed" | undefined> {
        const status = await settlePhase(actualCost, detailLabel);
        if (status === "settled") {
          isLedgerSettled = true;
          triggerLowBalanceCheckAsync(env, options.userId, options.ctx);
        } else if (status) {
          if (status === "unconfirmed") {
            isSettlementUnconfirmed = true;
          }
          sendEvent("billing_status", { status });
        }
        return status;
      }

      async function refundReservedCredit() {
        if (options.hasPreDeducted) {
          if (options.onSettlePhaseBilling) {
            await reportPhaseSettlement(0, "退回本阶段预扣积分");
            return;
          }
          options.hasPreDeducted = false;
          const reserved = options.preDeductedCredits ?? 1;
          try {
            await env.DB.prepare("UPDATE users SET credits = credits + ? WHERE user_id = ?")
              .bind(reserved, options.userId)
              .run();
          } catch (refundErr) {
            console.error("[Dispatcher] Failed to refund reserved credit:", refundErr);
          }
        }
      }

      // SSE Keep-Alive Heartbeat to prevent edge gateway timeouts
      heartbeatTimer = setInterval(() => {
        if (isStreamCancelled) {
          clearInterval(heartbeatTimer);
          return;
        }
        try {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch (e) {
          clearInterval(heartbeatTimer);
        }
      }, 2500);

      const renewLease = options.onRenewExecutionLock;
      if (renewLease) {
        let renewing = false;
        leaseTimer = setInterval(async () => {
          if (renewing || isStreamCancelled || isStreamSettledOrHandedOver) return;
          renewing = true;
          try {
            if (!(await renewLease()) && !isStreamCancelled && !isStreamSettledOrHandedOver) {
              leaseLost = true;
              abortController.abort();
            }
          } catch (err) {
            console.warn("[Dispatcher] Failed to renew the execution lock:", err);
          } finally {
            renewing = false;
          }
        }, 25000);
      }
      let upstreamOutput = options.injectedUpstreamText || "";
      totalCost = 0;
      const startTime = Date.now();
      const startIdx = options.startStepIndex || 0;

      try {
        if (startIdx === 0) {
          // 1. Send DAG Plan & Reasoning Trace to frontend
          sendEvent("dag_plan", {
            run_id: options.runId,
            topology_mode: dag.topology_mode || "standard",
            template: {
              template_id: dag.template.template_id,
              name_zh: dag.template.name_zh,
              name_en: dag.template.name_en,
              desc_zh: dag.template.desc_zh
            },
            candidate_templates: (dag.candidate_templates || []).map((t) => ({
              template_id: t.template_id,
              name_zh: t.name_zh,
              name_en: t.name_en
            })),
            nodes: dag.nodes.map((n) => ({
              node_id: n.node_id || n.role.role_id,
              role_id: n.role.role_id,
              name_zh: n.role.name_zh,
              name_en: n.role.name_en,
              stage_group: n.stage_group,
              depends_on: n.depends_on,
              parallel_group: n.parallel_group,
              is_reducer: !!n.is_reducer,
              perceptual_cache_hit: !!n.perceptual_cache_hit,
              unavailable_chosen_model_id: n.unavailable_chosen_model_id,
              bound_assets: (n.claimed_assets || []).map((a) => ({
                asset_id: a.asset_id,
                filename: a.filename || a.asset_id,
                modality: a.modality,
                bind_mode: a.bind_mode || "RAW_MEDIA"
              })),
              in_degree: n.role.in_degree,
              out_degree: n.role.out_degree,
              in_modalities: n.role.in_modalities,
              out_modalities: n.role.out_modalities,
              selected_model: {
                model_id: n.selected_model.model_id,
                display_name: n.selected_model.display_name,
                ...publicPrice(n.selected_model),
                inference_target: n.selected_model.inference_target || "cloud",
                browser_runtime: n.selected_model.browser_runtime,
                download_size_bytes: n.selected_model.download_size_bytes
              },
              standby_models: (n.standby_models || []).map((m) => ({
                model_id: m.model_id,
                display_name: m.display_name,
                ...publicPrice(m),
                inference_target: m.inference_target || "cloud",
                browser_runtime: m.browser_runtime,
                download_size_bytes: m.download_size_bytes
              })),
              downgraded: n.downgraded,
              compensation_prompt: n.compensation_prompt,
              custom_prompt: n.custom_prompt
            })),
            reasoning_trace: dag.reasoning_trace,
            is_security_violation: dag.is_security_violation,
            is_unreachable: dag.is_unreachable,
            is_clarification_required: dag.is_clarification_required,
            clarification: dag.clarification
          });
        } else {
          // Resumed DAG from client-side WebGPU handover
          sendEvent("dag_resume", {
            run_id: options.runId,
            resumed_step: startIdx,
            handshake_id: options.continuationHandshakeId,
            ...(options.completedBrowserNode
              ? { completed_browser_node: options.completedBrowserNode }
              : {}),
            nodes: dag.nodes.map((n, nodeIdx) => {
              const nId = n.node_id || n.role.role_id;
              const completedBrowser =
                options.completedBrowserNode &&
                options.completedBrowserNode.node_id === nId &&
                (options.completedBrowserNode.step_index === undefined ||
                  options.completedBrowserNode.step_index === nodeIdx)
                  ? options.completedBrowserNode
                  : undefined;
              const resolvedSelectedModel = completedBrowser?.model_id
                ? [n.selected_model, ...(n.standby_models || [])].find(
                    (m) => m && m.model_id === completedBrowser.model_id
                  ) || n.selected_model
                : n.selected_model;
              return {
                node_id: nId,
                role_id: n.role.role_id,
                name_zh: n.role.name_zh,
                name_en: n.role.name_en,
                selected_model: {
                  model_id: resolvedSelectedModel.model_id,
                  display_name: resolvedSelectedModel.display_name,
                  ...publicPrice(resolvedSelectedModel),
                  inference_target: resolvedSelectedModel.inference_target || "cloud"
                },
                ...(completedBrowser?.was_failover ? { was_failover: true } : {})
              };
            })
          });
        }

        // Fail-fast gateways for security policy violations or out-of-bounds capabilities
        if (dag.is_security_violation) {
          await refundReservedCredit();
          if (options.onFinishWithoutCommit) {
            await options.onFinishWithoutCommit({
              outcome: "ABORTED",
              failureStatus: 403,
              failureCode: "security_blocked",
              failureMessage: "安全网关审计拦截，未消耗算力点数。"
            });
          }
          isStreamSettledOrHandedOver = true;
          sendEvent("security_blocked", {
            is_blocked: true,
            duration_ms: Date.now() - startTime,
            message_zh:
              "抱歉，您的指令经安全网关审计，涉及未授权系统攻击、入侵工具武器化或侵犯版权等违规行为。该请求已被终止执行，未扣除算力点数。请参阅 NanoMesh 服务条款。\n\n如为您自建环境的防御性安全配置或学术分析，请调整表述明确防御上下文。如果您持续进行违规活动，您的账号可能被暂停。",
            message_en:
              "Sorry, your instruction was audited by the Edge Firewall and flagged for unauthorized system attacks, weaponized exploits, or intellectual property infringements. Execution has been terminated without consuming compute credits. Please refer to NanoMesh Terms of Service.\n\nIf this was intended for defensive security configurations or academic research, please adjust your phrasing. Continued violations may lead to account suspension."
          });

          sendEvent("dag_complete", {
            final_output: "",
            total_cost: 0,
            total_duration_ms: Date.now() - startTime,
            is_security_violation: true
          });
          return;
        }

        if (dag.is_unreachable) {
          await refundReservedCredit();
          if (options.onFinishWithoutCommit) {
            await options.onFinishWithoutCommit({
              outcome: "ABORTED",
              failureStatus: 400,
              failureCode: "capability_unreachable",
              failureMessage: "未检索到胜任该业务意图的编排链路，未消耗算力点数。"
            });
          }
          isStreamSettledOrHandedOver = true;
          sendEvent("capability_unreachable", {
            is_unreachable: true,
            duration_ms: Date.now() - startTime,
            message_zh:
              "当前工作流库未检索到能够胜任该业务意图的编排链路。NanoMesh 目前专精于多模态图文解析、实体信息抽取、跨语言重构与结构化表达润色。系统已在极短时间内快速熔断本轮执行，未消耗您的任何算力点数。\n\n*(建议：您可以尝试上传多模态图文材料，或细化您在文字润色、文档抽取方面的诉求)*",
            message_en:
              "No workflow template in the current catalog matches your specific intent. NanoMesh is currently specialized in multimodal visual understanding, entity extraction, cross-lingual translation, and structured polishing. The system has fast-failed to protect your compute credits with 0 charges.\n\n*(Tip: Try uploading multimodal materials or refining your text analysis goals)*"
          });

          sendEvent("dag_complete", {
            final_output: "",
            total_cost: 0,
            total_duration_ms: Date.now() - startTime,
            is_unreachable: true
          });
          return;
        }

        if (dag.is_clarification_required && dag.clarification) {
          await refundReservedCredit();
          if (options.onFinishWithoutCommit) {
            await options.onFinishWithoutCommit({
              outcome: "ABORTED",
              failureStatus: 409,
              failureCode: "clarification_required",
              failureMessage: "需要用户澄清目标分支。"
            });
          }
          isStreamSettledOrHandedOver = true;
          sendEvent("clarification_required", {
            ...dag.clarification,
            reasoning_trace: dag.reasoning_trace
          });
          sendEvent("dag_complete", {
            final_output: "",
            total_cost: 0,
            total_duration_ms: Date.now() - startTime,
            is_clarification_required: true
          });
          return;
        }

        // Deep clone assets manifest for this DAG run so that node-level consumption is isolated
        const consumedIdSet = new Set(options.consumedAssetIds || []);
        const runEnvelope: UnifiedProtocolEnvelope = {
          ...envelope,
          assets_manifest: envelope.assets_manifest.map((a) => ({
            ...a,
            consumed: a.consumed || consumedIdSet.has(a.asset_id)
          }))
        };

        const currentBundle: ArtifactBundle = {
          text_context: upstreamOutput || "",
          generated_media: Array.isArray(options.initialGeneratedMedia)
            ? options.initialGeneratedMedia.map((m) => ({ ...m }))
            : [],
          inherited_assets: [...runEnvelope.assets_manifest]
        };

        const nodeOutputs = new Map<
          string,
          { text: string; node: InstantiatedDAGNode; model: ModelMetadata }
        >();
        const initialBundle = extractHandoverBundleFromStepOutputs(options.stepOutputs);
        const failedModelIdsByNode: Record<string, string[]> = {};
        if (initialBundle.failedModelIdsByNode) {
          for (const [nk, ids] of Object.entries(initialBundle.failedModelIdsByNode)) {
            if (Array.isArray(ids) && ids.length > 0) {
              failedModelIdsByNode[nk] = [...ids];
            }
          }
        }
        const dispatchedBrowserByHandshake: Record<string, DispatchedBrowserHandshakeMeta> = {};
        if (initialBundle.dispatchedBrowserByHandshake) {
          for (const [hk, meta] of Object.entries(initialBundle.dispatchedBrowserByHandshake)) {
            dispatchedBrowserByHandshake[hk] = { ...meta };
          }
        }
        const recordNodeFailedModel = (failedNodeId: string, failedModelId: string) => {
          if (!failedNodeId || !failedModelId) return;
          const existing = failedModelIdsByNode[failedNodeId] || [];
          if (!existing.includes(failedModelId)) {
            failedModelIdsByNode[failedNodeId] = [...existing, failedModelId];
          }
        };
        let activeBatchMediaBytes = 0;
        const MAX_CONCURRENT_BATCH_MEDIA_BYTES = 20 * 1024 * 1024;
        const MAX_WORKERS_AI_BINARY_BYTES = 8 * 1024 * 1024;
        const MAX_CONCURRENT_WORKERS_AI_NUMBER_ARRAY_BYTES = 8 * 1024 * 1024;
        let activeWorkersAiBinaryBytes = 0;
        const workersAiBinaryWaiters: Array<() => void> = [];
        const notifyWorkersAiBinaryWaiters = () => {
          while (workersAiBinaryWaiters.length > 0) {
            const wake = workersAiBinaryWaiters.shift();
            if (wake) wake();
          }
        };
        const runWithWorkersAiBinaryBudget = async <T>(
          rawBytes: number,
          signal: AbortSignal,
          fn: () => Promise<T>
        ): Promise<T> => {
          const needed = Math.max(0, rawBytes);
          while (
            activeWorkersAiBinaryBytes > 0 &&
            activeWorkersAiBinaryBytes + needed > MAX_CONCURRENT_WORKERS_AI_NUMBER_ARRAY_BYTES
          ) {
            if (signal.aborted) {
              const abortErr = new Error("Aborted");
              abortErr.name = "AbortError";
              throw abortErr;
            }
            await new Promise<void>((resolve) => {
              const onWake = () => {
                signal.removeEventListener("abort", onWake);
                resolve();
              };
              signal.addEventListener("abort", onWake, { once: true });
              workersAiBinaryWaiters.push(onWake);
            });
          }
          if (signal.aborted) {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          activeWorkersAiBinaryBytes += needed;
          try {
            return await fn();
          } finally {
            activeWorkersAiBinaryBytes = Math.max(0, activeWorkersAiBinaryBytes - needed);
            notifyWorkersAiBinaryWaiters();
          }
        };
        for (const [storedNodeId, storedText] of Object.entries(initialBundle.nodeTextOutputs)) {
          const matchedNode = dag.nodes.find((n) => (n.node_id || n.role.role_id) === storedNodeId);
          if (matchedNode && typeof storedText === "string" && storedText.trim()) {
            const completedMatch =
              options.completedBrowserNode &&
              options.completedBrowserNode.node_id === storedNodeId &&
              options.completedBrowserNode.model_id
                ? [matchedNode.selected_model, ...(matchedNode.standby_models || [])].find(
                    (m) => m && m.model_id === options.completedBrowserNode?.model_id
                  )
                : undefined;
            nodeOutputs.set(storedNodeId, {
              text: storedText,
              node: matchedNode,
              model: completedMatch || matchedNode.selected_model
            });
          }
        }
        const perceptualCacheUpdates: PerceptualCacheEntry[] = Array.isArray(
          options.initialPerceptualUpdates
        )
          ? [...options.initialPerceptualUpdates]
          : [];

        let tailDispatchedToBrowser = false;
        async function settlePhaseCreditsBeforeHandover(stepIdx: number) {
          const reservedCredits = options.hasPreDeducted ? (options.preDeductedCredits ?? 1) : 0;
          if (!options.hasPreDeducted && totalCost === 0) return;

          if (options.onSettlePhaseBilling) {
            const settleStatus = await reportPhaseSettlement(
              totalCost,
              `阶段结算: ${dag.template.name_zh} (步骤 ${stepIdx})`
            );
            if (settleStatus === "unconfirmed") {
              throw new Error("账务结算未确认，已中止阶段交接，请稍后重试。");
            }
            return;
          }

          if (!options.hasPreDeducted) return;
          if (totalCost === 0) {
            await refundReservedCredit();
            return;
          }
          const refundDelta = reservedCredits - totalCost;
          const ledgerId = crypto.randomUUID();
          const statements = [];
          if (refundDelta > 0) {
            statements.push(
              env.DB.prepare("UPDATE users SET credits = credits + ? WHERE user_id = ?").bind(
                refundDelta,
                options.userId
              )
            );
          } else if (refundDelta < 0) {
            const remainingCost = Math.abs(refundDelta);
            statements.push(
              env.DB.prepare(
                "UPDATE users SET credits = MAX(0, credits - ?) WHERE user_id = ?"
              ).bind(remainingCost, options.userId)
            );
          }
          statements.push(
            env.DB.prepare(
              `INSERT INTO credit_ledger 
               (ledger_id, user_id, category, amount, balance, title, detail, created_at)
               VALUES (?, ?, 'compute_cost', ?, (SELECT credits FROM users WHERE user_id = ?), 'DAG智能编排调用', ?, datetime('now'))`
            ).bind(
              ledgerId,
              options.userId,
              -totalCost,
              options.userId,
              `阶段结算: ${dag.template.name_zh} (步骤 ${stepIdx})`
            )
          );
          await env.DB.batch(statements);
          isLedgerSettled = true;
          options.hasPreDeducted = false;
          triggerLowBalanceCheckAsync(env, options.userId, options.ctx);
        }

        async function persistHandoverBundleState(): Promise<void> {
          if (!options.onStepOutputsPersist) return;
          const nodeTextOutputs: Record<string, string> = {};
          for (const [k, v] of nodeOutputs.entries()) {
            nodeTextOutputs[k] = v.text;
          }
          const consumedIds = runEnvelope.assets_manifest
            .filter((a) => a.consumed)
            .map((a) => a.asset_id);
          const serialized = serializeHandoverBundleToStepOutputs({
            nodeTextOutputs,
            generatedMedia: currentBundle.generated_media,
            consumedAssetIds: consumedIds,
            perceptualUpdates: perceptualCacheUpdates,
            allowStandbyFailover: options.allowStandbyFailover !== false,
            failedModelIdsByNode,
            dispatchedBrowserByHandshake
          });
          await options.onStepOutputsPersist(serialized);
        }

        async function issueHandoverCredentials(
          nextStepIdx: number,
          expiresIn: number,
          dispatchedBrowserMeta?: DispatchedBrowserHandshakeMeta
        ): Promise<{
          handshakeId: string;
          continuationToken: string;
        }> {
          const handshakeId = crypto.randomUUID();
          if (dispatchedBrowserMeta) {
            dispatchedBrowserByHandshake[handshakeId] = { ...dispatchedBrowserMeta };
          }
          await persistHandoverBundleState();

          const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
          await env.DB.prepare(
            `INSERT INTO dag_handshakes 
             (handshake_id, user_id, session_id, template_id, next_step, status, expires_at)
             VALUES (?, ?, ?, ?, ?, 'ISSUED', ?)`
          )
            .bind(
              handshakeId,
              options.userId,
              envelope.session_id,
              dag.template.template_id,
              nextStepIdx,
              expiresAt
            )
            .run();

          const arbitratedRoleModels: Record<string, string> = {};
          dag.nodes.forEach((n) => {
            if (n.role?.role_id && n.selected_model?.model_id) {
              arbitratedRoleModels[n.role.role_id] = n.selected_model.model_id;
            }
          });

          const continuationToken = await signJWT(
            {
              jti: handshakeId,
              sub: options.userId,
              sid: envelope.session_id,
              tid: dag.template.template_id,
              nxt: nextStepIdx,
              mids: arbitratedRoleModels,
              ...(options.runId ? { rid: options.runId } : {}),
              ...(options.planHash ? { ph: options.planHash } : {})
            },
            env.JWT_SECRET,
            expiresIn
          );
          return { handshakeId, continuationToken };
        }

        async function assertAssetAuthorized(asset: AssetDescriptor): Promise<void> {
          if (!asset.r2_key && !options.verifyAssetAccess) return;
          if (asset.r2_key) {
            const userSafePrefix = `tmp/${options.userId || envelope.user_id || "anonymous"}/`;
            if (!asset.r2_key.startsWith(userSafePrefix)) {
              console.error(
                `[Security IDOR] User ${options.userId} attempted to access unauthorized R2 key: ${asset.r2_key}`
              );
              throw new Error(`安全违规：拒绝访问未经授权的资产对象`);
            }
          }
          if (options.verifyAssetAccess) {
            const res = await options.verifyAssetAccess(asset);
            const status =
              typeof res === "boolean" ? (res ? "allowed" : "denied_unowned") : res.status;
            if (status === "storage_unavailable") {
              throw new Error("资产权属校验存储服务不可用，请稍后重试。");
            }
            if (status !== "allowed") {
              console.error(
                `[Security BOLA] Cross-session R2 access blocked for user=${options.userId} session=${envelope.session_id} key=${asset.r2_key}`
              );
              throw new Error(`安全违规：禁止跨会话读取未提交资产对象`);
            }
          }
        }

        async function fetchAuthorizedR2MediaBytes(
          asset: AssetDescriptor | undefined,
          label: string,
          maxBytes: number,
          signal: AbortSignal
        ): Promise<{ bytes: Uint8Array; reservedBytes: number } | null> {
          if (!asset?.r2_key || !env.R2) return null;
          await assertAssetAuthorized(asset);
          let reservedBytes = 0;
          try {
            const r2Obj = await callWithTimeout(() => env.R2.get(asset.r2_key!), 45000, signal);
            if (!r2Obj) {
              console.error(
                `[Dispatcher] ${label} object not found in R2 for key: ${asset.r2_key}`
              );
              return null;
            }
            if (typeof r2Obj.size === "number" && r2Obj.size > maxBytes) {
              try {
                await (r2Obj as any).body?.cancel?.();
              } catch {}
              const limitMb = Math.round(maxBytes / (1024 * 1024));
              throw new Error(
                `${label}资产体积超过 ${limitMb}MB 内存安全上限，已拒绝加载以防止 Worker 内存溢出。`
              );
            }
            // Atomically check AND reserve batch media budget synchronously BEFORE awaiting arrayBuffer()
            // so concurrent parallel nodes cannot both pass the ceiling check and over-allocate.
            if (typeof r2Obj.size === "number") {
              if (activeBatchMediaBytes + r2Obj.size > MAX_CONCURRENT_BATCH_MEDIA_BYTES) {
                try {
                  await (r2Obj as any).body?.cancel?.();
                } catch {}
                throw new Error(
                  `${label}并发批次累计媒体内存超过安全上限，已拒绝加载以防止 Worker 内存溢出。`
                );
              }
              reservedBytes = r2Obj.size;
              activeBatchMediaBytes += reservedBytes;
            }
            const buf = await callWithTimeout(() => r2Obj.arrayBuffer(), 45000, signal);
            if (buf.byteLength > maxBytes) {
              const limitMb = Math.round(maxBytes / (1024 * 1024));
              throw new Error(
                `${label}资产体积超过 ${limitMb}MB 内存安全上限，已拒绝加载以防止 Worker 内存溢出。`
              );
            }
            const deltaBytes = buf.byteLength - reservedBytes;
            if (activeBatchMediaBytes + deltaBytes > MAX_CONCURRENT_BATCH_MEDIA_BYTES) {
              throw new Error(
                `${label}并发批次累计媒体内存超过安全上限，已拒绝加载以防止 Worker 内存溢出。`
              );
            }
            activeBatchMediaBytes += deltaBytes;
            reservedBytes = buf.byteLength;
            return { bytes: new Uint8Array(buf), reservedBytes };
          } catch (r2Err: any) {
            if (reservedBytes > 0) {
              activeBatchMediaBytes = Math.max(0, activeBatchMediaBytes - reservedBytes);
              reservedBytes = 0;
            }
            if (signal.aborted) throw r2Err;
            if (String(r2Err?.message || "").includes("安全")) throw r2Err;
            console.error(`[Dispatcher] R2 ${label} retrieval error:`, r2Err);
            return null;
          }
        }

        async function executeSingleDagNode(
          node: InstantiatedDAGNode,
          idx: number,
          isParallelMember: boolean
        ): Promise<{ output: string; handedOver?: boolean }> {
          const assertBatchRunning = () => {
            if (parallelBatchFailed) throw new Error("同批并行节点已失败");
          };
          assertBatchRunning();
          const nodeId = node.node_id || node.role.role_id;
          const fetchAbortSignal =
            isParallelMember && currentBatchAbortSignal
              ? currentBatchAbortSignal
              : abortController.signal;
          const previous = idx > 0 ? dag.nodes[idx - 1] : undefined;
          const dependencies =
            node.depends_on ??
            (node.stage_group !== "evidence_prep" && previous
              ? [previous.node_id || previous.role.role_id]
              : []);
          const parents = dependencies.filter((id) => id !== "__ORIGIN__");
          const parentNode = parents.length
            ? nodeOutputs.get(parents[0])?.node ||
              dag.nodes.find((n) => (n.node_id || n.role.role_id) === parents[0])
            : undefined;
          const stepUpstreamOutput = parents
            .map(
              (id) =>
                nodeOutputs.get(id)?.text ??
                (idx === startIdx && previous && id === (previous.node_id || previous.role.role_id)
                  ? options.injectedUpstreamText
                  : "")
            )
            .filter(Boolean)
            .join("\n\n");
          const parentRoleName = parentNode ? parentNode.role.name_zh : undefined;
          const nodeStartTime = Date.now();

          const markClaimedAssetsConsumed = (claimed?: AssetDescriptor[]) => {
            if (!Array.isArray(claimed) || claimed.length === 0) return;
            const ids = new Set(claimed.map((a) => a.asset_id));
            for (const envAsset of runEnvelope.assets_manifest) {
              if (ids.has(envAsset.asset_id)) {
                envAsset.consumed = true;
              }
            }
          };

          // Fast path A: L1 Perceptual Cache Hit (reuses historical image/audio text without reading raw media)
          if (node.perceptual_cache_hit && !node.is_reducer) {
            markClaimedAssetsConsumed(node.claimed_assets);
            const cachedStr = node.cached_output || "";
            const isHistoricalSensoryCache = !!node.claimed_assets?.some(
              (asset) =>
                asset.bind_mode === "CACHED_TEXT" &&
                (asset.modality === "image" || asset.modality === "audio")
            );
            const currentRoundGenMap = new Map(
              currentBundle.generated_media.map((gm) => [gm.asset_id, gm])
            );
            const l1Inputs = dedupeNodeInputFacts(
              (node.claimed_assets || [])
                .filter((a) => a.asset_id && a.asset_id !== "virtual-text-asset")
                .map((a) => {
                  const isSensoryCached =
                    a.bind_mode === "CACHED_TEXT" &&
                    (a.modality === "image" || a.modality === "audio");
                  if (isSensoryCached) {
                    return {
                      source_node_id: "__HISTORY__",
                      kind: "cached_text" as const,
                      asset_id: a.asset_id,
                      filename: truncateShortFilename(a.filename),
                      modality: a.modality
                    };
                  }
                  const resolved = resolveAssetInputOrigin(
                    a,
                    currentRoundGenMap,
                    envelope.round_index
                  );
                  return {
                    source_node_id: resolved.source_node_id,
                    kind:
                      resolved.kind === "document_text"
                        ? ("document_text" as const)
                        : ("cached_text" as const),
                    asset_id: a.asset_id,
                    filename: truncateShortFilename(a.filename),
                    modality: a.modality
                  };
                })
            );
            const l1Outputs = dedupeNodeOutputFacts([
              {
                producer_node_id: nodeId,
                kind: "text",
                ...(isHistoricalSensoryCache ? { cache_source: "historical_asset" as const } : {})
              }
            ]);
            sendEvent("node_start", {
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              role_name_en: node.role.name_en,
              node_index: idx,
              model_name: node.selected_model.display_name,
              model_id: node.selected_model.model_id,
              inference_target: node.selected_model.inference_target || "cloud",
              exec_mode: "cached",
              claimed_assets_count: (node.claimed_assets || []).length,
              claimed_inputs: l1Inputs
            });
            sendEvent("node_complete", {
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              role_name_en: node.role.name_en,
              model_id: node.selected_model.model_id,
              model_name: node.selected_model.display_name,
              exec_mode: "cached",
              was_failover: (failedModelIdsByNode[nodeId]?.length ?? 0) > 0,
              node_index: idx,
              duration_ms: 0,
              cache_hit: true,
              ...(isHistoricalSensoryCache ? { cache_source: "historical_asset" } : {}),
              actual_inputs: l1Inputs,
              actual_outputs: l1Outputs,
              cost: 0
            });
            nodeOutputs.set(nodeId, { text: cachedStr, node, model: node.selected_model });
            return { output: cachedStr, handedOver: false };
          }

          // Fast path B: Deterministic Evidence Reducer / Doc Reader node
          if (node.is_reducer) {
            markClaimedAssetsConsumed(node.claimed_assets);
            const isReducerMerge = node.stage_group === "reducer_merge";
            const currentRoundGenMap = new Map(
              currentBundle.generated_media.map((gm) => [gm.asset_id, gm])
            );
            const reducerClaimedInputs = dedupeNodeInputFacts(
              isReducerMerge
                ? (node.depends_on || []).map((depId) => ({
                    source_node_id: depId,
                    kind: "upstream_text" as const
                  }))
                : (node.claimed_assets || [])
                    .filter((a) => a.asset_id && a.asset_id !== "virtual-text-asset")
                    .map((a) => {
                      const resolved = resolveAssetInputOrigin(
                        a,
                        currentRoundGenMap,
                        envelope.round_index
                      );
                      const rawTextLen = a.in_memory_text?.trim().length || 0;
                      const cachedLen = (node.cached_output || "").trim().length;
                      const coverage: NodeInputCoverage =
                        rawTextLen > 0 && cachedLen > 0
                          ? cachedLen < rawTextLen
                            ? "partial"
                            : "full"
                          : cachedLen > 0
                            ? "full"
                            : "unknown";
                      return {
                        source_node_id: resolved.source_node_id,
                        kind: "document_text" as const,
                        asset_id: a.asset_id,
                        filename: truncateShortFilename(a.filename),
                        modality: a.modality,
                        coverage
                      };
                    })
            );
            sendEvent("node_start", {
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              role_name_en: node.role.name_en,
              node_index: idx,
              model_name: node.selected_model.display_name,
              model_id: node.selected_model.model_id,
              inference_target: "cloud",
              exec_mode: node.stage_group === "evidence_prep" ? "cached" : "reducer",
              claimed_assets_count: (node.claimed_assets || []).length,
              claimed_inputs: reducerClaimedInputs
            });
            let reducedText = node.cached_output || "";
            const reducerActualInputs: NodeInputFact[] = [];
            if (isReducerMerge) {
              const depIds = node.depends_on || [];
              const evidenceBlocks: string[] = [];
              let evIdx = 1;
              for (const depId of depIds) {
                const depOut = nodeOutputs.get(depId);
                if (!depOut || !depOut.text || !depOut.text.trim()) {
                  throw new Error(
                    `多源证据归约失败：必需前置节点 [${depId}] 缺失有效输出，已中止后续执行以防止缺漏输入交付。`
                  );
                }
                reducerActualInputs.push({
                  source_node_id: depId,
                  kind: "upstream_text"
                });
                const bound = depOut.node.claimed_assets?.[0];
                const round = depOut.node.evidence_round
                  ? " | 轮次: " + depOut.node.evidence_round
                  : "";
                const label = bound
                  ? `[证据 #${evIdx} | 文件: ${bound.filename || bound.asset_id}${round} | 模态: ${bound.modality} | 来源: ${bound.origin === "generated" ? "AI生成产物" : "用户上传"} (分支: ${bound.branch_id || "当前"})]`
                  : `[证据 #${evIdx} | 来源节点: ${depOut.node.role.name_zh}]`;
                evidenceBlocks.push(`${label}\n${depOut.text.trim()}`);
                evIdx++;
              }
              reducedText = evidenceBlocks.join("\n\n");
            } else {
              reducerActualInputs.push(...reducerClaimedInputs);
            }
            sendEvent("node_complete", {
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              role_name_en: node.role.name_en,
              model_id: node.selected_model.model_id,
              model_name: node.selected_model.display_name,
              exec_mode: isReducerMerge ? "reducer" : "doc_reader",
              node_index: idx,
              duration_ms: Date.now() - nodeStartTime,
              cache_hit: !!node.perceptual_cache_hit,
              actual_inputs: dedupeNodeInputFacts(reducerActualInputs),
              actual_outputs: dedupeNodeOutputFacts([{ producer_node_id: nodeId, kind: "text" }]),
              cost: 0
            });
            nodeOutputs.set(nodeId, { text: reducedText, node, model: node.selected_model });
            return { output: reducedText, handedOver: false };
          }

          // Collect explicit sensory modalities declared by downstream nodes so a non-sensory head node never steals them
          const downstreamModalities = new Set<string>();
          for (let dIdx = idx + 1; dIdx < dag.nodes.length; dIdx++) {
            for (const m of dag.nodes[dIdx]?.role?.in_modalities || []) {
              downstreamModalities.add(m);
            }
          }

          // Envelope slicing with instruction masking and downstream metadata
          const consumedBefore = runEnvelope.assets_manifest
            .filter((a) => a.consumed)
            .map((a) => a.asset_id);
          const nodeCtx = sliceEnvelopeForNode(
            node,
            runEnvelope,
            stepUpstreamOutput,
            parentRoleName,
            { ...currentBundle, text_context: stepUpstreamOutput },
            downstreamModalities
          );

          // 1. Prompt Assembly based on Role Responsibility & Structured Context Channel
          let systemPrompt = "";
          let promptContent = "";
          let initialUserDirective = envelope.instruction_payload;
          let currentStepDirective = "";

          const isGenerativeMediaNode =
            node.role.out_modalities?.some((m) => m === "image" || m === "audio") ||
            node.selected_model.out_modalities?.some((m) => m === "image" || m === "audio");

          const docAssetEntries = nodeCtx.claimed_assets
            .filter((a) => a.in_memory_text && a.in_memory_text.trim())
            .map((a) => ({ asset: a, text: a.in_memory_text!.trim() }));
          const docTextBlocks = docAssetEntries.map((d) => d.text);

          const docSectionHeader = "【文档材料】\n";
          let attachedDocsSection =
            !isGenerativeMediaNode && docTextBlocks.length > 0
              ? `${docSectionHeader}${docTextBlocks.join("\n\n")}`
              : "";

          const docSpansInAttachedSection: Array<{
            asset: AssetDescriptor;
            start: number;
            end: number;
            preGuardCoverage: NodeInputCoverage;
          }> = [];
          if (attachedDocsSection) {
            let cursor = docSectionHeader.length;
            for (const entry of docAssetEntries) {
              const start = cursor;
              const end = start + entry.text.length;
              docSpansInAttachedSection.push({
                asset: entry.asset,
                start,
                end,
                preGuardCoverage: "full"
              });
              cursor = end + 2; // "\n\n"
            }
          }

          // Sliding window token budget guard: cap attached docs to 50% of model context window
          if (attachedDocsSection && node.selected_model?.context_window) {
            const maxDocChars = Math.floor(node.selected_model.context_window * 2);
            if (attachedDocsSection.length > maxDocChars) {
              attachedDocsSection =
                attachedDocsSection.slice(0, maxDocChars) +
                "\n\n[提示：附带文档材料过长，已根据模型上下文预算自动截断]";
              for (let dIdx = docSpansInAttachedSection.length - 1; dIdx >= 0; dIdx--) {
                const sp = docSpansInAttachedSection[dIdx];
                if (sp.start >= maxDocChars) {
                  docSpansInAttachedSection.splice(dIdx, 1);
                } else if (sp.end > maxDocChars) {
                  sp.end = maxDocChars;
                  sp.preGuardCoverage = "partial";
                }
              }
            }
          }

          // Consume structured inherited_context_slices uniformly across all 5 states;
          // fall back safely if a caller sent legacy "[上轮产物背景: ...]" prefix.
          const inheritedSlices = dag.reasoning_trace?.inherited_context_slices || [];
          let isIncrementalRefinement = false;
          let refinementBackground = "";
          let refinementUserQuery = envelope.instruction_payload;

          if (inheritedSlices.length > 0) {
            isIncrementalRefinement = true;
            refinementBackground = inheritedSlices
              .map(
                (s) =>
                  `[${s.relation === "evidence" ? "参考分支" : s.relation === "recalled" ? "召回分支" : "当前分支"}: ${s.topic} (${s.branch_id})]\n${s.summary}`
              )
              .join("\n\n");
          } else {
            const bgMatch = envelope.instruction_payload.match(
              /^\[上轮产物背景:\s*([\s\S]*?)\]\n(?:用户追问|用户指令):\s*([\s\S]*)$/
            );
            if (bgMatch) {
              isIncrementalRefinement = true;
              refinementBackground = bgMatch[1].trim();
              refinementUserQuery = bgMatch[2].trim();
            }
          }

          let isSensoryMaskedHead = false;
          let userPromptSpan: [number, number] | null = null;
          let upstreamTextSpan: [number, number] | null = null;
          let historyContextSpan: [number, number] | null = null;
          let docsBaseOffsetInPrompt: number | null = null;

          if (nodeCtx.is_head_masked) {
            // Case A: Head Node (in_degree === 0 && out_degree > 0)
            const hasSensoryHead =
              nodeCtx.claimed_assets.some(
                (a) => a.modality === "image" || a.modality === "audio"
              ) ||
              node.role.in_modalities.includes("image") ||
              node.role.in_modalities.includes("audio");
            if (hasSensoryHead) {
              isSensoryMaskedHead = true;
              // Strictly MASK user prompt for sensory perception head! Pure physical/perceptual feature extraction!
              const assetModality = nodeCtx.claimed_assets[0]?.modality || "image";
              systemPrompt =
                `You are NanoMesh Worker Role: ${node.role.name_zh}.\n` +
                (nodeCtx.compensation_prompt ||
                  `请对输入的图像或多模态数据进行全要素解析与无损特征提取：逐字逐行提取所有可见文字内容（包括标题、正文、微小注释、Logo文字），客观分析画面排版布局、构图与设计风格。保持客观，严禁进行翻译、二次创作或格式删减。`);

              promptContent =
                assetModality === "audio"
                  ? `请对输入的音频进行精准无损语音转写，保留全部关键信息、说话人偏好与细节事实。`
                  : `请对输入的图像进行全要素解析与无损特征提取：逐字逐行提取所有文字内容与排版风格细节。\nDescribe all text, visual elements, layout, and details in this image in detail.`;
              if (nodeCtx.custom_prompt) {
                promptContent += `\n\n[User Custom Directive]:\n${nodeCtx.custom_prompt}`;
              }
            } else {
              // Text / Document Head in a multi-node DAG: preserve user directive & documents without injecting vision instructions
              systemPrompt =
                `You are NanoMesh Worker Role: ${node.role.name_zh}.\n` +
                `你当前处于多节点协作工作流的起始解析节点，请结合输入材料客观完成本岗位的前置提炼与结构化拆解，供下游节点继续加工。` +
                (nodeCtx.compensation_prompt ? `\n${nodeCtx.compensation_prompt}` : "");
              if (attachedDocsSection) {
                const sep = "\n\n【用户指令】\n";
                docsBaseOffsetInPrompt = 0;
                const uStart = attachedDocsSection.length + sep.length;
                promptContent = `${attachedDocsSection}${sep}${envelope.instruction_payload}`;
                if (envelope.instruction_payload.trim()) {
                  userPromptSpan = [uStart, uStart + envelope.instruction_payload.length];
                }
              } else {
                promptContent = envelope.instruction_payload;
                if (envelope.instruction_payload.trim()) {
                  userPromptSpan = [0, envelope.instruction_payload.length];
                }
              }
              if (nodeCtx.custom_prompt) {
                promptContent += `\n\n[User Custom Directive]:\n${nodeCtx.custom_prompt}`;
              }
            }
          } else if (nodeCtx.is_downstream) {
            // Case B: Downstream Node (in_degree > 0)
            systemPrompt =
              `You are NanoMesh Worker Role: ${node.role.name_zh}.\n` +
              `你当前处于 NanoMesh 协作工作流的下游节点。\n` +
              `前置节点已为你完成了原始素材的物理感知与全要素解析，提取结果作为【前置提炼素材】提供给你。\n\n` +
              `【核心执行守则】：\n` +
              `1. 角色专注：作为【${node.role.name_zh}】，发挥本岗位专业能力，专注完成用户指令中属于本岗位职责的部分（如多语言翻译、版面风格评述、信息提炼、结构化整理等）。\n` +
              `2. 二次消化与实体提炼：【前置提炼素材】包含前置节点的客观观察笔记（可能含有英文视觉描述如 "The image shows..."）。你必须主动消化理解，并精准提取出其中真正的业务内容实体（例如海报上的片名、标语、作者/导演、年份版次等真实文字），严禁直接机械照抄“The image shows...”、“画面显示...”等上游观察者的笔记流水账。\n` +
              `3. 语言严格遵从：若用户指令或节点专有微调指令明确指定了输出语言（例如“使用英文回复我”、“用英文描述”、“Translate to English”等），你必须无条件将最终成果以该指定语言输出！严禁依然输出原语言（如中文）！\n` +
              `4. 零元语言自白：严禁在回答中出现“基于用户的原始指令”、“按照上下文约束”、“我将按照以下步骤”、“由于原文是英文故无需翻译”等任何思考过程、自我解释或客套废话。绝对禁止向用户提及上游节点、父节点或系统架构标签。\n` +
              `5. 直接交付最终成果：必须像资深专家交付最终成稿一样，直接输出排版优美、层次清晰的 Markdown 结果（使用加粗小标题或编号要点）。`;

            if (nodeCtx.compensation_prompt) {
              systemPrompt += `\n${nodeCtx.compensation_prompt}`;
            }
            systemPrompt += buildConstraintDirective(nodeCtx.target_language, nodeCtx.output_style);

            const upstreamSections = [nodeCtx.upstream_text, attachedDocsSection]
              .filter(Boolean)
              .join("\n\n");
            const finalUserDirective = isIncrementalRefinement
              ? refinementUserQuery
              : envelope.instruction_payload;
            const nodeTweak =
              nodeCtx.custom_prompt && nodeCtx.custom_prompt !== finalUserDirective
                ? `[节点特定微调指令]: ${nodeCtx.custom_prompt}`
                : "";
            const allDirectives = [finalUserDirective, nodeTweak].filter(Boolean).join("\n");

            initialUserDirective = finalUserDirective;
            currentStepDirective =
              nodeTweak || `请作为【${node.role.name_zh}】，基于前置提炼素材执行当前任务。`;

            const pfx = "【用户当轮最高优先级指令 (Highest Priority Command)】\n";
            const mid = "\n\n【前置提炼素材】\n";
            if (finalUserDirective.trim()) {
              userPromptSpan = [pfx.length, pfx.length + finalUserDirective.length];
            }
            const upSecStart = pfx.length + allDirectives.length + mid.length;
            if (nodeCtx.upstream_text) {
              upstreamTextSpan = [upSecStart, upSecStart + nodeCtx.upstream_text.length];
              if (attachedDocsSection) {
                docsBaseOffsetInPrompt = upSecStart + nodeCtx.upstream_text.length + 2;
              }
            } else if (attachedDocsSection) {
              docsBaseOffsetInPrompt = upSecStart;
            }
            promptContent = `${pfx}${allDirectives}${mid}${upstreamSections}`;
            if (
              isIncrementalRefinement &&
              refinementBackground &&
              !upstreamSections.includes(refinementBackground)
            ) {
              const histPfx = "\n\n【跨轮/跨分支历史背景补充】\n";
              const histStart = promptContent.length + histPfx.length;
              promptContent += `${histPfx}${refinementBackground}`;
              historyContextSpan = [histStart, histStart + refinementBackground.length];
            }
          } else {
            // Case C: Single-Node DAG (in_degree === 0 && out_degree === 0)
            if (isIncrementalRefinement) {
              systemPrompt =
                `You are NanoMesh Worker Role: ${node.role.name_zh}.\n` +
                `你当前承担对前置任务成果的【增量修改、翻译与跨分支融合 (Incremental Refinement)】职责。\n\n` +
                `【核心执行守则】：\n` +
                `1. 增量重构与修改：你必须以【前序产物基础素材】为内容基准，严格贯彻【用户当轮最高优先级指令】进行精准处理（如多语言重构、风格润色、补充扩写、要点提炼等）。\n` +
                `2. 语言严格遵从：若【用户当轮最高优先级指令】明确指定了输出语言（例如“使用英文回复我”、“用英文描述”、“Translate to English”等），你必须无条件将基础素材全部重构并以该指定语言输出！严禁依然输出原语言（如中文）！\n` +
                `3. 零元语言自白：严禁输出“基于您的要求”、“遵从上下文约束”等任何自我说明或元分析，直接交付排版优美、层次清晰的 Markdown 最终成品。`;

              if (nodeCtx.compensation_prompt) {
                systemPrompt += `\n${nodeCtx.compensation_prompt}`;
              }
              systemPrompt += buildConstraintDirective(
                nodeCtx.target_language,
                nodeCtx.output_style
              );

              const nodeTweak =
                nodeCtx.custom_prompt && nodeCtx.custom_prompt !== refinementUserQuery
                  ? `[节点特定微调指令]: ${nodeCtx.custom_prompt}`
                  : "";
              const userDirectives = [refinementUserQuery, nodeTweak].filter(Boolean).join("\n");

              const p1 = "【用户当轮最高优先级指令 (Highest Priority Command)】\n";
              const p2 = "\n\n【前序产物基础素材 (待处理素材)】\n";
              if (refinementUserQuery.trim()) {
                userPromptSpan = [p1.length, p1.length + refinementUserQuery.length];
              }
              const histStart = p1.length + userDirectives.length + p2.length;
              if (refinementBackground.trim()) {
                historyContextSpan = [histStart, histStart + refinementBackground.length];
              }
              if (attachedDocsSection) {
                docsBaseOffsetInPrompt = histStart + refinementBackground.length + 2;
              }
              promptContent =
                `${p1}${userDirectives}` +
                `${p2}${refinementBackground}` +
                (attachedDocsSection ? `\n\n${attachedDocsSection}` : "");
            } else {
              systemPrompt =
                `You are NanoMesh Worker Role: ${node.role.name_zh}.\n` +
                `【核心执行守则】：\n` +
                `1. 语言遵从：若用户指令指定了特定输出语言（如英文、中文等），必须严格以该指定语言输出！\n` +
                `2. 零元语言自白：严禁输出“基于上下文约束”、“根据您的要求”等任何客套自白或元分析，直接输出业务结果。\n` +
                `3. 直接输出成品：直接以排版优美的 Markdown 格式输出。`;
              if (nodeCtx.compensation_prompt) {
                systemPrompt += `\n${nodeCtx.compensation_prompt}`;
              }
              systemPrompt += buildConstraintDirective(
                nodeCtx.target_language,
                nodeCtx.output_style
              );

              if (attachedDocsSection) {
                const sep = "\n\n【用户指令】\n";
                docsBaseOffsetInPrompt = 0;
                const uStart = attachedDocsSection.length + sep.length;
                promptContent = `${attachedDocsSection}${sep}${envelope.instruction_payload}`;
                if (envelope.instruction_payload.trim()) {
                  userPromptSpan = [uStart, uStart + envelope.instruction_payload.length];
                }
              } else {
                promptContent = envelope.instruction_payload;
                if (envelope.instruction_payload.trim()) {
                  userPromptSpan = [0, envelope.instruction_payload.length];
                }
              }
              if (nodeCtx.custom_prompt) {
                promptContent += `\n\n[User Custom Directive]:\n${nodeCtx.custom_prompt}`;
              }
            }
          }

          const buildCompactedSystemPrompt = (baseSys: string, model: ModelMetadata): string => {
            const modelWindow = model.context_window || 4096;
            const reserveOut = model.inference_target === "browser" ? 512 : 1024;
            if (
              estimateInputTokensFromTexts([baseSys]) + 128 >
              inputTokenBudget(modelWindow, reserveOut)
            ) {
              return [
                "NanoMesh: " + node.role.name_zh,
                "按指定语言直接输出本岗位结果，省略内部说明。",
                nodeCtx.compensation_prompt,
                buildConstraintDirective(nodeCtx.target_language, nodeCtx.output_style)
              ]
                .filter(Boolean)
                .join("\n");
            }
            return baseSys;
          };
          const rawSystemPrompt = systemPrompt;
          systemPrompt = buildCompactedSystemPrompt(rawSystemPrompt, node.selected_model);
          const currentRoundGeneratedMap = new Map(
            currentBundle.generated_media.map((gm) => [gm.asset_id, gm])
          );
          const upstreamTextSourceNodeIds: string[] = [];
          if (nodeCtx.is_downstream && nodeCtx.upstream_text && nodeCtx.upstream_text.trim()) {
            upstreamTextSourceNodeIds.push(
              ...parents.filter(
                (id) => nodeOutputs.get(id)?.text || (parents.length === 1 && stepUpstreamOutput)
              )
            );
          }

          const claimedInputsList: NodeInputFact[] = [];
          if (userPromptSpan) {
            claimedInputsList.push({ source_node_id: "__ORIGIN__", kind: "user_prompt" });
          }
          for (const depId of upstreamTextSourceNodeIds) {
            claimedInputsList.push({ source_node_id: depId, kind: "upstream_text" });
          }
          if (historyContextSpan) {
            claimedInputsList.push({ source_node_id: "__HISTORY__", kind: "history_context" });
          }
          for (const claimedAsset of nodeCtx.claimed_assets) {
            if (!claimedAsset.asset_id || claimedAsset.asset_id === "virtual-text-asset") continue;
            const resolved = resolveAssetInputOrigin(
              claimedAsset,
              currentRoundGeneratedMap,
              envelope.round_index
            );
            claimedInputsList.push({
              source_node_id: resolved.source_node_id,
              kind: resolved.kind,
              asset_id: claimedAsset.asset_id,
              filename: truncateShortFilename(claimedAsset.filename),
              modality: claimedAsset.modality
            });
          }
          const claimedInputs = dedupeNodeInputFacts(claimedInputsList);

          // Compute input digest including mounted asset provenance & inherited context slices
          const assetDigests = nodeCtx.claimed_assets
            .map((a) =>
              node.role.original_media
                ? JSON.stringify([node.role.original_media, a.asset_id, a.source_digest])
                : a.source_digest
            )
            .join("|");
          const contextDigest = (
            await Promise.all(
              inheritedSlices.map(async (s) => {
                const summaryHash = await computeSha256Hex(s.summary || "");
                return `${s.branch_id}:${s.commit_id || ""}:r${s.revision ?? 0}:${summaryHash}`;
              })
            )
          ).join("|");
          const inputDigest = JSON.stringify([nodeCtx.upstream_text, assetDigests, contextDigest]);
          const fullPrompt = [nodeCtx.compensation_prompt, nodeCtx.injected_prompt, promptContent]
            .filter(Boolean)
            .join("\n");

          // Deterministic Signature Check (scoped strictly to user_id + session_id)
          const scopedUserId = options.userId || envelope.user_id || "anonymous";
          const scopedSessionId = options.sessionId || envelope.session_id || "default-session";
          const cacheConstraintCtx = {
            systemPrompt,
            targetLanguage: nodeCtx.target_language,
            outputStyle: nodeCtx.output_style
          };
          let prepaidHandover = false;
          let cacheKey = await computeDeterministicSignature(
            node.role.role_id,
            node.selected_model.model_id,
            inputDigest,
            fullPrompt,
            scopedUserId,
            scopedSessionId,
            dag.node_cache_version === 2 ? node.selected_model : undefined,
            cacheConstraintCtx
          );

          // Verify claimed asset ownership BEFORE any cache lookup or R2 read
          for (const claimedAsset of nodeCtx.claimed_assets) {
            await assertAssetAuthorized(claimedAsset);
          }

          const isTailNode =
            (node.stage_group !== "evidence_prep" && node.role.out_degree === 0) ||
            idx === dag.nodes.length - 1;

          sendEvent("node_start", {
            node_id: nodeId,
            role_id: node.role.role_id,
            role_name: node.role.name_zh,
            role_name_en: node.role.name_en,
            node_index: idx,
            model_name: node.selected_model.display_name,
            model_id: node.selected_model.model_id,
            inference_target: node.selected_model.inference_target || "cloud",
            exec_mode: isParallelMember ? "parallel" : "sequential",
            parallel_group: node.parallel_group,
            claimed_assets_count: nodeCtx.claimed_assets.length,
            claimed_inputs: claimedInputs
          });

          async function persistAndEmitGeneratedImage(
            imageBuffer: ArrayBuffer,
            sourceLabel: string,
            usedPrompt: string,
            executingModel: ModelMetadata,
            assertCandidateRunning: () => void,
            onProducedMedia?: (artifact: MediaArtifact) => void
          ): Promise<string> {
            assertBatchRunning();
            const { mimeType, extension } = getSupportedImageFormat(imageBuffer);
            if (!env.R2) throw new Error("图像生成需要已绑定的 R2");
            const imgDigestHex = await computeSha256BytesHex(imageBuffer);
            assertCandidateRunning();
            assertBatchRunning();
            const generatedAssetId = crypto.randomUUID();
            const safeUserId = options.userId || envelope.user_id || "anonymous";
            const cleanSessionId = (envelope.session_id || "session")
              .replace(/[^a-zA-Z0-9_-]/g, "_")
              .slice(0, 64);
            const newAssetKey = `tmp/${safeUserId}/${cleanSessionId}/${generatedAssetId}.${extension}`;
            if (options.onRegisterStagingAsset) {
              await options.onRegisterStagingAsset({
                assetId: generatedAssetId,
                modality: "image",
                mimeType,
                r2Key: newAssetKey,
                fileSize: imageBuffer.byteLength
              });
            }
            assertCandidateRunning();
            assertBatchRunning();
            await env.R2.put(newAssetKey, imageBuffer, {
              httpMetadata: { contentType: mimeType },
              customMetadata: {
                userId: safeUserId,
                sessionId: envelope.session_id,
                assetId: generatedAssetId,
                roleId: node.role.role_id
              }
            });
            assertCandidateRunning();
            assertBatchRunning();
            const shortFilename =
              truncateShortFilename(`${generatedAssetId}.${extension}`) ||
              `${generatedAssetId}.${extension}`;
            const mediaArtifact: MediaArtifact = {
              asset_id: generatedAssetId,
              modality: "image",
              mime_type: mimeType,
              file_size: imageBuffer.byteLength,
              r2_key: newAssetKey,
              source_digest: imgDigestHex,
              producer_node_id: nodeId,
              filename: shortFilename
            };
            currentBundle.generated_media.push(mediaArtifact);
            if (onProducedMedia) onProducedMedia(mediaArtifact);

            hasEmittedTokens = true;
            hasBillableWork = true;
            inFlightNodeCost = Math.max(
              inFlightNodeCost,
              calculateExpectedNodeCost(executingModel)
            );
            sendEvent("asset_chunk", {
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              asset_id: generatedAssetId,
              filename: shortFilename,
              modality: "image",
              mime_type: mimeType,
              file_size: imageBuffer.byteLength,
              r2_key: newAssetKey,
              asset_status: "staging",
              preview_url: `/api/assets/${generatedAssetId}?key=${encodeURIComponent(newAssetKey)}`
            });

            return `[${sourceLabel}: ${generatedAssetId}.${extension} (体积: ${(imageBuffer.byteLength / 1024).toFixed(1)} KB)]\n提示词: ${usedPrompt}`;
          }

          const buildPromptTextActualInputs = (
            contextWindow: number,
            maxOutputTokens: number,
            effectiveSystemPrompt: string = systemPrompt
          ): NodeInputFact[] => {
            const facts: NodeInputFact[] = [];
            const keptPromptRanges: Array<[number, number]> = [
              computeContextWindowKeptRange(
                effectiveSystemPrompt,
                promptContent,
                contextWindow,
                maxOutputTokens
              )
            ];
            if (userPromptSpan && evaluateSpanCoverage(userPromptSpan, keptPromptRanges)) {
              facts.push({ source_node_id: "__ORIGIN__", kind: "user_prompt" });
            }
            if (upstreamTextSpan && evaluateSpanCoverage(upstreamTextSpan, keptPromptRanges)) {
              for (const depId of upstreamTextSourceNodeIds) {
                facts.push({ source_node_id: depId, kind: "upstream_text" });
              }
            }
            if (historyContextSpan && evaluateSpanCoverage(historyContextSpan, keptPromptRanges)) {
              facts.push({ source_node_id: "__HISTORY__", kind: "history_context" });
            }
            if (docsBaseOffsetInPrompt !== null && docSpansInAttachedSection.length > 0) {
              for (const sp of docSpansInAttachedSection) {
                const cov = evaluateSpanCoverage(
                  [docsBaseOffsetInPrompt + sp.start, docsBaseOffsetInPrompt + sp.end],
                  keptPromptRanges
                );
                if (!cov) continue;
                const resolved = resolveAssetInputOrigin(
                  sp.asset,
                  currentRoundGeneratedMap,
                  envelope.round_index
                );
                facts.push({
                  source_node_id: resolved.source_node_id,
                  kind: "document_text",
                  asset_id: sp.asset.asset_id,
                  filename: truncateShortFilename(sp.asset.filename),
                  modality: sp.asset.modality,
                  coverage: mergeCoverage(sp.preGuardCoverage, cov) || cov
                });
              }
            }
            return dedupeNodeInputFacts(facts);
          };

          const canFitSystemPromptInWindow = (
            model: ModelMetadata,
            reserveOutputTokens: number
          ): { ok: boolean; systemPrompt: string } => {
            const candidateSys = buildCompactedSystemPrompt(rawSystemPrompt, model);
            const limit = inputTokenBudget(model.context_window || 4096, reserveOutputTokens);
            if (
              promptContent &&
              estimateInputTokensFromTexts([candidateSys, promptContent]) > limit &&
              estimateInputTokensFromTexts([candidateSys, foldNotice]) >= limit
            ) {
              return { ok: false, systemPrompt: candidateSys };
            }
            return { ok: true, systemPrompt: candidateSys };
          };

          async function dispatchBrowserNodeExecution(
            browserModel: ModelMetadata,
            isFailoverDispatch: boolean,
            remainingStandbyCount: number
          ): Promise<{ handedOver: boolean }> {
            const browserContextWindow = browserModel.context_window || 4096;
            const browserSysPrompt = buildCompactedSystemPrompt(rawSystemPrompt, browserModel);
            const { systemPrompt: guardedBrowserSysPrompt, promptContent: guardedBrowserPrompt } =
              applyContextWindowGuard(browserSysPrompt, promptContent, browserContextWindow, 512);
            const browserPromptActualInputs = buildPromptTextActualInputs(
              browserContextWindow,
              512,
              browserSysPrompt
            );
            const serializedClaimed = nodeCtx.claimed_assets.map((a) => {
              const resolved = resolveAssetInputOrigin(
                a,
                currentRoundGeneratedMap,
                envelope.round_index
              );
              return {
                asset_id: a.asset_id,
                modality: a.modality,
                mime_type: a.mime_type,
                file_size: a.file_size,
                r2_key: a.r2_key,
                source_digest: a.source_digest,
                ...(a.filename ? { filename: truncateShortFilename(a.filename) } : {}),
                ...(a.origin ? { origin: a.origin } : {}),
                source_node_id: resolved.source_node_id,
                input_kind: resolved.kind
              };
            });

            const dispatchedBrowserMeta: DispatchedBrowserHandshakeMeta = {
              node_id: nodeId,
              consumed_before: consumedBefore,
              step_index: idx,
              model_id: browserModel.model_id,
              model_name: browserModel.display_name,
              was_failover:
                isFailoverDispatch ||
                browserModel.model_id !== node.selected_model.model_id ||
                (failedModelIdsByNode[nodeId]?.length ?? 0) > 0
            };

            const handoverSeconds = browserModel.model_id === "browser-janus-pro-1b" ? 900 : 300;
            if (leaseLost) throw new Error("会话执行占用已失效");
            if (isTailNode) {
              await settlePhaseCreditsBeforeHandover(idx);
              let continuationToken: string | undefined = undefined;
              let handshakeId: string | undefined = undefined;
              if (remainingStandbyCount > 0) {
                const creds = await issueHandoverCredentials(
                  idx + 1,
                  handoverSeconds,
                  dispatchedBrowserMeta
                );
                handshakeId = creds.handshakeId;
                continuationToken = creds.continuationToken;
              } else if (
                currentBundle.generated_media.length > 0 ||
                perceptualCacheUpdates.length > 0 ||
                nodeOutputs.size > 0
              ) {
                await persistHandoverBundleState();
              }
              const clientCommitToken = options.onIssueBrowserTailToken
                ? await options.onIssueBrowserTailToken()
                : undefined;
              tailDispatchedToBrowser = true;

              sendEvent("client_exec_request", {
                node_id: nodeId,
                role_id: node.role.role_id,
                role_name: node.role.name_zh,
                role_name_en: node.role.name_en,
                model_id: browserModel.model_id,
                model_name: browserModel.display_name,
                endpoint: browserModel.endpoint,
                browser_revision: browserModel.browser_revision,
                input_modalities: node.role.in_modalities,
                output_modalities: node.role.out_modalities,
                system_prompt: guardedBrowserSysPrompt,
                user_prompt: guardedBrowserPrompt,
                raw_upstream_output: nodeCtx.upstream_text,
                is_tail_node: true,
                ...(dispatchedBrowserMeta.was_failover ? { was_failover: true } : {}),
                run_id: options.runId,
                client_commit_token: clientCommitToken,
                handshake_id: handshakeId,
                continuation_token: continuationToken,
                claimed_assets: serializedClaimed,
                claimed_inputs: claimedInputs,
                prompt_actual_inputs: browserPromptActualInputs
              });
              return { handedOver: false };
            }

            await settlePhaseCreditsBeforeHandover(idx);
            const { handshakeId, continuationToken } = await issueHandoverCredentials(
              idx + 1,
              handoverSeconds,
              dispatchedBrowserMeta
            );
            sendEvent("dag_handover", {
              handshake_id: handshakeId,
              continuation_token: continuationToken,
              current_step: idx,
              next_step: idx + 1,
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              role_name_en: node.role.name_en,
              model_id: browserModel.model_id,
              model_name: browserModel.display_name,
              endpoint: browserModel.endpoint,
              browser_revision: browserModel.browser_revision,
              input_modalities: node.role.in_modalities,
              output_modalities: node.role.out_modalities,
              system_prompt: guardedBrowserSysPrompt,
              user_prompt: guardedBrowserPrompt,
              raw_upstream_output: nodeCtx.upstream_text,
              is_tail_node: false,
              ...(dispatchedBrowserMeta.was_failover ? { was_failover: true } : {}),
              run_id: options.runId,
              expires_in: handoverSeconds,
              claimed_assets: serializedClaimed,
              claimed_inputs: claimedInputs,
              prompt_actual_inputs: browserPromptActualInputs
            });
            return { handedOver: true };
          }

          let primaryBrowserOverflowError: string | null = null;
          if (node.selected_model.inference_target === "browser") {
            const primaryBrowserFit = canFitSystemPromptInWindow(node.selected_model, 512);
            if (!primaryBrowserFit.ok) {
              const hasViableStandby =
                options.allowStandbyFailover !== false &&
                (node.standby_models || []).some(
                  (m) => m && m.endpoint && m.model_id !== node.selected_model.model_id
                );
              if (!hasViableStandby) {
                throw new Error("模型上下文不足，无法容纳系统提示词");
              }
              primaryBrowserOverflowError = "模型上下文不足，无法容纳系统提示词";
            } else if (isTailNode) {
              const hasCloudStandby =
                options.allowStandbyFailover !== false &&
                (node.standby_models || []).some((m) => m.inference_target !== "browser");
              await dispatchBrowserNodeExecution(
                node.selected_model,
                false,
                hasCloudStandby ? 1 : 0
              );
              return { output: "", handedOver: false };
            } else {
              // Intermediate Browser Node!
              const supportsHandover = options.clientCapabilities?.webgpu_handover_v3 ?? true;
              if (!supportsHandover) {
                // Legacy client without webgpu_handover_v3 fallback
                const cloudStandby =
                  options.allowStandbyFailover !== false
                    ? node.standby_models.find((m) => m.inference_target !== "browser")
                    : undefined;
                if (cloudStandby) {
                  const standbyCost = calculateExpectedNodeCost(cloudStandby);
                  if (standbyCost > 0) {
                    if (
                      !(await reserveAdditional(
                        standbyCost,
                        "handover:" + nodeId + ":" + cloudStandby.model_id
                      ))
                    ) {
                      const errMessage = `当前可用积分不足，无法降级调用云端备用模型【${cloudStandby.display_name}】（需 ${standbyCost} 积分），请先充值。`;
                      sendEvent("error", {
                        code: "insufficient_quota",
                        error_code: "insufficient_quota",
                        message: errMessage
                      });
                      if (options.hasPreDeducted) {
                        await refundReservedCredit();
                      }
                      if (options.onFinishWithoutCommit) {
                        await options.onFinishWithoutCommit({
                          outcome: "FAILED",
                          failureStatus: 402,
                          failureCode: "insufficient_quota",
                          failureMessage: errMessage
                        });
                      }
                      return { output: "", handedOver: true };
                    }
                  }

                  prepaidHandover = true;
                  node.selected_model = cloudStandby;
                  cacheKey = await computeDeterministicSignature(
                    node.role.role_id,
                    node.selected_model.model_id,
                    inputDigest,
                    fullPrompt,
                    scopedUserId,
                    scopedSessionId,
                    dag.node_cache_version === 2 ? node.selected_model : undefined,
                    {
                      ...cacheConstraintCtx,
                      systemPrompt: buildCompactedSystemPrompt(rawSystemPrompt, node.selected_model)
                    }
                  );
                } else {
                  const errMessage = `客户端未支持 WebGPU 中间握手协议，且未找到可用的云端备用模型。`;
                  sendEvent("error", { message: errMessage });
                  if (options.hasPreDeducted) {
                    await refundReservedCredit();
                  }
                  if (options.onFinishWithoutCommit) {
                    await options.onFinishWithoutCommit({
                      outcome: "FAILED",
                      failureStatus: 422,
                      failureCode: "missing_cloud_standby",
                      failureMessage: errMessage
                    });
                  }
                  return { output: "", handedOver: true };
                }
              } else {
                await dispatchBrowserNodeExecution(node.selected_model, false, 1);
                return { output: "", handedOver: true };
              }
            }
          }

          let nodeOutput = "";
          let verifiedSensoryInput = false;
          let actualExecutingModel: ModelMetadata = node.selected_model;
          let nodeCost = 0;
          const roleProducesImage = node.role.out_modalities.includes("image");
          const roleRequiresImage =
            roleProducesImage && node.role.out_modalities.every((modality) => modality === "image");
          // The result cache stores text only, so it cannot deliver a generated image.
          const cachedOutput =
            primaryBrowserOverflowError || roleProducesImage || producesImage(node.selected_model)
              ? null
              : await lookupDeterministicCache(env, cacheKey, scopedUserId, scopedSessionId);

          if (cachedOutput) {
            // Cache Hit: 0 cost, instant return!
            nodeOutput = cachedOutput;
            if (isTailNode) {
              sendEvent("text_chunk", {
                node_id: nodeId,
                role_id: node.role.role_id,
                chunk: nodeOutput,
                cache_hit: true
              });
            }
            sendEvent("node_complete", {
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              role_name_en: node.role.name_en,
              model_id: node.selected_model.model_id,
              model_name: node.selected_model.display_name,
              exec_mode: "cached",
              was_failover: (failedModelIdsByNode[nodeId]?.length ?? 0) > 0,
              node_index: idx,
              duration_ms: Date.now() - nodeStartTime,
              cache_hit: true,
              cache_source: "deterministic_cache",
              actual_inputs: [],
              actual_outputs: dedupeNodeOutputFacts([
                {
                  producer_node_id: nodeId,
                  kind: "text",
                  cache_source: "deterministic_cache"
                }
              ]),
              cost: 0
            });
          } else {
            // Cache Miss: Perform Execution
            // 2. Fetch authorized image / audio raw bytes from R2 lazily (defer Base64 encoding until a candidate needs it)
            let imageBytes: Uint8Array | null = null;
            const imageAssets = nodeCtx.claimed_assets.filter((a) => a.modality === "image");
            const imageAsset = imageAssets[0];
            const loadedImageAssets: AssetDescriptor[] = [];
            const extraImageRaws: Array<{ bytes: Uint8Array; mimeType: string }> = [];
            let nodeHeldMediaBytes = 0;
            let totalImageBytes = 0;
            let isExecutionSuccess = false;
            let didStreamChunks = false;
            let winningActualInputs: NodeInputFact[] = [];
            let winningActualOutputs: NodeOutputFact[] = [];

            try {
              for (let imgIdx = 0; imgIdx < imageAssets.length; imgIdx++) {
                const curImgAsset = imageAssets[imgIdx];
                const fetchedImg = await fetchAuthorizedR2MediaBytes(
                  curImgAsset,
                  "图像",
                  15 * 1024 * 1024,
                  fetchAbortSignal
                );
                if (fetchedImg) {
                  loadedImageAssets.push(curImgAsset);
                  totalImageBytes += fetchedImg.bytes.byteLength;
                  nodeHeldMediaBytes += fetchedImg.reservedBytes;
                  if (!imageBytes) {
                    imageBytes = fetchedImg.bytes;
                  } else {
                    extraImageRaws.push({
                      bytes: fetchedImg.bytes,
                      mimeType: curImgAsset.mime_type || "image/jpeg"
                    });
                  }
                }
              }

              // 2b. Fetch audio from R2 bucket if required
              const audioAsset = nodeCtx.claimed_assets.find((a) => a.modality === "audio");
              const fetchedAudio = audioAsset
                ? await fetchAuthorizedR2MediaBytes(
                    audioAsset,
                    "音频",
                    25 * 1024 * 1024,
                    fetchAbortSignal
                  )
                : null;
              const audioBytes = fetchedAudio ? fetchedAudio.bytes : null;
              if (fetchedAudio) {
                nodeHeldMediaBytes += fetchedAudio.reservedBytes;
              }

              // Lazy Base64 cache: only encoded when an HTTP or Moondream candidate actually runs
              let cachedImageB64: string | null | undefined = undefined;
              let cachedExtraImagesB64: Array<{ b64: string; mimeType: string }> | undefined =
                undefined;
              let cachedAudioB64: string | null | undefined = undefined;
              const getLazyImageB64 = (): string | null => {
                if (cachedImageB64 === undefined) {
                  cachedImageB64 = imageBytes
                    ? `data:${imageAsset?.mime_type || "image/jpeg"};base64,${arrayBufferToBase64(
                        imageBytes.buffer.slice(
                          imageBytes.byteOffset,
                          imageBytes.byteOffset + imageBytes.byteLength
                        ) as ArrayBuffer
                      )}`
                    : null;
                }
                return cachedImageB64;
              };
              const getLazyExtraImagesB64 = (): Array<{ b64: string; mimeType: string }> => {
                if (cachedExtraImagesB64 === undefined) {
                  cachedExtraImagesB64 = extraImageRaws.map((item) => ({
                    b64: `data:${item.mimeType};base64,${arrayBufferToBase64(
                      item.bytes.buffer.slice(
                        item.bytes.byteOffset,
                        item.bytes.byteOffset + item.bytes.byteLength
                      ) as ArrayBuffer
                    )}`,
                    mimeType: item.mimeType
                  }));
                }
                return cachedExtraImagesB64;
              };
              const getLazyAudioB64 = (): string | null => {
                if (cachedAudioB64 === undefined) {
                  cachedAudioB64 = audioBytes
                    ? `data:${audioAsset?.mime_type || "audio/wav"};base64,${arrayBufferToBase64(
                        audioBytes.buffer.slice(
                          audioBytes.byteOffset,
                          audioBytes.byteOffset + audioBytes.byteLength
                        ) as ArrayBuffer
                      )}`
                    : null;
                }
                return cachedAudioB64;
              };

              // 2c. Worker heap safety guard: Combined multimodal payload limit
              const combinedAssetsBytes =
                totalImageBytes + (audioBytes ? audioBytes.byteLength : 0);
              if (combinedAssetsBytes > 25 * 1024 * 1024) {
                throw new Error(
                  "当前节点认领的多模态资产合并体积超过 25MB 内存安全上限，已拒绝加载以防止 Worker 内存溢出。"
                );
              }

              // 3. Fail-fast check: only require image/audio when the role requires it, media was claimed,
              // or the selected model is purely sensory (cannot accept text). Multimodal ["image","text"] models
              // serving a text-only role with no claimed media must execute in text mode without throwing.
              const selectedModelIn =
                node.selected_model.in_modalities ?? node.selected_model.modalities;
              const modelSupportsText =
                selectedModelIn.includes("text") || selectedModelIn.includes("text_doc");
              const isImageNode =
                node.role.in_modalities.includes("image") ||
                !!imageAsset ||
                (selectedModelIn.includes("image") && !modelSupportsText);
              if (isImageNode && !imageBytes) {
                throw new Error(
                  `工作流执行中断：岗位【${node.role.name_zh}】强依赖图像资产输入，但未能检索到图片实体（R2 Key: ${imageAsset?.r2_key || "未指定"}）。严禁越权降级或跳过执行。`
                );
              }

              // 3b. Fail-fast check: same sensory-necessity rule for audio assets
              const isAudioNode =
                node.role.in_modalities.includes("audio") ||
                !!audioAsset ||
                (selectedModelIn.includes("audio") && !modelSupportsText);
              if (isAudioNode && !audioBytes) {
                throw new Error(
                  `工作流执行中断：岗位【${node.role.name_zh}】强依赖音频资产输入，但未能检索到音频实体（R2 Key: ${audioAsset?.r2_key || "未指定"}）。严禁越权降级或跳过执行。`
                );
              }

              // 4. Candidate Models: ordered pool composed of Primary model followed by Standby models.
              // Top2/Top3 failover applies ONLY to automatic orchestration; switch_model / retry stays strictly pinned.
              const candidateModels: ModelMetadata[] = (
                options.allowStandbyFailover === false
                  ? [node.selected_model]
                  : [node.selected_model, ...node.standby_models]
              ).filter(
                (m, i, arr) =>
                  m && m.endpoint && arr.findIndex((x) => x.model_id === m.model_id) === i
              );

              // 5. Execute candidate pool sequentially (Primary -> Standby Failover when permitted)
              actualExecutingModel = node.selected_model;
              const candidateErrors: string[] = [];
              let reservedForCurrentNode =
                (prepaidHandover || phasePrepaid) &&
                node.selected_model.inference_target !== "browser"
                  ? calculateExpectedNodeCost(node.selected_model)
                  : 0;

              for (let attemptIdx = 0; attemptIdx < candidateModels.length; attemptIdx++) {
                assertBatchRunning();
                if (fetchAbortSignal.aborted) {
                  const abortErr = new Error("Aborted");
                  abortErr.name = "AbortError";
                  throw abortErr;
                }
                const currentCandidate = candidateModels[attemptIdx];
                const endpoint = currentCandidate.endpoint;
                const candidateProducesImage = producesImage(currentCandidate);
                let candidateDidStreamChunks = false;

                if (attemptIdx === 0 && primaryBrowserOverflowError) {
                  recordNodeFailedModel(nodeId, currentCandidate.model_id);
                  candidateErrors.push(
                    `[${currentCandidate.display_name}]: ${primaryBrowserOverflowError}`
                  );
                  continue;
                }

                // Incremental pre-deduction guard for pricier standby cloud models (prevents 1-credit failover abuse)
                // and primary on-demand reservation after zero-credit cache-pass-through miss.
                if (
                  (attemptIdx > 0 || !!options.billingRunId) &&
                  currentCandidate.inference_target !== "browser"
                ) {
                  const candidateCost = calculateExpectedNodeCost(currentCandidate);
                  if (candidateCost > reservedForCurrentNode) {
                    const extraCostNeeded = candidateCost - reservedForCurrentNode;
                    if (
                      !(await reserveAdditional(
                        extraCostNeeded,
                        (attemptIdx ? "standby:" : "primary:") +
                          nodeId +
                          ":" +
                          currentCandidate.model_id
                      ))
                    ) {
                      if (attemptIdx === 0) {
                        const quotaMsg = `可用积分不足，执行岗位【${node.role.name_zh}】需预扣 ${extraCostNeeded} 积分，请先充值额度。`;
                        quotaFailure = {
                          code: "insufficient_quota",
                          status: 403,
                          message: quotaMsg
                        };
                        throw new Error(quotaMsg);
                      }
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 可用积分不足（容灾升级需补足 ${extraCostNeeded} 积分）`
                      );
                      continue;
                    }
                    reservedForCurrentNode += extraCostNeeded;
                  }
                }

                assertBatchRunning();
                // Dynamic client-side delegation protocol:
                // If candidate is a client-side WebGPU model, dispatch via client delegation protocol
                if (currentCandidate.inference_target === "browser") {
                  if (isParallelMember) {
                    candidateErrors.push(
                      `[${currentCandidate.display_name}]: 并行批次节点禁止中途交接至浏览器端侧，跳过该备用模型`
                    );
                    continue;
                  }
                  const supportsWebGPU = options.clientCapabilities?.webgpu_handover_v3 !== false;
                  const revisionUnsupported =
                    currentCandidate.browser_revision &&
                    !options.clientCapabilities?.browser_model_revision;
                  if (!supportsWebGPU || revisionUnsupported) {
                    const reason = revisionUnsupported
                      ? "请刷新页面以支持固定版本的浏览器模型"
                      : "客户端未声明支持 WebGPU 端侧推理";
                    candidateErrors.push(
                      `[${currentCandidate.display_name}]: ${reason}，跳过该备用模型`
                    );
                    continue;
                  }
                  if (!canFitSystemPromptInWindow(currentCandidate, 512).ok) {
                    recordNodeFailedModel(nodeId, currentCandidate.model_id);
                    candidateErrors.push(
                      `[${currentCandidate.display_name}]: 模型上下文不足，无法容纳系统提示词`
                    );
                    continue;
                  }

                  // Symmetrical Failover Event
                  const previousCandidate =
                    attemptIdx > 0 ? candidateModels[attemptIdx - 1] : node.selected_model;
                  sendEvent("node_failover", {
                    node_id: nodeId,
                    role_id: node.role.role_id,
                    role_name: node.role.name_zh,
                    failed_model: previousCandidate.display_name,
                    failed_model_id: previousCandidate.model_id,
                    fallback_model: currentCandidate.display_name,
                    fallback_model_id: currentCandidate.model_id,
                    attempt: attemptIdx + 1,
                    total_candidates: candidateModels.length,
                    reason_zh: `首选云端节点【${previousCandidate.display_name}】故障，全对称自由流转至端侧 WebGPU 备用模型【${currentCandidate.display_name}】`,
                    reason_en: `Primary cloud node [${previousCandidate.display_name}] failed, symmetric failover to client WebGPU standby model [${currentCandidate.display_name}]`
                  });

                  const remainingCloudStandbyCount = candidateModels
                    .slice(attemptIdx + 1)
                    .filter((m) => m.inference_target !== "browser").length;
                  const dispatchRes = await dispatchBrowserNodeExecution(
                    currentCandidate,
                    true,
                    remainingCloudStandbyCount
                  );
                  if (isTailNode) {
                    actualExecutingModel = currentCandidate;
                    node.selected_model = currentCandidate;
                    isExecutionSuccess = true;
                    break;
                  }
                  if (dispatchRes.handedOver) {
                    return { output: "", handedOver: true }; // Gracefully yield worker execution immediately!
                  }
                }

                if (!env.AI && !endpoint.startsWith("http")) break;

                // Transparent failover notice: notify frontend explicitly when falling back to Standby models
                if (attemptIdx > 0) {
                  const previousCandidate = candidateModels[attemptIdx - 1];
                  sendEvent("node_failover", {
                    node_id: nodeId,
                    role_id: node.role.role_id,
                    role_name: node.role.name_zh,
                    failed_model: previousCandidate.display_name,
                    failed_model_id: previousCandidate.model_id,
                    fallback_model: currentCandidate.display_name,
                    fallback_model_id: currentCandidate.model_id,
                    attempt: attemptIdx + 1,
                    total_candidates: candidateModels.length,
                    reason_zh: `首选算力节点【${previousCandidate.display_name}】响应超时或不可用，透明故障转移至仲裁备选节点【${currentCandidate.display_name}】`,
                    reason_en: `Primary node [${previousCandidate.display_name}] timed out or unavailable, transparent failover to standby node [${currentCandidate.display_name}]`
                  });
                }

                try {
                  // 1. Unified full-request context window guard & adaptive budget allocation
                  const candidateContextWindow = currentCandidate.context_window || 4096;
                  const candidateSysPrompt = buildCompactedSystemPrompt(
                    rawSystemPrompt,
                    currentCandidate
                  );
                  const { systemPrompt: guardedSysPrompt, promptContent: guardedPromptContent } =
                    applyContextWindowGuard(
                      candidateSysPrompt,
                      promptContent,
                      candidateContextWindow,
                      1024
                    );

                  const sanitizedUpstream = sanitizeLLMOutput(nodeCtx.upstream_text);
                  const rawRefinementBg =
                    isIncrementalRefinement && refinementBackground ? refinementBackground : "";
                  const fixedTokens = estimateInputTokensFromTexts([
                    guardedSysPrompt,
                    initialUserDirective,
                    currentStepDirective
                  ]);
                  const variableBudget = Math.max(
                    0,
                    inputTokenBudget(candidateContextWindow, 1024) - fixedTokens - 128
                  );
                  const combined = estimateInputTokensFromTexts([
                    attachedDocsSection,
                    sanitizedUpstream,
                    rawRefinementBg
                  ]);
                  const share = (text: string) =>
                    Math.floor((variableBudget * estimateInputTokensFromTexts([text])) / combined);
                  const fitPart = (text: string) => {
                    if (!text || combined <= variableBudget) return text.length;
                    const limit = share(text);
                    let lo = 0,
                      hi = text.length;
                    while (lo < hi) {
                      const mid = Math.ceil((lo + hi) / 2);
                      if (
                        estimateInputTokensFromTexts([applyAttentionSinkCompaction(text, mid)]) <=
                        limit
                      )
                        lo = mid;
                      else hi = mid - 1;
                    }
                    return lo;
                  };
                  const docsBudget = fitPart(attachedDocsSection);
                  const compact = (text: string, n: number) =>
                    n > 0 ? applyAttentionSinkCompaction(text, n) : "";
                  const budgetedDocs = compact(attachedDocsSection, docsBudget);
                  const compactedUpstream = compact(sanitizedUpstream, fitPart(sanitizedUpstream));
                  const budgetedRefinementBg = compact(rawRefinementBg, fitPart(rawRefinementBg));

                  const claimedMediaGenerated =
                    !!imageAsset &&
                    currentBundle.generated_media.some((gm) => gm.asset_id === imageAsset.asset_id);

                  const needsBase64Media =
                    endpoint.startsWith("http") || endpoint.includes("moondream");
                  const lazyImgB64 = needsBase64Media ? getLazyImageB64() : null;
                  const lazyExtraB64 = needsBase64Media ? getLazyExtraImagesB64() : [];
                  const lazyAudB64 = needsBase64Media ? getLazyAudioB64() : null;

                  const downstreamParts: DownstreamPromptParts = {
                    systemPrompt: guardedSysPrompt,
                    initialUserDirective,
                    sanitizedIntermediateOutput: compactedUpstream,
                    currentTaskDirective: currentStepDirective,
                    flatPromptContent: guardedPromptContent,
                    attachedDocsContent: budgetedDocs,
                    refinementBackground: budgetedRefinementBg || undefined,
                    imageB64: lazyImgB64 || undefined,
                    imageMimeType: imageAsset?.mime_type || "image/jpeg",
                    extraImages: lazyExtraB64.length > 0 ? lazyExtraB64 : undefined,
                    audioB64: lazyAudB64 || undefined,
                    audioMimeType: audioAsset?.mime_type || "audio/wav",
                    mediaFromUpstreamGeneration: claimedMediaGenerated
                  };

                  const builtMessages = buildDownstreamMessages(downstreamParts, currentCandidate);
                  assertBatchRunning();

                  const attemptGeneratedMedia: MediaArtifact[] = [];
                  const buildAttemptActualInputs = (
                    branch:
                      | "http_chat"
                      | "http_google_ai"
                      | "http_openai_image"
                      | "workers_ai_image_gen"
                      | "workers_ai_vision"
                      | "workers_ai_whisper"
                      | "workers_ai_text"
                  ): NodeInputFact[] => {
                    const facts: NodeInputFact[] = [];
                    const pushMediaAsset = (asset?: AssetDescriptor) => {
                      if (!asset || !asset.asset_id || asset.asset_id === "virtual-text-asset") {
                        return;
                      }
                      const resolved = resolveAssetInputOrigin(
                        asset,
                        currentRoundGeneratedMap,
                        envelope.round_index
                      );
                      facts.push({
                        source_node_id: resolved.source_node_id,
                        kind: resolved.kind,
                        asset_id: asset.asset_id,
                        filename: truncateShortFilename(asset.filename),
                        modality: asset.modality
                      });
                    };

                    if (branch === "workers_ai_whisper") {
                      if (audioBytes && audioAsset) pushMediaAsset(audioAsset);
                      return dedupeNodeInputFacts(facts);
                    }

                    const usesHeavyStructured =
                      (branch === "http_chat" ||
                        branch === "http_google_ai" ||
                        branch === "workers_ai_text") &&
                      currentCandidate.inference_target === "heavy" &&
                      compactedUpstream.trim().length > 0;

                    if (usesHeavyStructured) {
                      if (!isSensoryMaskedHead && initialUserDirective.trim()) {
                        facts.push({ source_node_id: "__ORIGIN__", kind: "user_prompt" });
                      }
                      for (const depId of upstreamTextSourceNodeIds) {
                        facts.push({ source_node_id: depId, kind: "upstream_text" });
                      }
                      if (
                        budgetedRefinementBg.trim() &&
                        !compactedUpstream.includes(budgetedRefinementBg)
                      ) {
                        facts.push({ source_node_id: "__HISTORY__", kind: "history_context" });
                      }
                      if (attachedDocsSection && docSpansInAttachedSection.length > 0) {
                        const docRanges = computeAttentionSinkRanges(
                          attachedDocsSection,
                          docsBudget
                        );
                        for (const sp of docSpansInAttachedSection) {
                          const cov = evaluateSpanCoverage([sp.start, sp.end], docRanges);
                          if (!cov) continue;
                          const resolved = resolveAssetInputOrigin(
                            sp.asset,
                            currentRoundGeneratedMap,
                            envelope.round_index
                          );
                          facts.push({
                            source_node_id: resolved.source_node_id,
                            kind: "document_text",
                            asset_id: sp.asset.asset_id,
                            filename: truncateShortFilename(sp.asset.filename),
                            modality: sp.asset.modality,
                            coverage: mergeCoverage(sp.preGuardCoverage, cov) || cov
                          });
                        }
                      }
                    } else {
                      facts.push(
                        ...buildPromptTextActualInputs(
                          candidateContextWindow,
                          1024,
                          candidateSysPrompt
                        )
                      );
                    }

                    if (branch === "http_chat" || branch === "http_google_ai") {
                      if (lazyImgB64 && loadedImageAssets[0]) {
                        pushMediaAsset(loadedImageAssets[0]);
                      }
                      for (let extraIdx = 0; extraIdx < lazyExtraB64.length; extraIdx++) {
                        if (loadedImageAssets[extraIdx + 1]) {
                          pushMediaAsset(loadedImageAssets[extraIdx + 1]);
                        }
                      }
                      if (lazyAudB64 && audioAsset) {
                        pushMediaAsset(audioAsset);
                      }
                    } else if (branch === "workers_ai_vision") {
                      if (loadedImageAssets[0]) pushMediaAsset(loadedImageAssets[0]);
                    }
                    return dedupeNodeInputFacts(facts);
                  };

                  const recordCandidateSuccess = (
                    branch:
                      | "http_chat"
                      | "http_google_ai"
                      | "http_openai_image"
                      | "workers_ai_image_gen"
                      | "workers_ai_vision"
                      | "workers_ai_whisper"
                      | "workers_ai_text"
                  ) => {
                    winningActualInputs = buildAttemptActualInputs(branch);
                    verifiedSensoryInput = winningActualInputs.some(
                      (f) => f.asset_id && (f.kind === "raw_media" || f.kind === "generated_media")
                    );
                    winningActualOutputs =
                      attemptGeneratedMedia.length > 0
                        ? dedupeNodeOutputFacts(
                            attemptGeneratedMedia.map((gm) => ({
                              producer_node_id: nodeId,
                              kind: gm.modality,
                              asset_id: gm.asset_id,
                              filename: gm.filename,
                              modality: gm.modality,
                              status: "staging" as const
                            }))
                          )
                        : dedupeNodeOutputFacts([{ producer_node_id: nodeId, kind: "text" }]);
                  };

                  if (roleRequiresImage && !candidateProducesImage) {
                    throw new Error("该模型未声明图像输出，无法完成生图岗位");
                  }
                  if (endpoint.startsWith("http")) {
                    if (!isSafeExternalUrl(endpoint, env.ENVIRONMENT === "production")) {
                      console.warn(
                        `[Dispatcher Security] Blocked SSRF attempt to unsafe endpoint: ${endpoint}`
                      );
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 目标地址不安全或属于受保护的私有网络`
                      );
                      continue;
                    }

                    // 2. Protocol Adapter: OpenAI Compatible vs Google AI Studio (Gemini)
                    const apiFormat = currentCandidate.api_format || "openai_compat";
                    let targetUrl = endpoint;
                    let requestPayload: any;

                    if (apiFormat === "google_ai") {
                      const isStream = isTailNode && !candidateProducesImage;
                      targetUrl = normalizeGoogleAiEndpoint(
                        endpoint,
                        currentCandidate.model_id,
                        isStream
                      );
                      // Google AI Studio Key is passed securely via 'x-goog-api-key' HTTP header

                      requestPayload = {
                        system_instruction: {
                          parts: [{ text: guardedSysPrompt }]
                        },
                        contents: builtMessages.geminiContents,
                        generationConfig: {
                          temperature: 0.2,
                          maxOutputTokens: 2048,
                          ...(candidateProducesImage
                            ? { responseModalities: ["TEXT", "IMAGE"] }
                            : {})
                        }
                      };
                    } else if (candidateProducesImage) {
                      // Format OpenAI-compatible Images API payload (e.g. /v1/images/generations)
                      requestPayload = {
                        model: currentCandidate.model_id || "dall-e-3",
                        prompt: guardedPromptContent,
                        response_format: "b64_json",
                        size: "1024x1024"
                      };
                    } else {
                      requestPayload = {
                        model: currentCandidate.model_id || "Meta-Llama-3.1-8B-Instruct",
                        messages: builtMessages.openaiMessages,
                        stream: isTailNode,
                        max_tokens: 2048,
                        temperature: 0.2
                      };
                    }

                    const payloadStr = JSON.stringify(requestPayload);
                    const reqHeaders = await buildAuthHeaders(currentCandidate, env, payloadStr, {
                      userId: options.userId,
                      sessionId: envelope.session_id,
                      envelopeId: envelope.envelope_id,
                      roleId: node.role.role_id
                    });

                    assertBatchRunning();
                    if (candidateProducesImage) {
                      nodeOutput = await executeImageCandidate(
                        fetchAbortSignal,
                        (reader) =>
                          readCloudGeneratedImage(
                            reader,
                            targetUrl,
                            { method: "POST", headers: reqHeaders, body: payloadStr },
                            env.ENVIRONMENT === "production"
                          ),
                        (image, assertCandidateRunning) =>
                          persistAndEmitGeneratedImage(
                            image,
                            "外部商业生图模型已存入账本",
                            guardedPromptContent,
                            currentCandidate,
                            assertCandidateRunning,
                            (artifact) => attemptGeneratedMedia.push(artifact)
                          )
                      );
                      if (fetchAbortSignal.aborted) {
                        const abortErr = new Error("Aborted");
                        abortErr.name = "AbortError";
                        throw abortErr;
                      }
                      recordCandidateSuccess(
                        apiFormat === "google_ai" ? "http_google_ai" : "http_openai_image"
                      );
                      actualExecutingModel = currentCandidate;
                      isExecutionSuccess = true;
                      break;
                    }
                    const fRes = await callWithTimeout(
                      async (callSignal) => {
                        const res = await fetch(targetUrl, {
                          method: "POST",
                          headers: reqHeaders,
                          body: payloadStr,
                          signal: callSignal,
                          redirect: "manual"
                        });

                        // Defense-in-depth: Strictly block HTTP redirects to eliminate SSRF bypass
                        if (res.status >= 300 && res.status < 400) {
                          throw new Error(
                            `[SECURITY_REJECTED] 算力终端禁止 HTTP 重定向 (Status ${res.status})`
                          );
                        }

                        // Fail-fast on authentication or tampering violations (do not failover on security errors)
                        if (res.status === 401 || res.status === 403) {
                          const errText = await readResponseTextWithLimit(
                            res,
                            16 * 1024,
                            callSignal
                          ).catch(() => "");
                          throw new Error(
                            `[SECURITY_REJECTED] 算力网关鉴权拒绝 (HTTP ${res.status}): ${errText}`
                          );
                        }

                        if (!res.ok) {
                          const errText = await readResponseTextWithLimit(
                            res,
                            16 * 1024,
                            callSignal
                          ).catch(() => "");
                          throw new Error(`HTTP ${res.status}: ${errText || res.statusText}`);
                        }

                        return res;
                      },
                      45000,
                      fetchAbortSignal
                    );

                    const isMediaOut = currentCandidate.out_modalities?.some(
                      (m) => m === "image" || m === "audio"
                    );
                    let parsed = "";
                    if (
                      isTailNode &&
                      fRes.body &&
                      !isMediaOut &&
                      !fRes.headers.get("Content-Type")?.includes("application/json")
                    ) {
                      parsed = await parseAIResponse(
                        fRes.body,
                        (chunkText) => {
                          if (chunkText && !fetchAbortSignal.aborted) {
                            candidateDidStreamChunks = true;
                            didStreamChunks = true;
                            hasEmittedTokens = true;
                            hasBillableWork = true;
                            inFlightNodeCost = Math.max(
                              inFlightNodeCost,
                              calculateExpectedNodeCost(currentCandidate)
                            );
                            sendEvent("text_chunk", {
                              role_id: node.role.role_id,
                              chunk: chunkText,
                              cache_hit: false
                            });
                          }
                        },
                        {
                          signal: fetchAbortSignal,
                          idleTimeoutMs: 45000,
                          maxTotalMs: 150000
                        }
                      );
                    } else {
                      parsed = await callWithTimeout(
                        async (signal) => {
                          const rawJsonText = await readResponseTextWithLimit(
                            fRes,
                            2 * 1024 * 1024,
                            signal
                          );
                          let jsonRes: any = {};
                          try {
                            jsonRes = JSON.parse(rawJsonText);
                          } catch {}
                          return await parseAIResponse(jsonRes);
                        },
                        45000,
                        fetchAbortSignal
                      );
                    }

                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    if (
                      parsed &&
                      (parsed.trim().length > 1 ||
                        (candidateDidStreamChunks && parsed.trim().length > 0))
                    ) {
                      nodeOutput = parsed;
                      recordCandidateSuccess(
                        apiFormat === "google_ai" ? "http_google_ai" : "http_chat"
                      );
                      actualExecutingModel = currentCandidate;
                      isExecutionSuccess = true;
                      break;
                    } else {
                      if (candidateDidStreamChunks) {
                        throw new Error(
                          `[${currentCandidate.display_name}]: 流式输出中途截断且未形成完整内容`
                        );
                      }
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 输出过短或空 (len=${parsed?.length || 0})`
                      );
                    }
                  } else if (candidateProducesImage) {
                    nodeOutput = await executeImageCandidate(
                      fetchAbortSignal,
                      (reader) =>
                        readEdgeGeneratedImage(reader, () =>
                          env.AI.run(endpoint as any, { prompt: guardedPromptContent, steps: 4 })
                        ),
                      (image, assertCandidateRunning) =>
                        persistAndEmitGeneratedImage(
                          image,
                          "系统生成图像资产已存入会话账本",
                          guardedPromptContent,
                          currentCandidate,
                          assertCandidateRunning,
                          (artifact) => attemptGeneratedMedia.push(artifact)
                        )
                    );
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    recordCandidateSuccess("workers_ai_image_gen");
                    actualExecutingModel = currentCandidate;
                    isExecutionSuccess = true;
                    break;
                  } else if (endpoint.includes("moondream") && lazyImgB64) {
                    // Moondream 3.1 Vision Language Model (MoE 9B/2B active)
                    const aiRes = await callWithTimeout(
                      () =>
                        env.AI.run(endpoint as any, {
                          task: "query",
                          question: guardedPromptContent,
                          reasoning: false,
                          stream: true,
                          image: lazyImgB64
                        }),
                      35000,
                      fetchAbortSignal
                    );
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    const parsed = await parseAIResponse(aiRes, undefined, {
                      signal: fetchAbortSignal,
                      idleTimeoutMs: 35000,
                      maxTotalMs: 55000
                    });
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    if (parsed && parsed.length > 5) {
                      nodeOutput = parsed;
                      recordCandidateSuccess("workers_ai_vision");
                      actualExecutingModel = currentCandidate;
                      isExecutionSuccess = true;
                      break;
                    } else {
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 解析输出过短或空 (len=${parsed?.length || 0})`
                      );
                    }
                  } else if (endpoint.includes("llava") && imageBytes) {
                    const imgBytesRef = imageBytes;
                    if (imgBytesRef.byteLength > MAX_WORKERS_AI_BINARY_BYTES) {
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 图像体积超过 Workers AI 二进制安全上限 (8MB)，尝试切换备用模型`
                      );
                      continue;
                    }
                    // LLaVA 1.5 7B Vision Model (Workers AI expects number[] image bytes; gate concurrent expansion peak)
                    const aiRes = await runWithWorkersAiBinaryBudget(
                      imgBytesRef.byteLength,
                      fetchAbortSignal,
                      () =>
                        callWithTimeout(
                          () =>
                            env.AI.run(endpoint as any, {
                              prompt: guardedPromptContent,
                              image: Array.isArray(imgBytesRef)
                                ? imgBytesRef
                                : Array.from(imgBytesRef),
                              max_tokens: 512
                            }),
                          40000,
                          fetchAbortSignal
                        )
                    );
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    const parsed = await parseAIResponse(aiRes, undefined, {
                      signal: fetchAbortSignal
                    });
                    if (parsed && parsed.length > 5) {
                      nodeOutput = parsed;
                      recordCandidateSuccess("workers_ai_vision");
                      actualExecutingModel = currentCandidate;
                      isExecutionSuccess = true;
                      break;
                    } else {
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 解析输出过短或空 (len=${parsed?.length || 0})`
                      );
                    }
                  } else if (isImageNode && imageBytes) {
                    const imgBytesRef = imageBytes;
                    if (imgBytesRef.byteLength > MAX_WORKERS_AI_BINARY_BYTES) {
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 图像体积超过 Workers AI 二进制安全上限 (8MB)，尝试切换备用模型`
                      );
                      continue;
                    }
                    // Other Workers AI Vision models (e.g. LLaMA Vision expects number[] image bytes; gate concurrent expansion peak)
                    const aiRes = await runWithWorkersAiBinaryBudget(
                      imgBytesRef.byteLength,
                      fetchAbortSignal,
                      () =>
                        callWithTimeout(
                          () =>
                            env.AI.run(endpoint as any, {
                              prompt: guardedPromptContent,
                              image: Array.isArray(imgBytesRef)
                                ? imgBytesRef
                                : Array.from(imgBytesRef),
                              max_tokens: 512
                            }),
                          40000,
                          fetchAbortSignal
                        )
                    );
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    const parsed = await parseAIResponse(aiRes, undefined, {
                      signal: fetchAbortSignal
                    });
                    if (parsed && parsed.length > 5) {
                      nodeOutput = parsed;
                      recordCandidateSuccess("workers_ai_vision");
                      actualExecutingModel = currentCandidate;
                      isExecutionSuccess = true;
                      break;
                    } else {
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 解析输出过短或空 (len=${parsed?.length || 0})`
                      );
                    }
                  } else if ((endpoint.includes("whisper") || isAudioNode) && audioBytes) {
                    if (audioBytes.byteLength > MAX_WORKERS_AI_BINARY_BYTES) {
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 音频体积超过 Workers AI 二进制安全上限 (8MB)，尝试切换备用模型`
                      );
                      continue;
                    }
                    // Workers AI Whisper ASR Model (expects number[] audio bytes; gate concurrent expansion peak)
                    const aiRes: any = await runWithWorkersAiBinaryBudget(
                      audioBytes.byteLength,
                      fetchAbortSignal,
                      () =>
                        callWithTimeout(
                          () =>
                            env.AI.run(endpoint as any, {
                              audio: Array.isArray(audioBytes) ? audioBytes : Array.from(audioBytes)
                            }),
                          45000,
                          fetchAbortSignal
                        )
                    );
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    const parsed =
                      aiRes && typeof aiRes.text === "string"
                        ? sanitizeLLMOutput(aiRes.text)
                        : await parseAIResponse(aiRes, undefined, { signal: fetchAbortSignal });
                    if (parsed && parsed.length > 2) {
                      nodeOutput = parsed;
                      recordCandidateSuccess("workers_ai_whisper");
                      actualExecutingModel = currentCandidate;
                      isExecutionSuccess = true;
                      break;
                    } else {
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 语音转写输出过短或为空`
                      );
                    }
                  } else if (
                    currentCandidate.out_modalities?.includes("audio") &&
                    endpoint.startsWith("@cf/")
                  ) {
                    // Explicit failover for unimplemented Workers AI audio synthesis (TTS)
                    recordNodeFailedModel(nodeId, currentCandidate.model_id);
                    candidateErrors.push(
                      `[${currentCandidate.display_name}]: 当前 Workers AI 调度适配器暂不支持音频输出 (audio)，自动切换备用模型`
                    );
                    continue;
                  } else if (
                    !isImageNode &&
                    !isAudioNode &&
                    !currentCandidate.out_modalities?.includes("image") &&
                    !currentCandidate.out_modalities?.includes("audio") &&
                    endpoint.startsWith("@cf/")
                  ) {
                    // Text Model Execution with token-by-token streaming on tail node (guarded against context window overflow)
                    const isLargeEdgeModel = /(?:qwen3|gemma-4|qwq|27b|32b|70b)/i.test(endpoint);
                    const ttfbTimeoutMs = isLargeEdgeModel ? 45000 : 35000;
                    const workersAiPayload: Record<string, any> = {
                      messages: builtMessages.openaiMessages,
                      stream: isTailNode,
                      max_tokens: 2560,
                      temperature: 0.2
                    };
                    if (endpoint.includes("qwen3") || endpoint.includes("gemma-4")) {
                      workersAiPayload.chat_template_kwargs = { enable_thinking: false };
                    }
                    const aiRes = await callWithTimeout(
                      () => env.AI.run(endpoint as any, workersAiPayload),
                      ttfbTimeoutMs,
                      fetchAbortSignal
                    );
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    const parsed = await parseAIResponse(
                      aiRes,
                      (chunkText) => {
                        if (chunkText && !fetchAbortSignal.aborted) {
                          hasBillableWork = true;
                          inFlightNodeCost = Math.max(
                            inFlightNodeCost,
                            calculateExpectedNodeCost(currentCandidate)
                          );
                          if (isTailNode) {
                            candidateDidStreamChunks = true;
                            didStreamChunks = true;
                            hasEmittedTokens = true;
                            sendEvent("text_chunk", {
                              role_id: node.role.role_id,
                              chunk: chunkText,
                              cache_hit: false
                            });
                          }
                        }
                      },
                      {
                        signal: fetchAbortSignal,
                        idleTimeoutMs: 30000,
                        maxTotalMs: 120000
                      }
                    );
                    if (fetchAbortSignal.aborted) {
                      const abortErr = new Error("Aborted");
                      abortErr.name = "AbortError";
                      throw abortErr;
                    }
                    if (
                      parsed &&
                      (parsed.trim().length > 1 ||
                        (candidateDidStreamChunks && parsed.trim().length > 0))
                    ) {
                      nodeOutput = parsed;
                      recordCandidateSuccess("workers_ai_text");
                      actualExecutingModel = currentCandidate;
                      isExecutionSuccess = true;
                      break;
                    } else {
                      if (candidateDidStreamChunks) {
                        throw new Error(
                          `[${currentCandidate.display_name}]: 流式输出中途截断且未形成完整内容`
                        );
                      }
                      recordNodeFailedModel(nodeId, currentCandidate.model_id);
                      candidateErrors.push(
                        `[${currentCandidate.display_name}]: 解析输出过短或空 (len=${parsed?.length || 0})`
                      );
                    }
                  }
                } catch (execErr: any) {
                  assertBatchRunning();
                  if (fetchAbortSignal.aborted || execErr?.name === "AbortError") {
                    throw execErr;
                  }
                  if (leaseLost) throw new Error("会话执行占用已失效");
                  if (execErr.message?.includes("[SECURITY_REJECTED]")) {
                    throw execErr;
                  }
                  if (candidateDidStreamChunks) {
                    exhaustedPool = {
                      role: node.role.name_zh,
                      models: [currentCandidate.display_name],
                      streamInterrupted: true
                    };
                    throw execErr;
                  }
                  recordNodeFailedModel(nodeId, currentCandidate.model_id);
                  candidateErrors.push(`[${currentCandidate.display_name}]: ${execErr.message}`);
                  console.warn(
                    `Node [${node.role.name_zh}] candidate [${currentCandidate.display_name}] failed/timed out:`,
                    execErr.message
                  );
                  // Failover to next candidate in this role's arbitrated pool!
                }
              }

              if (actualExecutingModel.inference_target === "browser") {
                // Tail node browser execution was handed over to client; advance node loop
                return { output: "", handedOver: false };
              }

              // 6. Fail-fast: if all top candidate models in role pool failed, terminate without arbitrary fallback
              if (fetchAbortSignal.aborted) {
                const abortErr = new Error("Aborted");
                abortErr.name = "AbortError";
                throw abortErr;
              }
              if (leaseLost) throw new Error("会话执行占用已失效");
              assertBatchRunning();
              if (!isExecutionSuccess || !nodeOutput.trim()) {
                exhaustedPool = {
                  role: node.role.name_zh,
                  models: candidateModels.map((m) => m.display_name)
                };
                throw new Error(
                  `岗位【${node.role.name_zh}】的仲裁候选模型池（${candidateModels.map((m) => m.display_name).join(", ")}）全部执行失败或超时。原因：${candidateErrors.join("；")}`
                );
              }
            } finally {
              activeBatchMediaBytes = Math.max(0, activeBatchMediaBytes - nodeHeldMediaBytes);
            }

            // Mark executing node cost in-flight BEFORE emitting text_chunk or writing deterministic cache (#8)
            inFlightNodeCost = Math.max(
              inFlightNodeCost,
              calculateExpectedNodeCost(actualExecutingModel)
            );
            hasBillableWork = true;

            // Stream output chunk (only tail node or single-node outputs directly to final answer, if not already streamed)
            if (isTailNode && !didStreamChunks) {
              hasEmittedTokens = true;
              sendEvent("text_chunk", {
                role_id: node.role.role_id,
                chunk: nodeOutput,
                cache_hit: false
              });
            }

            // CACHE GATEKEEPER:
            // ONLY store in deterministic cache if execution actually succeeded and produced substantial content!
            // NEVER cache errors, exceptions, or fallback placeholders!
            const isSuspiciousNoImage = suspiciousOutput(nodeOutput);

            if (
              isExecutionSuccess &&
              !roleProducesImage &&
              !producesImage(actualExecutingModel) &&
              !isSuspiciousNoImage &&
              nodeOutput.length > 20 &&
              !isStreamCancelled
            ) {
              const actualCacheKey =
                actualExecutingModel.model_id === node.selected_model.model_id
                  ? cacheKey
                  : await computeDeterministicSignature(
                      node.role.role_id,
                      actualExecutingModel.model_id,
                      inputDigest,
                      fullPrompt,
                      scopedUserId,
                      scopedSessionId,
                      dag.node_cache_version === 2 ? actualExecutingModel : undefined,
                      cacheConstraintCtx
                    );
              assertBatchRunning();
              if (!isStreamCancelled) {
                await storeDeterministicCache(
                  env,
                  actualCacheKey,
                  node.role.role_id,
                  actualExecutingModel.model_id,
                  inputDigest,
                  fullPrompt,
                  nodeOutput,
                  scopedUserId,
                  scopedSessionId,
                  options.ctx
                );
              }
            }

            assertBatchRunning();
            // Calculate cost (derived from actual executing model's cost + cost_per_invocation)
            nodeCost = calculateExpectedNodeCost(actualExecutingModel);
            totalCost += nodeCost;
            inFlightNodeCost = 0;
            hasBillableWork = true;

            sendEvent("node_complete", {
              node_id: nodeId,
              role_id: node.role.role_id,
              role_name: node.role.name_zh,
              role_name_en: node.role.name_en,
              model_id: actualExecutingModel.model_id,
              model_name: actualExecutingModel.display_name,
              exec_mode: isParallelMember ? "parallel" : "sequential",
              execution_backend: actualExecutingModel.endpoint.startsWith("@cf/")
                ? "workers_ai"
                : "external",
              was_failover:
                actualExecutingModel.model_id !== node.selected_model.model_id ||
                (failedModelIdsByNode[nodeId]?.length ?? 0) > 0,
              node_index: idx,
              duration_ms: Date.now() - nodeStartTime,
              cache_hit: false,
              actual_inputs: winningActualInputs,
              actual_outputs: winningActualOutputs,
              cost: nodeCost
            });
          }

          assertBatchRunning();
          nodeOutputs.set(nodeId, { text: nodeOutput, node, model: actualExecutingModel });

          // Only one verified source can supply a reusable transcript.
          const sources = nodeCtx.claimed_assets.filter(
            (a) => a.modality === "audio" || a.modality === "image"
          );
          const sensoryAsset = sources.length === 1 ? sources[0] : undefined;
          if (
            sensoryAsset?.source_digest &&
            nodeOutput.trim().length > 20 &&
            !fetchAbortSignal.aborted &&
            !isStreamCancelled &&
            !leaseLost &&
            !suspiciousOutput(nodeOutput) &&
            (node.role.out_modalities?.includes("text") || !isTailNode) &&
            (isSensoryMaskedHead || node.custom_prompt?.trim() || node.focus_hint?.trim()) &&
            verifiedSensoryInput
          ) {
            const hasFocusedPrompt = !!(
              (node.custom_prompt && node.custom_prompt.trim()) ||
              (node.focus_hint && node.focus_hint.trim())
            );
            const taskScope: PerceptualTaskScope = hasFocusedPrompt
              ? "focused_or_custom"
              : node.task_scope || "objective_full";
            const promptDigest =
              taskScope === "focused_or_custom"
                ? (
                    await computeSha256Hex(`${node.custom_prompt || ""}::${node.focus_hint || ""}`)
                  ).slice(0, 16)
                : "default";
            assertBatchRunning();
            const perceptKey = `${sensoryAsset.source_digest}::${node.role.role_id}::${actualExecutingModel.model_id}::${taskScope}::${promptDigest}`;
            perceptualCacheUpdates.push({
              source_digest: sensoryAsset.source_digest,
              modality: sensoryAsset.modality as "image" | "audio",
              role_id: node.role.role_id,
              model_id: actualExecutingModel.model_id,
              task_scope: taskScope,
              prompt_digest: promptDigest,
              percept_key: perceptKey,
              extracted_text: nodeOutput.slice(0, 6000),
              summary_snippet: nodeOutput.slice(0, 120).replace(/\s+/g, " "),
              updated_at: Date.now()
            });
          }

          currentBundle.execution_trace = {
            role_id: node.role.role_id,
            model_id: actualExecutingModel.model_id,
            cost: nodeCost,
            duration_ms: Date.now() - nodeStartTime
          };
          return { output: nodeOutput, handedOver: false };
        }

        // 2. Topological Loop: execute parallel_group batches with bounded concurrency (limit=2),
        // and sequential nodes cleanly in order.
        let currentBatchAbortSignal: AbortSignal | undefined = undefined;
        const PARALLEL_BATCH_LIMIT = 2;
        for (let idx = startIdx; idx < dag.nodes.length; idx++) {
          const node = dag.nodes[idx];
          if (node.parallel_group) {
            const batch: Array<{ node: InstantiatedDAGNode; index: number }> = [];
            while (
              idx + batch.length < dag.nodes.length &&
              dag.nodes[idx + batch.length].parallel_group === node.parallel_group
            ) {
              batch.push({ node: dag.nodes[idx + batch.length], index: idx + batch.length });
            }
            if (batch.length > 1) {
              if (batch.length > PARALLEL_BATCH_LIMIT) {
                for (let w = PARALLEL_BATCH_LIMIT; w < batch.length; w++) {
                  const waitingNode = batch[w].node;
                  sendEvent("node_status", {
                    node_id: waitingNode.node_id || waitingNode.role.role_id,
                    role_id: waitingNode.role.role_id,
                    status: "waiting_resource",
                    parallel_group: node.parallel_group
                  });
                }
              }
              const batchAbortController = new AbortController();
              const abortBatch = () => batchAbortController.abort();
              if (abortController.signal.aborted) abortBatch();
              else abortController.signal.addEventListener("abort", abortBatch, { once: true });
              currentBatchAbortSignal = batchAbortController.signal;
              let results: Array<{ output: string; handedOver?: boolean }>;
              try {
                results = await runWithConcurrencyLimit(
                  batch,
                  PARALLEL_BATCH_LIMIT,
                  (item) => executeSingleDagNode(item.node, item.index, true),
                  () => {
                    parallelBatchFailed = true;
                    batchAbortController.abort();
                  }
                );
              } finally {
                abortController.signal.removeEventListener("abort", abortBatch);
                currentBatchAbortSignal = undefined;
              }
              if (results.some((r) => r.handedOver)) {
                isStreamSettledOrHandedOver = true;
                return;
              }
              idx += batch.length - 1;
              continue;
            }
          }

          const stepRes = await executeSingleDagNode(node, idx, false);
          if (stepRes.handedOver) {
            isStreamSettledOrHandedOver = true;
            return;
          }
          upstreamOutput = stepRes.output;
          currentBundle.text_context = stepRes.output;
        }

        if (isStreamCancelled) {
          return;
        }

        // 3. Settle billing atomically (idempotent per-phase via onSettlePhaseBilling when configured)
        if (options.onSettlePhaseBilling && (options.hasPreDeducted || totalCost > 0)) {
          await reportPhaseSettlement(totalCost, `执行模板: ${dag.template.name_zh}`);
        } else if (options.hasPreDeducted) {
          const reserved = options.preDeductedCredits ?? 1;
          const actualCost = totalCost;
          const refundDelta = reserved - actualCost;

          if (actualCost === 0) {
            // Full cache hit: refund all reserved base credits
            await refundReservedCredit();
          } else {
            // Settle delta and record accurate ledger entry
            try {
              const ledgerId = crypto.randomUUID();
              const statements = [];
              if (refundDelta > 0) {
                // Actual cost is less than reserved (e.g. some node cached or skipped), refund difference
                statements.push(
                  env.DB.prepare("UPDATE users SET credits = credits + ? WHERE user_id = ?").bind(
                    refundDelta,
                    options.userId
                  )
                );
              } else if (refundDelta < 0) {
                // Actual cost exceeded reservation; clamp floor at 0 so users.credits never becomes negative
                const remainingCost = Math.abs(refundDelta);
                statements.push(
                  env.DB.prepare(
                    "UPDATE users SET credits = MAX(0, credits - ?) WHERE user_id = ?"
                  ).bind(remainingCost, options.userId)
                );
              }
              statements.push(
                env.DB.prepare(
                  `INSERT INTO credit_ledger 
                   (ledger_id, user_id, category, amount, balance, title, detail, created_at)
                   VALUES (?, ?, 'compute_cost', ?, (SELECT credits FROM users WHERE user_id = ?), 'DAG智能编排调用', ?, datetime('now'))`
                ).bind(
                  ledgerId,
                  options.userId,
                  -actualCost,
                  options.userId,
                  `执行模板: ${dag.template.name_zh}`
                )
              );
              await env.DB.batch(statements);
              isLedgerSettled = true;
              options.hasPreDeducted = false;
              triggerLowBalanceCheckAsync(env, options.userId, options.ctx);
            } catch (billingErr) {
              console.error("[Dispatcher] Failed to settle credits atomically:", billingErr);
            }
          }
        } else if (totalCost > 0) {
          try {
            const ledgerId = crypto.randomUUID();
            await env.DB.batch([
              env.DB.prepare(
                "UPDATE users SET credits = credits - ? WHERE user_id = ? AND credits >= ?"
              ).bind(totalCost, options.userId, totalCost),
              env.DB.prepare(
                `INSERT INTO credit_ledger 
                 (ledger_id, user_id, category, amount, balance, title, detail, created_at)
                 VALUES (?, ?, 'compute_cost', ?, (SELECT credits FROM users WHERE user_id = ?), 'DAG智能编排调用', ?, datetime('now'))`
              ).bind(
                ledgerId,
                options.userId,
                -totalCost,
                options.userId,
                `执行模板: ${dag.template.name_zh}`
              )
            ]);
            isLedgerSettled = true;
            triggerLowBalanceCheckAsync(env, options.userId, options.ctx);
          } catch (billingErr) {
            console.error("[Dispatcher] Failed to deduct credits atomically:", billingErr);
          }
        }

        // 4. DAG Complete
        const tailRequiresClientCommit = tailDispatchedToBrowser;
        const cleanFinalOutput = sanitizeLLMOutput(upstreamOutput);
        let authoritativeGitState: any = null;
        let stateCommitted = !tailRequiresClientCommit && !options.onCompleteStateCommit;
        let canRetryCommit = false;
        let awaitingCommit = false;
        let commitErrorCode: string | undefined = undefined;
        let commitErrorMessage: string | undefined = undefined;

        if (leaseLost) throw new Error("会话执行占用已失效");
        if (isSettlementUnconfirmed && !tailRequiresClientCommit) {
          stateCommitted = false;
          canRetryCommit = false;
          commitErrorCode = "billing_unconfirmed";
          commitErrorMessage = "账务结算未确认，已中止本次结果提交。";
          if (options.onFinishWithoutCommit) {
            await options.onFinishWithoutCommit({
              outcome: "FAILED",
              failureStatus: 503,
              failureCode: commitErrorCode,
              failureMessage: commitErrorMessage
            });
          }
          isStreamSettledOrHandedOver = true;
          sendEvent("dag_complete", {
            final_output: cleanFinalOutput,
            total_cost: totalCost,
            total_duration_ms: Date.now() - startTime,
            has_client_exec: false,
            tail_requires_client_commit: false,
            run_id: options.runId,
            perceptual_entries: perceptualCacheUpdates,
            state_committed: false,
            can_retry_commit: false,
            commit_error_code: commitErrorCode,
            commit_error: commitErrorMessage
          });
          return;
        }

        if (!tailRequiresClientCommit && options.onSaveCloudTailResult) {
          const staged = await options.onSaveCloudTailResult({
            finalOutput: cleanFinalOutput,
            generatedMedia: currentBundle.generated_media,
            perceptualCacheUpdates
          });
          if (!staged.ok) {
            if (options.onFinishWithoutCommit) {
              await options.onFinishWithoutCommit({
                outcome: "FAILED",
                failureStatus: 503,
                failureCode: "result_staging_failed",
                failureMessage: "服务端计算已完成，但暂存提交产出失败，无法安全重放提交。"
              });
            }
            isStreamSettledOrHandedOver = true;
            sendEvent("dag_complete", {
              final_output: cleanFinalOutput,
              total_cost: totalCost,
              total_duration_ms: Date.now() - startTime,
              has_client_exec: false,
              tail_requires_client_commit: false,
              run_id: options.runId,
              perceptual_entries: perceptualCacheUpdates,
              state_committed: false,
              can_retry_commit: false,
              commit_error_code: "result_staging_failed",
              commit_error: "服务端计算已完成，但暂存提交产出失败，无法安全重放提交。"
            });
            return;
          }
        }

        if (options.onCompleteStateCommit && !tailRequiresClientCommit) {
          const commitRes = await options.onCompleteStateCommit({
            finalOutput: cleanFinalOutput,
            perceptualCacheUpdates,
            generatedMedia: currentBundle.generated_media,
            dag
          });
          if (commitRes && typeof commitRes === "object" && "ok" in commitRes) {
            if (commitRes.ok) {
              stateCommitted = true;
              authoritativeGitState = buildPublicSessionSnapshot(commitRes.snapshot);
            } else {
              stateCommitted = false;
              canRetryCommit = !!commitRes.retryable;
              commitErrorCode = commitRes.code || "commit_conflict";
              commitErrorMessage = commitRes.message || "状态提交失败";
              if (canRetryCommit && options.onMarkAwaitingCommit) {
                awaitingCommit = await options.onMarkAwaitingCommit();
              } else if (
                !canRetryCommit &&
                options.onFinishWithoutCommit &&
                commitRes.code !== "already_taken_over"
              ) {
                await options.onFinishWithoutCommit({
                  outcome: "FAILED",
                  failureStatus: commitRes.code === "session_deleted" ? 410 : 409,
                  failureCode: commitRes.code,
                  failureMessage: commitErrorMessage
                });
              }
            }
          } else {
            stateCommitted = !!commitRes;
            authoritativeGitState = commitRes || null;
          }
        }

        isStreamSettledOrHandedOver = true;
        sendEvent("dag_complete", {
          final_output: cleanFinalOutput,
          total_cost: totalCost,
          total_duration_ms: Date.now() - startTime,
          has_client_exec: tailRequiresClientCommit,
          tail_requires_client_commit: tailRequiresClientCommit,
          run_id: options.runId,
          perceptual_entries: perceptualCacheUpdates,
          state_committed: stateCommitted,
          can_retry_commit: canRetryCommit,
          awaiting_commit: awaitingCommit,
          ...(stateCommitted
            ? {
                committed_generated_asset_ids: Array.from(
                  new Set(
                    currentBundle.generated_media
                      .map((m) => m.asset_id)
                      .filter((id): id is string => typeof id === "string" && id.length > 0)
                  )
                )
              }
            : {}),
          ...(commitErrorCode ? { commit_error_code: commitErrorCode } : {}),
          ...(commitErrorMessage ? { commit_error: commitErrorMessage } : {}),
          ...(authoritativeGitState ? { authoritative_git_state: authoritativeGitState } : {})
        });
      } catch (err: any) {
        if (
          isStreamCancelled ||
          (!leaseLost && !parallelBatchFailed && err.name === "AbortError")
        ) {
          // Client disconnected early, cancel() callback already triggered refund or ledger if eligible
          return;
        }
        // Unconditionally release pre-deducted reservation if DAG fails to deliver end-to-end (All-or-Nothing delivery)
        await refundReservedCredit();
        const publicFailure = leaseLost
          ? "会话执行占用已失效，请重试。"
          : quotaFailure
            ? quotaFailure.message
            : exhaustedPool
              ? exhaustedPool.streamInterrupted
                ? `岗位【${exhaustedPool.role}】模型（${exhaustedPool.models.join("、")}）在流式输出中途连接中断，未生成完整结果。`
                : `岗位【${exhaustedPool.role}】未能取得有效结果。候选模型：${exhaustedPool.models.join("、")}。`
              : "Task execution encountered an error. Please try again later.";
        const safeErrorMsg =
          env.ENVIRONMENT === "production" ? publicFailure : err.message || "Execution error";
        if (options.onFinishWithoutCommit) {
          await options.onFinishWithoutCommit({
            outcome: "FAILED",
            failureStatus: quotaFailure ? quotaFailure.status : 500,
            failureCode: quotaFailure ? quotaFailure.code : "execution_error",
            failureMessage: safeErrorMsg
          });
        }
        isStreamSettledOrHandedOver = true;
        sendEvent("dag_error", {
          error: safeErrorMsg,
          ...(quotaFailure ? { code: quotaFailure.code, error_code: quotaFailure.code } : {})
        });
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (leaseTimer) clearInterval(leaseTimer);
        try {
          controller.close();
        } catch (e) {}
      }
    },
    async cancel(reason) {
      isStreamCancelled = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (leaseTimer) clearInterval(leaseTimer);
      try {
        abortController.abort();
      } catch (e) {}
      if (inFlightReserves.size > 0) {
        await Promise.allSettled([...inFlightReserves]);
      }
      const reservedCredits = options.preDeductedCredits ?? 1;
      const billable = hasEmittedTokens || hasBillableWork || totalCost > 0;
      const accruedCost = totalCost + inFlightNodeCost;
      const cancelActualCost = billable
        ? Math.min(accruedCost > 0 ? accruedCost : 1, reservedCredits)
        : 0;
      const cancellationSettlement = options.hasPreDeducted
        ? settlePhase(cancelActualCost, `中途断开连接算力保底扣费 (工序: ${dag.template.name_zh})`)
        : phaseSettlement;
      let cancelSettleStatus: "settled" | "pending" | "unconfirmed" | undefined;
      if (cancellationSettlement) {
        cancelSettleStatus = await cancellationSettlement;
      }
      if (
        !isStreamSettledOrHandedOver &&
        options.onFinishWithoutCommit &&
        !(cancelSettleStatus === "unconfirmed" && cancelActualCost > 0)
      ) {
        await options.onFinishWithoutCommit({
          outcome: "ABORTED",
          failureStatus: 499,
          failureCode: "client_aborted",
          failureMessage: "客户端中断了执行流。"
        });
      } else if (cancelSettleStatus === "unconfirmed" && cancelActualCost > 0) {
        console.warn(
          `[Dispatcher] Cancel settlement unconfirmed for run=${options.billingRunId || envelope.envelope_id} phase=${billingPhaseKey}; keeping PENDING until bounded recovery.`
        );
      }
      if (cancellationSettlement) {
        return;
      }
      // If user aborted before any real tokens or completed/media node work, release pre-deducted reservation
      if (options.hasPreDeducted && !billable) {
        options.hasPreDeducted = false;
        try {
          await env.DB.prepare("UPDATE users SET credits = credits + ? WHERE user_id = ?")
            .bind(reservedCredits, options.userId)
            .run();
        } catch (refundErr) {
          console.error("[Dispatcher] Failed to refund reserved credit on cancel:", refundErr);
        }
      } else if (options.hasPreDeducted && billable && !isLedgerSettled) {
        options.hasPreDeducted = false;
        isLedgerSettled = true;
        try {
          const actualCost = cancelActualCost;
          const refundDelta = reservedCredits - actualCost;
          const ledgerId = crypto.randomUUID();
          const statements = [];
          if (refundDelta > 0) {
            statements.push(
              env.DB.prepare("UPDATE users SET credits = credits + ? WHERE user_id = ?").bind(
                refundDelta,
                options.userId
              )
            );
          }
          statements.push(
            env.DB.prepare(
              `INSERT INTO credit_ledger 
               (ledger_id, user_id, category, amount, balance, title, detail, created_at)
               VALUES (?, ?, 'compute_cost', ?, (SELECT credits FROM users WHERE user_id = ?), 'DAG智能编排调用', ?, datetime('now'))`
            ).bind(
              ledgerId,
              options.userId,
              -actualCost,
              options.userId,
              `中途断开连接算力保底扣费 (工序: ${dag.template.name_zh})`
            )
          );
          await env.DB.batch(statements);
        } catch (ledgerErr) {
          console.error("[Dispatcher] Failed to record credit ledger on cancel:", ledgerErr);
        }
      }
    }
  });
}
