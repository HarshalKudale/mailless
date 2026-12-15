// What the dashboard's Relay failed view and Insights ask for.

import { afterEach, describe, expect, it, vi } from "vitest";
import { admin } from "../worker/routes/admin";
import { ingest } from "../worker/routes/ingest";
import { addListIndexes, migrate } from "../worker/schema";
import type { Env } from "../worker/env";
import type { Analytics, InboxWithStats, MessageRecord } from "../shared/types";
import { sqliteD1 } from "./helpers/d1";

afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const env = { DB: d1 } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const login = await admin.request("/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "a-long-test-password" }) }, env, ctx);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const dash = async <T = any>(path: string, method = "GET", body?: unknown) => {
    const r = await admin.request(path, { method, headers: { cookie, origin: "http://localhost", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env, ctx);
    return (await r.json()) as T;
  };
  const made = await dash("/inboxes", "POST", { name: "Hooks", mode: "server" });
  const post = async (title: string) => {
    const { Hono } = await import("hono");
    const app = new Hono<{ Bindings: Env }>().route("/v1", ingest);
    const r = await app.request(`/v1/in/${made.inbox.slug}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.api_key}` }, body: JSON.stringify({ title }) }, env, ctx);
    await Promise.all(pending.splice(0));
    return ((await r.json()) as { id: string }).id;
  };
  const hook = async () => (await dash(`/inboxes/${made.inbox.id}/destinations`, "POST", { type: "webhook", config: { url: "https://hooks.example.com/in" } })).destination as { id: string };
  const failed = async () => (await dash<{ messages: MessageRecord[] }>("/messages?folder=failed")).messages.map((m) => m.id);
  const stats = async () => (await dash<{ inboxes: InboxWithStats[] }>("/inboxes?totals=1")).inboxes[0].stats;
  return { d1, raw, dash, post, hook, failed, stats };
}

const answers = (status: number) => vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status })));

describe("relay failed", () => {
  it("lists a message while a relay of it is failing, and not once a retry gets through", async () => {
    const w = await setup();
    const quiet = await w.post("before there was a relay");
    const to = await w.hook();
    answers(503);
    const id = await w.post("will fail");
    expect(await w.failed()).toEqual([id]);
    expect(await w.stats()).toMatchObject({ total: 2, relay_failed: 1 });

    answers(200);
    await w.dash(`/messages/${id}/replay`, "POST", { target_id: to.id });
    expect(await w.failed()).toEqual([]);
    expect(await w.stats()).toMatchObject({ relay_failed: 0 });
    expect(quiet).toBeTruthy();
  });

  it("counts what was recorded on a message from before relay jobs", async () => {
    const w = await setup();
    const email = await w.post("old email failure");
    const chat = await w.post("old chat failure");
    w.raw.prepare("UPDATE messages SET forward_status = 'failed' WHERE id = ?").run(email);
    w.raw.prepare(`UPDATE messages SET deliveries = '[{"type":"slack","name":"Slack","status":"failed"}]' WHERE id = ?`).run(chat);
    // Messages like these were stored before version 17, which marked them as failing when it ran.
    await addListIndexes(w.d1);
    expect((await w.failed()).sort()).toEqual([email, chat].sort());
    expect(await w.stats()).toMatchObject({ relay_failed: 2 });
  });
});

describe("insights", () => {
  it("adds the buckets up to the totals, emailed copies included", async () => {
    const w = await setup();
    const sent = await w.post("emailed");
    await w.post("not emailed");
    w.raw.prepare("UPDATE messages SET forward_status = 'sent' WHERE id = ?").run(sent);
    const { analytics } = await w.dash<{ analytics: Analytics }>("/analytics?range=7d");
    expect(analytics.totals).toEqual({ total: 2, received: 2, filtered: 0, honeypot: 0, forwarded: 1, forward_failed: 0 });
    expect(analytics.series.reduce((n, p) => n + p.forwarded, 0)).toBe(1);
    expect(analytics.series.reduce((n, p) => n + p.received, 0)).toBe(2);
  });
  it("tells how the period compares, how relays did, and when, how and from what messages came", async () => {
    const w = await setup();
    const to = await w.hook();
    answers(503);
    const a = await w.post("one");
    const b = await w.post("two");
    answers(200);
    const c = await w.post("three");
    const old = await w.post("from the period before");
    const gone = await w.post("trashed");
    const day = 86_400_000;
    w.raw.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(Date.now() - 9 * day, old);
    w.raw.prepare("UPDATE messages SET trashed_at = ? WHERE id = ?").run(Date.now(), gone);
    w.raw.prepare("UPDATE messages SET visitor_hash = 'v1', user_agent = 'Mozilla/5.0 Chrome/130 Safari/537', duration_ms = 20, content_type = 'json' WHERE id IN (?, ?)").run(a, b);
    w.raw.prepare("UPDATE messages SET visitor_hash = 'v2', user_agent = 'curl/8', duration_ms = 400, content_type = 'text' WHERE id = ?").run(c);

    const { analytics: x } = await w.dash<{ analytics: Analytics }>("/analytics?range=7d");
    expect(x.totals.total).toBe(4);
    expect(x.previous).toMatchObject({ total: 1, received: 1, blocked: 0 });
    expect(x.visitors).toEqual({ unique: 2, messages: 3 });
    expect(x.latency.p50_ms).toBe(20);
    expect(x.latency.p95_ms).toBe(400);
    expect(x.heatmap.flat().reduce((n, v) => n + v, 0)).toBe(4);
    expect(x.heatmap).toHaveLength(7);
    expect(x.heatmap[0]).toHaveLength(24);
    expect(x.formats.find((f) => f.format === "json")?.count).toBe(3);
    expect(x.formats.find((f) => f.format === "text")?.count).toBe(1);
    expect(x.agents).toEqual(expect.arrayContaining([{ name: "Chrome", count: 2 }, { name: "Servers and scripts", count: 1 }]));
    expect(x.trash).toBe(1);

    expect(x.relays.sent).toBeGreaterThanOrEqual(1);
    expect(x.relays.failed).toBe(2);
    expect(x.relay_health).toHaveLength(1);
    expect(x.relay_health[0]).toMatchObject({ relay_id: to.id, type: "webhook", failed: 2 });
    expect(x.relay_failures[0]).toMatchObject({ relay_id: to.id, count: 2 });
    expect(x.by_inbox[0]).toMatchObject({ relay_total: x.relays.sent + x.relays.failed + x.relays.waiting });

    const { analytics: one } = await w.dash<{ analytics: Analytics }>("/analytics?range=24h");
    expect(one.previous.total).toBe(0);
  });
});
