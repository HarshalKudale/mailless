import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admin } from "../worker/routes/admin";
import { ingest } from "../worker/routes/ingest";
import { addDeliveryHistory, migrate } from "../worker/schema";
import { MAX_HOPS, parseDestinationConfig } from "../worker/destinations";
import { listInboxesWithStats } from "../worker/inboxes";
import { verifySignature } from "../worker/signing";
import { sweepRelays } from "../worker/sweep";
import { claimDue } from "../worker/relays";
import { takeRetries, type QueuedMessage } from "../worker/relay-queue";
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
    calls.push({ url, headers: init.headers as Record<string, string>, body: typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array) });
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

  it("sends the body and headers exactly as received, signed, without the sender's credentials", async () => {
    const calls = receiver();
    const { post, hook, open } = await setup();
    const d = await hook({ url: HOOK, secret: "out-secret" });
    expect(d.summary).toBe("Webhook · hooks.example.com · signed");
    const { body } = await post(BODY, { "x-github-event": "push", "x-hub-signature-256": "sha256=abc", cookie: "a=1" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(HOOK);
    expect(calls[0].body).toBe(BODY);
    expect(calls[0].headers).toMatchObject({ "x-postsink-message-id": body.id, "x-postsink-signature": `sha256=${hex("out-secret", BODY)}`, "x-postsink-hops": "1", "x-github-event": "push", "x-hub-signature-256": "sha256=abc", "content-type": "application/json" });
    for (const name of ["authorization", "cookie", "x-postsink-rebuilt"]) expect(calls[0].headers[name]).toBeUndefined();
    // The timestamped signature, which lets the endpoint refuse a replay.
    const t = calls[0].headers["x-postsink-timestamp"];
    expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(60);
    expect(calls[0].headers["x-postsink-signature-v2"]).toBe(`t=${t},v1=${hex("out-secret", `${t}.${BODY}`)}`);

    const { message, delivery_log } = await open(body.id);
    expect(message.headers).toMatchObject({ "x-github-event": "push", "x-hub-signature-256": "sha256=abc" });
    expect(message.headers).not.toHaveProperty("authorization");
    expect(message.headers).not.toHaveProperty("cookie");
    expect(delivery_log).toMatchObject([{ target_id: d.id, success: true, status_code: 200, response_snippet: "ok", attempt_type: "auto" }]);
  });

  it("a retry by hand delivers the same body and records what came back", async () => {
    const calls = receiver(new Response("upstream down", { status: 502 }), new Response("still down", { status: 502 }));
    const { post, hook, dash, open } = await setup();
    const d = await hook();
    const { body } = await post(BODY);
    expect(calls).toHaveLength(2); // the first try and the immediate retry
    expect((await open(body.id)).message.deliveries).toMatchObject([{ status: "failed", relay_id: d.id, retry_at: expect.any(Number) }]);

    const r = await dash(`/messages/${body.id}/replay`, "POST", {});
    expect(r.body).toMatchObject({ ok: true, rebuilt: false, results: [{ target_id: d.id, success: true, status_code: 200, response_snippet: "ok" }] });
    expect(calls[2].body).toBe(BODY);
    const after = await open(body.id);
    expect(after.message.deliveries).toMatchObject([{ status: "sent" }]);
    expect(after.delivery_log.map((l) => [l.attempt_type, l.status_code])).toEqual([["replay", 200], ["auto", 502], ["auto", 502]]);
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

  it("relays a website form as it was posted", async () => {
    const calls = receiver();
    const { post, hook } = await setup({ name: "Site", mode: "browser", allowed_origins: ["https://site.example"], honeypot_field: "website" });
    await hook();
    const form = "name=Ada&message=hi+there&website=";
    await post(form, { "content-type": "application/x-www-form-urlencoded", origin: "https://site.example" });
    expect(calls[0].body).toBe(form);
    expect(calls[0].headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(calls[0].headers).not.toHaveProperty("origin");
  });

  it("sends everything on as it came, markup and all, whatever an inbox once asked to have removed", async () => {
    const calls = receiver();
    const { post, hook, open } = await setup({ name: "Hooks", mode: "server", filters: { allowedFields: ["a"], stripHtml: true } });
    await hook();
    const body = '{"a":"<b>1</b>","private":"2", "empty":""}';
    const sent = await post(body);
    expect(calls[0].body).toBe(body);
    // The dashboard shows it all as written, leaving out only what was left blank.
    expect((await open(sent.body.id)).message.payload).toEqual([["a", "<b>1</b>"], ["private", "2"]]);
    expect(calls[0].headers).not.toHaveProperty("x-postsink-rebuilt");
  });

  it("stops a message that has been round too many times", async () => {
    const header = "x-postsink-hops";
    const calls = receiver();
    const { post, hook, open } = await setup();
    await hook();
    const { body } = await post(BODY, { [header]: String(MAX_HOPS) });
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
    expect(raw.prepare("SELECT COUNT(*) AS n FROM relay_jobs").get()).toEqual({ n: 1 });
    await dash(`/messages/${body.id}`, "DELETE");
    expect(logs()).toBe(0);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM relay_jobs").get()).toEqual({ n: 0 });
  });

  it("turns a flood away at the edge before writing anything", async () => {
    const { post, raw } = await setup(undefined, { INGEST_LIMITER: { limit: async ({ key }) => ({ success: !key.startsWith("inbox:") }) } });
    expect((await post('{"a":1}')).status).toBe(429);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
  });
});

describe("automatic retries", () => {
  const MIN = 60_000;
  const down = () => receiver(...Array.from({ length: 20 }, () => new Response("down", { status: 503 })));
  const job = (raw: Awaited<ReturnType<typeof setup>>["raw"]) => raw.prepare("SELECT * FROM relay_jobs").get() as { state: string; attempts: number; next_attempt_at: number | null; manual: number };
  /** Runs the cron as if this much time had passed since the retry was scheduled. */
  const later = (env: Env, raw: Awaited<ReturnType<typeof setup>>["raw"], early = 0) => sweepRelays(env, job(raw).next_attempt_at! - early);

  it("tries at once, after 5 minutes and after 30 more, then waits to be retried by hand", async () => {
    const calls = down();
    const { env, raw, post, hook, open } = await setup();
    await hook();
    const started = Date.now();
    const { body } = await post('{"a":1}');
    expect(calls).toHaveLength(2);
    expect(job(raw)).toMatchObject({ state: "failed", attempts: 2 });
    expect(job(raw).next_attempt_at! - started).toBeGreaterThanOrEqual(5 * MIN);
    expect(job(raw).next_attempt_at! - started).toBeLessThan(6 * MIN);

    expect(await later(env, raw, MIN)).toBe(0); // not due yet
    expect(await later(env, raw)).toBe(1);
    expect(calls).toHaveLength(3);
    expect(job(raw)).toMatchObject({ state: "failed", attempts: 3 });
    expect(job(raw).next_attempt_at! - Date.now()).toBeGreaterThan(29 * MIN);

    expect(await later(env, raw)).toBe(1);
    expect(calls).toHaveLength(4);
    expect(job(raw)).toMatchObject({ state: "failed", attempts: 4, next_attempt_at: null });
    expect(await sweepRelays(env, Date.now() + 365 * 24 * 60 * MIN)).toBe(0);
    expect((await open(body.id)).delivery_log).toHaveLength(4);
  });

  it("looks for due jobs by their time, not through every message", async () => {
    const { env, raw } = await setup();
    let sql = "";
    await claimDue({ ...env, DB: { prepare: (q: string) => env.DB.prepare((sql = q)) } as unknown as D1Database }, 5);
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(0, 0, 5).map((r) => (r as { detail: string }).detail);
    expect(plan.find((d) => / [jm] USING /.test(d))).toContain("idx_relay_jobs_due");
  });

  it("stops as soon as one gets through", async () => {
    const calls = receiver(new Response("down", { status: 503 }), new Response("down", { status: 503 }), new Response("ok"));
    const { env, raw, post, hook } = await setup();
    await hook();
    await post('{"a":1}');
    await later(env, raw);
    expect(calls).toHaveLength(3);
    expect(job(raw)).toMatchObject({ state: "sent", next_attempt_at: null });
    expect(calls[2].body).toBe('{"a":1}');
  });

  it("are dropped when someone retries by hand, even if that fails too", async () => {
    const calls = down();
    const { env, raw, post, hook, dash } = await setup();
    await hook();
    const { body } = await post('{"a":1}');
    await dash(`/messages/${body.id}/replay`, "POST", {});
    expect(job(raw)).toMatchObject({ state: "failed", manual: 1, next_attempt_at: null });
    expect(await sweepRelays(env, Date.now() + 60 * MIN)).toBe(0);
    expect(calls).toHaveLength(3);
  });

  it("are dropped for a message moved to Spam, and for a relay switched off", async () => {
    const calls = down();
    const { env, raw, post, hook, dash, inbox } = await setup();
    const d = await hook();
    const first = await post('{"a":1}');
    await dash(`/messages/${first.body.id}`, "PATCH", { spam: true });
    expect(await sweepRelays(env, Date.now() + 60 * MIN)).toBe(0);

    raw.prepare("DELETE FROM messages").run();
    await post('{"a":2}');
    await dash(`/inboxes/${inbox.id}/destinations/${d.id}`, "PATCH", { enabled: false });
    const before = calls.length;
    expect(await later(env, raw)).toBe(1);
    expect(calls).toHaveLength(before);
    expect(job(raw)).toMatchObject({ state: "failed", next_attempt_at: null });
  });

  it("picks up a first try that never finished", async () => {
    const calls = receiver();
    const { env, raw, post, hook } = await setup();
    await hook();
    await post('{"a":1}');
    // As if the Worker had stopped right after storing: pending, and its lease run out.
    raw.prepare("UPDATE relay_jobs SET state = 'pending', attempts = 0, next_attempt_at = 1").run();
    expect(await sweepRelays(env)).toBe(1);
    expect(calls).toHaveLength(2);
    expect(job(raw)).toMatchObject({ state: "sent", attempts: 1 });
  });

  describe("on a relay queue", () => {
    /** A stand-in for a Cloudflare queue: keeps what was sent, with its delay. */
    function queue() {
      const sent: { body: unknown; delaySeconds?: number }[] = [];
      return { sent, RELAY_QUEUE: { send: async (body: unknown, opts?: { delaySeconds?: number }) => void sent.push({ body, ...opts }) } };
    }
    /** Hands these notes to the consumer at `now`, and says which were acked and which put back. */
    async function deliver(env: Env, bodies: unknown[], now = Date.now()) {
      const acked: unknown[] = [];
      const again: unknown[] = [];
      const messages: QueuedMessage[] = bodies.map((body) => ({ body, ack: () => void acked.push(body), retry: () => void again.push(body) }));
      await takeRetries({ messages }, env, now);
      return { acked, again };
    }

    it("puts each retry on the queue with its delay, and makes it when the note comes back", async () => {
      const calls = down();
      const q = queue();
      const { env, raw, post, hook } = await setup(undefined, { RELAY_QUEUE: q.RELAY_QUEUE });
      await hook();
      await post('{"a":1}');
      expect(q.sent).toHaveLength(1);
      expect(q.sent[0].delaySeconds).toBeGreaterThanOrEqual(299);
      expect(q.sent[0].delaySeconds).toBeLessThanOrEqual(300);

      const note = q.sent[0].body;
      expect(await deliver(env, [note], job(raw).next_attempt_at!)).toEqual({ acked: [note], again: [] });
      expect(calls).toHaveLength(3);
      expect(job(raw)).toMatchObject({ state: "failed", attempts: 3 });
      expect(q.sent).toHaveLength(2);
      expect(q.sent[1].delaySeconds).toBeGreaterThan(29 * 60);
    });

    it("sends nothing for a note that comes back early, twice, or after the cron took it", async () => {
      const calls = down();
      const q = queue();
      const { env, raw, post, hook } = await setup(undefined, { RELAY_QUEUE: q.RELAY_QUEUE });
      await hook();
      await post('{"a":1}');
      const note = q.sent[0].body;
      const due = job(raw).next_attempt_at!;

      await deliver(env, [note], due - 60_000);
      expect(calls).toHaveLength(2);
      await deliver(env, [note, note], due);
      expect(calls).toHaveLength(3);
      expect(await sweepRelays(env, due)).toBe(0);
      await deliver(env, [note], due);
      expect(calls).toHaveLength(3);
    });

    it("drops notes for jobs retried by hand, and notes it can't read", async () => {
      const calls = down();
      const q = queue();
      const { env, raw, post, hook, dash } = await setup(undefined, { RELAY_QUEUE: q.RELAY_QUEUE });
      await hook();
      const { body } = await post('{"a":1}');
      const due = job(raw).next_attempt_at!;
      await dash(`/messages/${body.id}/replay`, "POST", {});
      const { acked } = await deliver(env, [q.sent[0].body, "junk", { message_id: 1 }], due);
      expect(acked).toHaveLength(3);
      expect(calls).toHaveLength(3);
    });

    it("leaves the retry to the cron when the queue won't take it", async () => {
      const calls = down();
      const { env, raw, post, hook } = await setup(undefined, { RELAY_QUEUE: { send: async () => { throw new Error("queue down"); } } });
      await hook();
      await post('{"a":1}');
      expect(job(raw)).toMatchObject({ state: "failed", attempts: 2 });
      expect(await later(env, raw)).toBe(1);
      expect(calls).toHaveLength(3);
    });
  });

  it("can't be used to add test messages, and rations tests of a relay", async () => {
    const calls = down();
    const { raw, hook, dash, inbox } = await setup();
    const { id } = await hook();
    await expect(dash(`/inboxes/${inbox.id}/send-test`, "POST", {})).rejects.toThrow(); // no such route: a plain 404
    expect(raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
    const tests = [];
    for (let i = 0; i < 8; i++) tests.push((await dash(`/inboxes/${inbox.id}/destinations/${id}/test`, "POST", {})).status);
    expect(tests).toEqual([502, 502, 502, 502, 502, 502, 429, 429]);
    expect(calls).toHaveLength(6);
  });
});
