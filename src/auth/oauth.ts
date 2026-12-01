import { Env } from "../types";
import { signJWT } from "./jwt";

// GitHub
export async function getGitHubAuthURL(
  env: Env,
  action: string = "login",
  userId?: string
): Promise<string> {
  const payload: any = {
    typ: "oauth_state",
    provider: "github",
    nonce: crypto.randomUUID(),
    action
  };
  if (action === "bind" && userId) {
    payload.userId = userId;
  }
  const state = await signJWT(payload, env.JWT_SECRET, 300); // 5 min
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  url.searchParams.set("redirect_uri", `${env.FRONTEND_URL}/api/auth/callback/github`);
  url.searchParams.set("scope", "user:email");
  url.searchParams.set("state", state);
  return url.toString();
}

export async function handleGitHubCallback(code: string, state: string, env: Env) {
  // Exchange code for token
  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${env.FRONTEND_URL}/api/auth/callback/github`
    })
  });
  if (!tokenRes.ok) {
    throw new Error("oauth_token_exchange_failed");
  }

  const tokenData: any = await tokenRes.json().catch(() => ({}));
  if (tokenData.error || !tokenData.access_token) {
    throw new Error("oauth_token_exchange_failed");
  }

  const accessToken = tokenData.access_token;

  // Fetch user info
  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "NanoMesh-Auth"
    }
  });
  if (!userRes.ok) {
    throw new Error("oauth_userinfo_failed");
  }
  const userData: any = await userRes.json().catch(() => ({}));
  if (!userData || !userData.id) {
    throw new Error("oauth_userinfo_failed");
  }

  // Fetch user emails
  const emailsRes = await fetch("https://api.github.com/user/emails", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "NanoMesh-Auth"
    }
  });
  if (!emailsRes.ok) {
    throw new Error("oauth_userinfo_failed");
  }
  const emailsData: any = await emailsRes.json().catch(() => []);
  if (!Array.isArray(emailsData)) {
    throw new Error("oauth_userinfo_failed");
  }
  const verifiedPrimary =
    emailsData.find((e) => e.primary && e.verified)?.email ||
    emailsData.find((e) => e.verified)?.email;
  if (!verifiedPrimary) {
    throw new Error("oauth_no_verified_email");
  }

  return {
    id: String(userData.id),
    email: verifiedPrimary,
    username: userData.login,
    avatar_url: userData.avatar_url
  };
}

// Google
export async function getGoogleAuthURL(
  env: Env,
  action: string = "login",
  userId?: string
): Promise<string> {
  const payload: any = {
    typ: "oauth_state",
    provider: "google",
    nonce: crypto.randomUUID(),
    action
  };
  if (action === "bind" && userId) {
    payload.userId = userId;
  }
  const state = await signJWT(payload, env.JWT_SECRET, 300); // 5 min
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", `${env.FRONTEND_URL}/api/auth/callback/google`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "email profile");
  url.searchParams.set("state", state);
  return url.toString();
}

export async function handleGoogleCallback(code: string, state: string, env: Env) {
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      grant_type: "authorization_code",
      redirect_uri: `${env.FRONTEND_URL}/api/auth/callback/google`
    }).toString()
  });
  if (!tokenRes.ok) {
    throw new Error("oauth_token_exchange_failed");
  }

  const tokenData: any = await tokenRes.json().catch(() => ({}));
  if (tokenData.error || !tokenData.access_token) {
    throw new Error("oauth_token_exchange_failed");
  }

  const accessToken = tokenData.access_token;

  const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!userRes.ok) {
    throw new Error("oauth_userinfo_failed");
  }
  const userData: any = await userRes.json().catch(() => ({}));

  if (!userData?.verified_email || !userData?.email || !userData?.id) {
    throw new Error("oauth_no_verified_email");
  }

  return {
    id: userData.id,
    email: userData.email,
    name: userData.name || userData.email.split("@")[0],
    picture: userData.picture
  };
}
