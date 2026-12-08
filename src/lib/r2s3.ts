/**
 * Generates AWS SigV4 pre-signed S3 URLs for Cloudflare R2 storage operations.
 */
import { AwsClient } from "aws4fetch";
import { Env } from "../types";

/**
 * Initializes an S3-compatible SigV4 client for Cloudflare R2.
 */
function getClient(env: Env) {
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  if (env.ENVIRONMENT === "production" && (!accessKeyId || !secretAccessKey)) {
    throw new Error(
      "[FATAL_R2_CONFIG] R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY are required in production."
    );
  }
  return new AwsClient({
    accessKeyId: accessKeyId || "mock-access-key",
    secretAccessKey: secretAccessKey || "mock-secret-key",
    service: "s3",
    region: "auto"
  });
}

/**
 * Resolves the Cloudflare Account ID from environment bindings.
 */
export function getCloudflareAccountId(env: Env): string {
  const accountId = env.Cloudflare_Account_ID || env.CLOUDFLARE_ACCOUNT_ID || "";
  if (env.ENVIRONMENT === "production" && !accountId) {
    throw new Error("[FATAL_R2_CONFIG] Cloudflare_Account_ID is required in production.");
  }
  return accountId;
}

/**
 * Derives the S3-compatible REST endpoint for the configured R2 bucket.
 */
function getEndpoint(env: Env) {
  const bucket = env.R2_BUCKET_NAME || "nanomesh-assets";
  return `https://${getCloudflareAccountId(env)}.r2.cloudflarestorage.com/${bucket}`;
}

/**
 * Generates a single pre-signed PUT URL for direct client-to-R2 single-part uploads.
 */
export async function getSinglePresignedPutUrl(
  env: Env,
  objectKey: string,
  contentType: string = "application/octet-stream",
  contentLength?: number,
  expiresInSeconds: number = 300
): Promise<string> {
  const segments = String(objectKey || "")
    .split("/")
    .filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === ".." || s.includes("\\"))) {
    throw new Error("Invalid R2 object key: path traversal sequences prohibited");
  }
  const encodedKey = segments.map((s) => encodeURIComponent(s)).join("/");
  const aws = getClient(env);
  const endpoint = getEndpoint(env);
  const url = new URL(`${endpoint}/${encodedKey}`);
  url.searchParams.set("X-Amz-Expires", String(expiresInSeconds));

  const headers: Record<string, string> = {
    "Content-Type": contentType
  };
  if (typeof contentLength === "number" && contentLength >= 1) {
    headers["Content-Length"] = String(Math.floor(contentLength));
  } else {
    throw new Error(
      "Content-Length is required and must be a positive integer >= 1 for presigned PUT"
    );
  }

  const request = await aws.sign(url, {
    method: "PUT",
    headers,
    aws: { signQuery: true, allHeaders: true }
  });
  return request.url;
}
