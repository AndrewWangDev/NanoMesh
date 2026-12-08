const TURNSTILE_TEST_SECRET_PREFIXES = ["1x00000000000000000000", "2x00000000000000000000"];

export async function verifyTurnstile(
  token: string,
  secretKey: string,
  remoteip?: string | null,
  expectedHostname?: string | null
): Promise<boolean> {
  if (!token || typeof token !== "string" || !token.trim() || !secretKey) {
    return false;
  }
  try {
    const formData = new FormData();
    formData.append("secret", secretKey);
    formData.append("response", token.trim());
    if (remoteip && remoteip.trim()) {
      formData.append("remoteip", remoteip.trim());
    }

    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: formData,
      signal: AbortSignal.timeout(8000)
    });

    if (!res.ok) return false;

    const data: any = await res.json();
    if (data?.success !== true) return false;

    if (expectedHostname && typeof data.hostname === "string" && data.hostname.trim()) {
      const expected = expectedHostname.trim().toLowerCase();
      const actual = data.hostname.trim().toLowerCase();
      const isTestSecret = TURNSTILE_TEST_SECRET_PREFIXES.some((p) => secretKey.startsWith(p));
      if (actual !== expected && !(isTestSecret && actual === "example.com")) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
