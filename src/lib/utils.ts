/**
 * Utility functions for NanoMesh Frontend & Gateway
 */

/**
 * Checks whether the request Content-Type header's exact media type (ignoring parameters like charset)
 * is `application/json`.
 */
export function isExactJsonContentType(request: Request): boolean {
  const raw = request.headers.get("Content-Type");
  if (!raw) return false;
  const mediaType = raw.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

/**
 * Safely parses a JSON request body, preventing unhandled TypeError when request body
 * evaluates to JSON literal `null`, primitive types (`123`, `true`, `"string"`), or invalid JSON.
 * Rejects non-JSON Content-Type headers when Content-Type is explicitly provided.
 * Returns an empty plain object `{}` if parsing fails or if the result is not a non-array object.
 */
export async function safeJsonBody<T = any>(request: Request): Promise<T> {
  if (request.headers.get("Content-Type") && !isExactJsonContentType(request)) {
    return {} as T;
  }
  try {
    const raw = await request.json();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as T;
    }
    return {} as T;
  } catch {
    return {} as T;
  }
}

/**
 * Safely parses a positive/bounded integer query parameter, guarding against NaN
 * when inputs like "abc" or "NaN" are passed (which would break D1 LIMIT/OFFSET bindings).
 */
export function safeParseInt(
  raw: string | null | undefined,
  fallback: number,
  min?: number,
  max?: number
): number {
  if (!raw || typeof raw !== "string") return fallback;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  let result = parsed;
  if (min !== undefined) result = Math.max(min, result);
  if (max !== undefined) result = Math.min(max, result);
  return result;
}

export class PayloadTooLargeError extends Error {
  constructor(message: string = "Payload too large") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function createByteBoundedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  state?: { exceeded: boolean }
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let totalBytes = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          if (state) state.exceeded = true;
          await reader.cancel().catch(() => {});
          controller.error(new PayloadTooLargeError());
          return;
        }
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}

export async function readJsonWithSizeLimit<T = any>(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; data: T } | { ok: false; status: 400 | 413 }> {
  const rawLen = request.headers.get("Content-Length");
  if (rawLen) {
    const contentLen = Number(rawLen);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      return { ok: false, status: 413 };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400 };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, status: 400 };
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(merged));
    if (!parsed || typeof parsed !== "object") {
      return { ok: false, status: 400 };
    }
    return { ok: true, data: parsed as T };
  } catch {
    return { ok: false, status: 400 };
  }
}

export async function parseMultipartWithLimit(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; formData: FormData } | { ok: false; status: 400 | 413 }> {
  const rawLen = request.headers.get("Content-Length");
  if (rawLen) {
    const contentLen = Number(rawLen);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      return { ok: false, status: 413 };
    }
  }
  if (!request.body) {
    try {
      return { ok: true, formData: await request.formData() };
    } catch {
      return { ok: false, status: 400 };
    }
  }
  const limitState = { exceeded: false };
  try {
    const bounded = createByteBoundedStream(request.body, maxBytes, limitState);
    const formData = await new Response(bounded, { headers: request.headers }).formData();
    return { ok: true, formData };
  } catch (err: any) {
    if (
      limitState.exceeded ||
      err instanceof PayloadTooLargeError ||
      err?.cause instanceof PayloadTooLargeError
    ) {
      return { ok: false, status: 413 };
    }
    return { ok: false, status: 400 };
  }
}

export function sanitizeUploadFilename(
  rawName: string | undefined,
  fallback: string = "upload.bin"
): string | null {
  const cleaned = String(rawName || fallback).replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) {
    return null;
  }
  return cleaned.slice(0, 128);
}

export function safeDecodeURIComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}
