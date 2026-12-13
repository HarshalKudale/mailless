// Notifications on the phone app of one's own deployment, for someone running PostSink themselves. The app registers its
// Firebase token here with what it wants to hear about; a new message or a relay that failed is then sent to it.
// Nothing is sent, and the app offers nothing, until the `FCM_SERVICE_ACCOUNT` secret is set (fcm.ts).
//
// With an extension (accounts) none of this is on: it brings its own devices and its own routes.

import { edgeAllows, limitKey } from "./ratelimit";
import { Hono } from "hono";
import type { Env } from "./env";
import type { Happened } from "./extension";
import { clip } from "./destinations";
import { accessToken, sendPush, serviceAccount, type Push } from "./fcm";

/** A phone that hasn't opened the app for this long hears nothing more until it does. */
export const FORGET_AFTER_MS = 30 * 86_400_000;
/** The newest this many phones. Each costs a request, and Workers Free rations those. */
export const DEVICES = 5;

interface Device { token: string; new_messages: number; relay_failures: number; previews: number; muted: string }

/** Who a message is from, for the first line of a notification: a name if it has one, else an address. */
const senderOf = (fields: [string, string][]) =>
  [/^(full[_ ]?)?name$/i, /^(e-?mail|from)$/i].map((re) => fields.find(([k, v]) => re.test(k) && v.trim())?.[1].trim()).find(Boolean);

function wording(h: Happened, previews: boolean): { title: string; body: string } {
  if (h.kind === "relay_failed") {
    return { title: "Relay failed", body: previews ? clip(`${h.relay} didn't take “${h.subject}”`, 200) : "A message couldn't be sent on" };
  }
  if (!previews) return { title: "PostSink", body: "New message" };
  return { title: clip(senderOf(h.fields) ?? h.inbox.name, 80), body: clip(h.subject || h.inbox.name, 200) };
}

/** Sends what happened to the phones that want to hear it. Never throws into relaying: `tell` catches it. */
export async function notifyPhones(env: Env, happened: Happened): Promise<void> {
  const account = serviceAccount(env);
  if (!account || env.EXTENSION) return;
  const { results } = await env.DB.prepare("SELECT token, new_messages, relay_failures, previews, muted FROM phone_devices WHERE seen_at > ? ORDER BY seen_at DESC LIMIT ?")
    .bind(Date.now() - FORGET_AFTER_MS, DEVICES).all<Device>();
  const wanting = results.filter((d) => (happened.kind === "message" ? d.new_messages : d.relay_failures) && !(JSON.parse(d.muted) as string[]).includes(happened.inbox.id));
  if (!wanting.length) return;
  const bearer = await accessToken(account);
  await Promise.all(wanting.map(async (d) => {
    const push: Push = {
      ...wording(happened, !!d.previews),
      data: { inbox: happened.inbox.id, message: happened.messageId },
      // One notification for each message and kind, however many relays failed.
      channel: happened.kind === "message" ? "messages" : "relay_failures",
      tag: `${happened.kind}:${happened.messageId}`,
    };
    if ((await sendPush(account, bearer, d.token, push)) === "gone") await env.DB.prepare("DELETE FROM phone_devices WHERE token = ?").bind(d.token).run();
  }));
}

const isToken = (v: unknown): v is string => typeof v === "string" && /^[\w:-]{20,4096}$/.test(v);
const invalid = { ok: false, error: { code: "invalid_request", message: "That isn't a device registration." } };

/** `/api/admin/push`, behind the dashboard's sign-in. The phone holds the choices, and sends them all each time. */
export const pushDevices = new Hono<{ Bindings: Env }>().put("/", async (c) => {
  if (!serviceAccount(c.env)) return c.json({ ok: false, error: { code: "not_found", message: "Notifications aren't set up on this server." } }, 404);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const muted = body?.muted ?? [];
  if (!body || !isToken(body.token) || !Array.isArray(muted) || muted.length > 200 || !muted.every((id) => typeof id === "string" && id.length <= 64)) {
    return c.json(invalid, 400);
  }
  const on = (key: string) => (body[key] === false ? 0 : 1);
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO phone_devices (token, new_messages, relay_failures, previews, muted, seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(token) DO UPDATE SET new_messages = excluded.new_messages, relay_failures = excluded.relay_failures,
         previews = excluded.previews, muted = excluded.muted, seen_at = excluded.seen_at`,
    ).bind(body.token, on("new_messages"), on("relay_failures"), on("previews"), JSON.stringify(muted), Date.now()),
    c.env.DB.prepare("DELETE FROM phone_devices WHERE token NOT IN (SELECT token FROM phone_devices ORDER BY seen_at DESC LIMIT ?)").bind(DEVICES),
  ]);
  return c.json({ ok: true });
});

/**
 * `/api/push/forget`: stops a phone hearing anything. It needs no session, because the app learns it was signed out
 * only once its session is gone; knowing the token is enough, and all it can do is quieten that one phone.
 */
export const pushForget = new Hono<{ Bindings: Env }>().post("/", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
  if (!isToken(body?.token)) return c.json(invalid, 400);
  // Open to anyone, so a flood is turned away at the edge, and only a token that is on the list costs a write.
  if (!(await edgeAllows(c.env.AUTH_LIMITER, `forget:${limitKey(c.req.header("CF-Connecting-IP") ?? "unknown")}`))) {
    return c.json({ ok: false, error: { code: "too_many_attempts", message: "Too many requests. Try again in a minute." } }, 429, { "Retry-After": "60" });
  }
  const known = await c.env.DB.prepare("SELECT 1 AS x FROM phone_devices WHERE token = ?").bind(body.token).first();
  if (known) await c.env.DB.prepare("DELETE FROM phone_devices WHERE token = ?").bind(body.token).run();
  return c.json({ ok: true });
});
