import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admin } from "../worker/routes/admin";
import { ingest } from "../worker/routes/ingest";
import { addDeliveryHistory, migrate } from "../worker/schema";
import { MAX_HOPS, parseDestinationConfig } from "../worker/destinations";
import { listInboxesWithStats } from "../worker/inboxes";
import { verifySignature } from "../worker/signing";
import type { Env } from "../worker/env";
import type { DeliveryLog, MessageRecord } from "../shared/types";
import { sqliteD1 } from "./helpers/d1";

afterEach(() => vi.unstubAllGlobals());

const enc = new TextEncoder();
const hex = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");
const HOOK = "https://hooks.example.com/in?token=abc";

async function setup(inboxBody: Record<string, unknown> = { name: "Hooks", mode: "server" }, extra: Partial<Env> = {}) {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const env = { DB: d1, ...extra } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const login = await admin.request("/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "a-long-test-password" }) }, env, ctx);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const dash = async <T = any>(path: string, method = "GET", body?: unknown) => {
    const r = await admin.request(path, { method, headers: { cookie, origin: path.startsWith("https:") ? new URL(path).origin : "http://localhost", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env, ctx);
    return { status: r.status, body: (await r.json()) as T };
  };
  const made = (await dash("/inboxes", "POST", inboxBody)).body;
  const inbox = made.inbox as { id: string; slug: string };
  const key = made.api_key as string | null;
  const post = async (body: string, headers: Record<string, string> = {}, path = "/v1/in") => {
    // Mounted under /v1 as in the Worker, so the address the handler sees is the real one.
    const { Hono } = await import("hono");
    const app = new Hono<{ Bindings: Env }>().route("/v1", ingest);
    const r = await app.request(`${path}/${inbox.slug}`, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body }, env, ctx);
    await Promise.all(pending.splice(0));
    return { status: r.status, body: (await r.json()) as { ok: boolean; id: string; error?: { code: string } } };
  };
  const hook = async (config: Record<string, string> = { url: HOOK }) => (await dash(`/inboxes/${inbox.id}/destinations`, "POST", { type: "webhook", config })).body.destination as { id: string; summary: string };
  const open = async (id: string) => (await dash<{ message: MessageRecord; delivery_log: DeliveryLog[] }>(`/messages/${id}`)).body;
  return { env, raw, inbox, post, dash, hook, open };
}

/** Records what a webhook receiver was sent. */
function receiver(...responses: Response[]) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: init.body as string });
    return responses[calls.length - 1] ?? new Response("ok", { status: 200 });
  }));
  return calls;
}

describe("the two posting addresses", () => {
  it("/v1/in answers 201, /v1/send keeps answering 200", async () => {
    const { post } = await setup();
    expect((await post('{"a":1}')).status).toBe(201);
    expect((await post('{"a":1}', {}, "/v1/send")).status).toBe(200);
  });

  it("both answer a website's preflight", async () => {
    const { env, inbox } = await setup({ name: "Site", mode: "browser", allowed_origins: ["https://site.example"] });
    for (const path of ["in", "send"]) {
      const r = await ingest.request(`/${path}/${inbox.slug}`, { method: "OPTIONS", headers: { origin: "https://site.example" } }, env);
      expect([r.status, r.headers.get("access-control-allow-origin")]).toEqual([204, "https://site.example"]);
    }
  });

  it("takes plain text as the message", async () => {
    const { post, open } = await setup();
    const r = await post('{"not":"parsed"}', { "content-type": "text/plain; charset=utf-8" });
    const { message } = await open(r.body.id);
    expect(message).toMatchObject({ content_type: "text", payload: [["text", '{"not":"parsed"}']] });
  });
});

describe("forwarding to a webhook", () => {
  const BODY = '{ "event" :  "build",\n "ok": false }';

  it("sends the body exactly as received, signed, without the sender's credentials", async () => {
    const calls = receiver();
    const { post, hook, open } = await setup();
    const d = await hook({ url: HOOK, secret: "out-secret" });
    expect(d.summary).toBe("Webhook · hooks.example.com · signed");
    const { body } = await post(BODY, { "x-github-event": "push", "x-hub-signature-256": "sha256=abc", cookie: "a=1" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(HOOK);
    expect(calls[0].body).toBe(BODY);
    expect(calls[0].headers).toMatchObject({ "x-mailless-message-id": body.id, "x-mailless-signature": `sha256=${hex("out-secret", BODY)}`, "x-mailless-hops": "1", "x-github-event": "push" });
    for (const name of ["authorization", "cookie", "x-hub-signature-256"]) expect(calls[0].headers[name]).toBeUndefined();

    const { message, delivery_log } = await open(body.id);
    expect(message.headers).toMatchObject({ "x-github-event": "push", "x-hub-signature-256": "sha256=abc" });
    expect(message.headers).not.toHaveProperty("authorization");
    expect(message.headers).not.toHaveProperty("cookie");
    expect(delivery_log).toMatchObject([{ target_id: d.id, success: true, status_code: 200, response_snippet: "ok", attempt_type: "auto" }]);
  });

  it("is tried once, and a replay delivers the same body and records what came back", async () => {
    const calls = receiver(new Response("upstream down", { status: 502 }));
    const { post, hook, dash, open } = await setup();
    const d = await hook();
    const { body } = await post(BODY);
    expect(calls).toHaveLength(1);
    expect((await open(body.id)).message.deliveries).toMatchObject([{ status: "failed" }]);

    const r = await dash(`/messages/${body.id}/replay`, "POST", {});
    expect(r.body).toMatchObject({ ok: true, rebuilt: false, results: [{ target_id: d.id, success: true, status_code: 200, response_snippet: "ok" }] });
    expect(calls[1].body).toBe(BODY);
    const after = await open(body.id);
    expect(after.message.deliveries).toMatchObject([{ status: "sent" }]);
    expect(after.delivery_log.map((l) => [l.attempt_type, l.status_code])).toEqual([["replay", 200], ["auto", 502]]);
  });

  it("replays a switched-off destination only when named, and never replays spam", async () => {
    const calls = receiver();
    const { post, hook, dash, inbox } = await setup();
    const d = await hook();
    await dash(`/inboxes/${inbox.id}/destinations/${d.id}`, "PATCH", { enabled: false });
    const { body } = await post(BODY);
    expect(calls).toHaveLength(0);
    expect((await dash(`/messages/${body.id}/replay`, "POST", {})).body.error.code).toBe("no_targets");
    expect((await dash(`/messages/${body.id}/replay`, "POST", { target_id: d.id })).status).toBe(200);
    expect(calls).toHaveLength(1);
    await dash(`/messages/${body.id}`, "PATCH", { spam: true });
    expect((await dash(`/messages/${body.id}/replay`, "POST", { target_id: d.id })).body.error.code).toBe("not_forwardable");
    expect(calls).toHaveLength(1);
  });

  it("rebuilds a website form as JSON, without the honeypot or control fields", async () => {
    const calls = receiver();
    const { post, hook, raw } = await setup({ name: "Site", mode: "browser", allowed_origins: ["https://site.example"], honeypot_field: "website" });
    await hook();
    await post("name=Ada&message=hi&website=&_redirect=https%3A%2F%2Felsewhere.example", { "content-type": "application/x-www-form-urlencoded", origin: "https://site.example" });
    expect(JSON.parse(calls[0].body)).toEqual({ name: "Ada", message: "hi" });
    expect(calls[0].headers["x-mailless-rebuilt"]).toBe("true");
    expect(raw.prepare("SELECT raw_gz FROM messages").get()).toEqual({ raw_gz: null });
  });

  it("doesn't keep the original body when the inbox only lets some fields through", async () => {
    const calls = receiver();
    const { post, hook } = await setup({ name: "Hooks", mode: "server", filters: { allowedFields: ["a"] } });
    await hook();
    await post('{"a":"1","private":"2"}');
    expect(JSON.parse(calls[0].body)).toEqual({ a: "1" });
  });

  it("stops a message that has been round too many times", async () => {
    const calls = receiver();
    const { post, hook, open } = await setup();
    await hook();
    const { body } = await post(BODY, { "x-mailless-hops": String(MAX_HOPS) });
    expect(calls).toHaveLength(0);
    expect((await open(body.id)).delivery_log).toMatchObject([{ success: false, status_code: null }]);
  });

  it("accepts only public https addresses, and not this instance", async () => {
    for (const url of ["http://example.com/x", "https://127.0.0.1/x", "https://[::1]/", "https://localhost/", "https://db.internal/", "https://user:pw@example.com/", "nonsense"]) {
      expect(parseDestinationConfig("webhook", { url }).ok, url).toBe(false);
    }
    const { dash, inbox } = await setup();
    // Served from a real-looking host: the default "localhost" is refused by the address check before this one.
    const r = await dash(`https://mail.example.com/inboxes/${inbox.id}/destinations`, "POST", { type: "webhook", config: { url: "https://mail.example.com/v1/in/x" } });
    expect(r.body.error).toMatchObject({ field: "url", message: expect.stringMatching(/itself/) });
  });
});

describe("Stripe and HMAC-SHA256 signatures", () => {
  const body = '{"type":"invoice.paid",  "id":"evt_1"}';
  const secret = "whsec_abcdefghijklmnopqrstuvwx";
  const now = () => Math.floor(Date.now() / 1000);
  const stripe = (t: number, s = secret, signed = body) => ({ "stripe-signature": `t=${t},v1=${"0".repeat(64)},v1=${hex(s, `${t}.${signed}`)}` });

  it("checks Stripe's timestamped scheme", async () => {
    const ok = (h: Record<string, string>) => verifySignature("stripe", secret, new Headers(h), enc.encode(body)).then((r) => r.ok);
    expect(await ok(stripe(now()))).toBe(true);
    expect(await ok(stripe(now() - 600))).toBe(false);
    expect(await ok(stripe(now(), "whsec_someoneelsessecretvalue"))).toBe(false);
    expect(await ok(stripe(now(), secret, body + " "))).toBe(false);
    expect(await ok({ "stripe-signature": "nonsense" })).toBe(false);
  });

  it("checks a plain HMAC, as Razorpay sends it, end to end", async () => {
    const { post, dash, inbox, open } = await setup();
    expect((await dash(`/inboxes/${inbox.id}/signing`, "PUT", { scheme: "hmac_sha256", secret: "rzp-secret" })).status).toBe(200);
    const good = await post(body, { authorization: "", "x-razorpay-signature": hex("rzp-secret", body) });
    expect(good.status).toBe(201);
    expect((await open(good.body.id)).message.auth_via).toBe("signature");
    expect((await post(body, { authorization: "", "x-razorpay-signature": hex("wrong", body) })).status).toBe(401);
  });

  it("needs Stripe's own secret", async () => {
    const { dash, inbox } = await setup();
    expect((await dash(`/inboxes/${inbox.id}/signing`, "PUT", { scheme: "stripe" })).status).toBe(400);
    expect((await dash(`/inboxes/${inbox.id}/signing`, "PUT", { scheme: "stripe", secret })).status).toBe(200);
  });
});

describe("archive", () => {
  it("takes a message out of the inbox and the unread count without deleting it", async () => {
    const { env, post, dash } = await setup();
    const { body } = await post('{"a":1}');
    const ids = async (folder: string) => ((await dash(`/messages?folder=${folder}`)).body.messages as { id: string }[]).map((m) => m.id);
    await dash(`/messages/${body.id}`, "PATCH", { archived: true });
    expect(await ids("inbox")).toEqual([]);
    expect(await ids("archived")).toEqual([body.id]);
    expect(await ids("all")).toEqual([body.id]);
    expect((await listInboxesWithStats(env))[0].stats.unread).toBe(0);
    await dash("/messages/bulk", "POST", { ids: [body.id], action: "unarchive" });
    expect(await ids("inbox")).toEqual([body.id]);
  });
});

describe("storage", () => {
  it("the migration is safe to run again, and history goes with its message", async () => {
    receiver();
    const { env, raw, post, hook, dash } = await setup();
    await hook();
    const { body } = await post('{"a":1}');
    await addDeliveryHistory(env.DB);
    const logs = () => (raw.prepare("SELECT COUNT(*) AS n FROM delivery_logs").get() as { n: number }).n;
    expect(logs()).toBe(1);
    await dash(`/messages/${body.id}`, "DELETE");
    expect(logs()).toBe(0);
  });

  it("turns a flood away at the edge before writing anything", async () => {
    const { post, raw } = await setup(undefined, { INGEST_LIMITER: { limit: async ({ key }) => ({ success: !key.startsWith("inbox:") }) } });
    expect((await post('{"a":1}')).status).toBe(429);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
  });
});
