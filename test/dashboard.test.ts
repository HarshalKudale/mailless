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
});
