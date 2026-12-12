// Sending a push to the phone app through Firebase Cloud Messaging (HTTP v1). The credential is a Firebase service
// account's JSON key, held as the `FCM_SERVICE_ACCOUNT` secret. Whoever builds the phone app brings their own Firebase
// project: the app's `google-services.json` and this key have to be from the same one, or a token isn't accepted.

import type { Env } from "./env";

export interface ServiceAccount { project_id: string; client_email: string; private_key: string }

/** The secret, if it is set and is a service account key. */
export function serviceAccount(env: Pick<Env, "FCM_SERVICE_ACCOUNT">): ServiceAccount | null {
  try {
    const a = JSON.parse(env.FCM_SERVICE_ACCOUNT ?? "") as Partial<ServiceAccount>;
    return a.project_id && a.client_email && a.private_key ? (a as ServiceAccount) : null;
  } catch {
    return null;
  }
}

export const canPush = (env: Pick<Env, "FCM_SERVICE_ACCOUNT">): boolean => serviceAccount(env) !== null;

/** What an app needs to start Firebase: the four values of an Android app in the Firebase console. None of it is secret. */
export interface ClientConfig { apiKey: string; appId: string; messagingSenderId: string; projectId: string }

/**
 * The `FCM_CLIENT_CONFIG` variable, which lets an app that was built with another Firebase project (or none) use this one.
 * Only offered together with a service account of the same project: a token from one project is no use to another.
 */
export function clientConfig(env: Pick<Env, "FCM_SERVICE_ACCOUNT" | "FCM_CLIENT_CONFIG">): ClientConfig | null {
  const account = serviceAccount(env);
  if (!account || !env.FCM_CLIENT_CONFIG) return null;
  try {
    const c = JSON.parse(env.FCM_CLIENT_CONFIG) as Record<string, unknown>;
    const [apiKey, appId, messagingSenderId, projectId] = ["apiKey", "appId", "messagingSenderId", "projectId"].map((k) => (typeof c[k] === "string" ? (c[k] as string).trim() : ""));
    if (!apiKey || !appId || !messagingSenderId || projectId !== account.project_id) return null;
    return { apiKey, appId, messagingSenderId, projectId };
  } catch {
    return null;
  }
}

const base64url = (data: ArrayBuffer | string) =>
  btoa(typeof data === "string" ? data : String.fromCharCode(...new Uint8Array(data))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let held: { for: string; token: string; until: number } | null = null;

/** Google's access token for the service account, kept while it is good. */
export async function accessToken(account: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (held && held.for === account.private_key && held.until > now) return held.token;
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const claim = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({
    iss: account.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  }))}`;
  const signature = base64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(claim)));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${claim}.${signature}` }).toString(),
  });
  const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!res.ok || !body?.access_token) throw new Error(`Google refused the service account (${res.status})`);
  held = { for: account.private_key, token: body.access_token, until: now + (body.expires_in ?? 3600) - 300 };
  return held.token;
}

export interface Push {
  title: string;
  body: string;
  /** What a tap opens. */
  data: Record<string, string>;
  /** The channels the app makes: one for messages, one for relays that failed. */
  channel: "messages" | "relay_failures";
  /** Replaces an earlier notification with the same tag, so one message shows once. */
  tag: string;
}

/** `gone`: the app was removed or signed out, so this token will never work again. */
export async function sendPush(account: ServiceAccount, bearer: string, token: string, push: Push): Promise<"sent" | "gone" | "failed"> {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: push.title, body: push.body },
        data: push.data,
        android: { priority: "HIGH", notification: { channel_id: push.channel, tag: push.tag } },
      },
    }),
  });
  if (res.ok) return "sent";
  const why = await res.text();
  if (res.status === 404 || why.includes("UNREGISTERED")) return "gone";
  console.error("push failed", res.status, why.slice(0, 300));
  return "failed";
}
