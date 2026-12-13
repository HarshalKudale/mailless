// The phone app's notifications on a deployment of one's own: which phones hear about what, and that nothing is sent
// without the secret or with an extension.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../worker/app";
import { ensureSchema } from "../worker/schema";
import type { Env } from "../worker/env";
import type { Extension } from "../worker/extension";
import { sqliteD1 } from "./helpers/d1";
import { client, inboxFor, internet, ORIGIN } from "./helpers/accounts";
import { DEVICES, FORGET_AFTER_MS } from "../worker/push";
import { sweepRelays } from "../worker/sweep";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PHONE = "phone-token_of-the-owner:APA91b";
const OTHER = "second-phone-token_0000:APA91b";

interface Pushed { token: string; notification: { title: string; body: string }; data: Record<string, string>; android: { notification: { channel_id: string; tag: string } } }

async function deployment(configured = true, extension?: Extension, vars: Partial<Env> = {}) {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----\n`;
  const pushed: Pushed[] = [];
  const gone = new Set<string>();
  const net = internet((u, body) => {
    if (u.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "for-fcm", expires_in: 3600 });
    if (u.href !== "https://fcm.googleapis.com/v1/projects/ml-test/messages:send") return undefined;
    const { message } = JSON.parse(body) as { message: Pushed };
    if (gone.has(message.token)) return Response.json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
    pushed.push(message);
    return Response.json({ name: "sent" });
  });
  const { d1, raw } = sqliteD1();
  const env = { DB: d1, EMAIL: { send: vi.fn() }, ...(configured ? { FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: "ml-test", client_email: "push@ml-test.iam.gserviceaccount.com", private_key: pem }) } : {}), ...(extension ? { EXTENSION: extension } : {}), ...vars } as unknown as Env;
  await ensureSchema(env);
  const { request, as, send } = client(createApp(extension), env);
  const signedUp = await request("/api/admin/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "a-long-random-password" }) });
  const cookie = (signedUp.headers.get("set-cookie") ?? "").split(";")[0];
  const owner = { id: "owner", cookie, api: as(cookie) };
  const register = (token: string, choices: Record<string, unknown> = {}) => owner.api("/push", "PUT", { token, ...choices });
  const devices = () => (raw.prepare("SELECT token FROM phone_devices ORDER BY token").all() as { token: string }[]).map((d) => d.token);
  const forget = (token: unknown) => request("/api/push/forget", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  return { env, raw, net, pushed, gone, request, as, send, owner, register, devices, forget };
}

async function withInbox() {
  const w = await deployment();
  const inbox = await inboxFor(w.owner);
  return { ...w, inbox, post: (body: object) => w.send(inbox.slug, inbox.key, body) };
}

describe("push notifications on your own deployment", () => {
  it("tell the app whether this deployment can send them", async () => {
    for (const configured of [true, false]) {
      const w = await deployment(configured);
      const session = (await (await w.request("/api/admin/session")).json()) as { push?: true };
      expect(session.push).toBe(configured ? true : undefined);
    }
  });

  it("hand the app the Firebase project to start with, if one is named", async () => {
    const config = { apiKey: "AIzaSyExample", appId: "1:123456789:android:abc123", messagingSenderId: "123456789", projectId: "ml-test" };
    const offered = async (vars: Partial<Env>, configured = true) => {
      const w = await deployment(configured, undefined, vars);
      return ((await (await w.request("/api/admin/session")).json()) as { push?: true; push_config?: unknown }).push_config;
    };
    expect(await offered({ FCM_CLIENT_CONFIG: JSON.stringify(config) })).toEqual(config);
    // Whitespace from pasting is dropped, other keys are not passed on.
    expect(await offered({ FCM_CLIENT_CONFIG: JSON.stringify({ ...config, apiKey: ` ${config.apiKey}\n`, extra: "x" }) })).toEqual(config);
    // Not named, not valid, incomplete, or of another project than the key that sends: nothing is offered.
    expect(await offered({})).toBeUndefined();
    expect(await offered({ FCM_CLIENT_CONFIG: "{nope" })).toBeUndefined();
    expect(await offered({ FCM_CLIENT_CONFIG: JSON.stringify({ ...config, appId: "" }) })).toBeUndefined();
    expect(await offered({ FCM_CLIENT_CONFIG: JSON.stringify({ ...config, messagingSenderId: 123 }) })).toBeUndefined();
    expect(await offered({ FCM_CLIENT_CONFIG: JSON.stringify({ ...config, projectId: "someone-else" }) })).toBeUndefined();
    // Without the service account there is nothing to send with, so nothing to start the app for.
    expect(await offered({ FCM_CLIENT_CONFIG: JSON.stringify(config) }, false)).toBeUndefined();
  });

  it("reach a registered phone when a message arrives", async () => {
    const w = await withInbox();
    expect((await w.register(PHONE)).status).toBe(200);
    const sent = (await (await w.post({ name: "Priya Nair", message: "40 chairs please" })).json()) as { id: string };
    expect(w.pushed).toHaveLength(1);
    expect(w.pushed[0]).toMatchObject({ token: PHONE, notification: { title: "Priya Nair" }, data: { inbox: w.inbox.id, message: sent.id }, android: { notification: { channel_id: "messages", tag: `message:${sent.id}` } } });
    expect(w.net.calls.find((c) => c.url.includes("messages:send"))?.auth).toBe("Bearer for-fcm");
  });

  it("need a signed-in dashboard to register a phone, but not to be forgotten", async () => {
    const w = await withInbox();
    const anonymous = await w.as("")("/push", "PUT", { token: PHONE });
    expect(anonymous.status).toBe(401);
    expect(w.devices()).toEqual([]);
    await w.register(PHONE);
    expect((await w.forget(PHONE)).status).toBe(200);
    expect(w.devices()).toEqual([]);
    expect((await w.forget("short")).status).toBe(400);
  });

  it("only write to the database to forget a phone that is on the list", async () => {
    const w = await withInbox();
    const writes: string[] = [];
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    w.env.DB.prepare = ((sql: string) => (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) && writes.push(sql), prepare(sql))) as typeof w.env.DB.prepare;
    for (let i = 0; i < 5; i++) expect((await w.forget(PHONE.slice(0, -1) + String(i))).status).toBe(200);
    expect(writes.filter((sql) => sql.includes("phone_devices"))).toEqual([]);
  });

  it("follow what each phone chose", async () => {
    const w = await withInbox();
    await w.register(PHONE, { previews: false });
    await w.register(OTHER, { new_messages: false });
    await w.post({ name: "Priya Nair", message: "hello" });
    expect(w.pushed.map((p) => [p.token, p.notification])).toEqual([[PHONE, { title: "PostSink", body: "New message" }]]);

    w.pushed.length = 0;
    await w.register(PHONE, { muted: [w.inbox.id] });
    await w.post({ name: "Priya Nair", message: "again" });
    expect(w.pushed).toEqual([]);
  });

  it("say when a relay fails for good", async () => {
    const w = await withInbox();
    expect((await w.owner.api(`/inboxes/${w.inbox.id}/destinations`, "POST", { type: "webhook", name: "Orders", config: { url: "https://hooks.example/in" } })).status).toBeLessThan(300);
    await w.register(PHONE, { new_messages: false });
    await w.register(OTHER, { new_messages: false, relay_failures: false });
    w.net.failHooks();
    await w.post({ name: "Priya", message: "hi" });
    await sweepRelays(w.env, Date.now() + 6 * 60_000);
    expect(w.pushed).toEqual([]);
    await sweepRelays(w.env, Date.now() + 40 * 60_000);
    expect(w.pushed).toHaveLength(1);
    expect(w.pushed[0]).toMatchObject({ token: PHONE, notification: { title: "Relay failed" }, android: { notification: { channel_id: "relay_failures" } } });
  });

  it("forget a phone Google says is gone, and keep to the newest few", async () => {
    const w = await withInbox();
    await w.register(PHONE);
    w.gone.add(PHONE);
    await w.post({ name: "a", message: "b" });
    expect(w.devices()).toEqual([]);

    for (let i = 0; i < DEVICES + 2; i++) await w.register(`phone-${i}-token_0000000000:APA91b`);
    expect(w.devices()).toHaveLength(DEVICES);
  });

  it("stop for a phone that hasn't been seen for a month, and when everyone is signed out", async () => {
    const w = await withInbox();
    await w.register(PHONE);
    w.raw.prepare("UPDATE phone_devices SET seen_at = ?").run(Date.now() - FORGET_AFTER_MS - 1000);
    await w.post({ name: "a", message: "b" });
    expect(w.pushed).toEqual([]);

    await w.register(PHONE);
    expect((await w.owner.api("/sign-out-everywhere", "POST")).status).toBe(200);
    expect(w.devices()).toEqual([]);
  });

  it("send nothing, and offer nothing, without the secret", async () => {
    const w = await deployment(false);
    const inbox = await inboxFor(w.owner);
    expect((await w.register(PHONE)).status).toBe(404);
    await w.send(inbox.slug, inbox.key, { name: "a", message: "b" });
    expect(w.pushed).toEqual([]);
    expect(w.net.calls.some((c) => c.url.includes("googleapis.com"))).toBe(false);
  });

  it("do nothing here when there is an extension", async () => {
    const notify = vi.fn(async () => {});
    const extension = { account: async () => null, signOut() {}, limits: async () => ({}), allowance: async () => true, purge: async () => {}, notify } as unknown as Extension;
    const w = await deployment(true, extension);
    // Core's routes aren't mounted, so a device can't be registered through them, and nothing goes to Google.
    expect((await w.request("/api/push/forget", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: PHONE }) })).status).toBe(404);
    expect(w.net.calls.some((c) => c.url.includes("googleapis.com"))).toBe(false);
    expect(ORIGIN).toBeTruthy();
  });
});
