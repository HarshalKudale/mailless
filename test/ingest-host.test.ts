// The ingest host takes posted messages and nothing else: no dashboard, no hosted form pages, no reading.

import { describe, expect, it, vi } from "vitest";
import { createWorker, ingestPath } from "../worker/app";
import { migrate } from "../worker/schema";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

async function world() {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  raw.prepare(
    `INSERT INTO mappings (id, slug, name, mode, sender_email, sender_domain, receiver_email, allowed_origins, verified_at, created_at, updated_at)
     VALUES ('i1', 'f0e1d2c3-0000-4000-8000-000000000001', 'Site', 'browser', '', '', '', '["https://site.example"]', 0, 1, 1)`,
  ).run();
  const assets = vi.fn(async () => new Response("<html>dashboard</html>", { headers: { "content-type": "text/html" } }));
  const env = { DB: d1, ASSETS: { fetch: assets }, INGEST_HOST: "in.example.com" } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const worker = createWorker();
  const fetch = async (url: string, init: RequestInit = {}) => {
    const r = await worker.fetch(new Request(url, init), env, ctx);
    await Promise.all(pending.splice(0));
    return r;
  };
  const post = (url: string) => fetch(url, { method: "POST", headers: { origin: "https://site.example", "content-type": "application/json" }, body: JSON.stringify({ message: "hi" }) });
  return { fetch, post, raw, assets };
}

const SLUG = "f0e1d2c3-0000-4000-8000-000000000001";

describe("the ingest host", () => {
  it("takes a message at /<inbox id>, and at the long address too", async () => {
    const w = await world();
    expect((await w.post(`https://in.example.com/${SLUG}`)).status).toBe(201);
    expect((await w.post(`https://in.example.com/${SLUG}/`)).status).toBe(201);
    expect((await w.post(`https://in.example.com/v1/in/${SLUG}`)).status).toBe(201);
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 3 });
  });

  it("answers a browser's preflight, and says to POST when opened", async () => {
    const w = await world();
    const pre = await w.fetch(`https://in.example.com/${SLUG}`, { method: "OPTIONS", headers: { origin: "https://site.example", "access-control-request-method": "POST" } });
    expect(pre.status).toBe(204);
    const opened = await w.fetch(`https://in.example.com/${SLUG}`);
    expect(opened.status).toBe(405);
    expect(opened.headers.get("content-type")).toContain("application/json");
  });

  it("serves no dashboard, page, file or reading API", async () => {
    const w = await world();
    for (const path of ["/", "/inboxes", "/index.html", "/assets/app.js", "/login", "/api/admin/session", "/v1/inbox/x/messages", "/a/b"]) {
      const r = await w.fetch(`https://in.example.com${path}`);
      // A single word reads as an inbox id, which only says to POST; anything else isn't there.
      expect(r.status, path).toBe(/^\/[\w.-]+$/.test(path) ? 405 : 404);
      expect(r.headers.get("content-type"), path).toContain("application/json");
      expect(await r.text(), path).not.toContain("dashboard");
    }
    expect(w.assets).not.toHaveBeenCalled();
  });

  it("leaves the dashboard host as it was", async () => {
    const w = await world();
    expect((await w.fetch("https://app.example.com/inboxes")).status).toBe(200);
    expect((await w.post(`https://app.example.com/v1/in/${SLUG}`)).status).toBe(201);
  });

  it("maps paths as expected", () => {
    expect(ingestPath(`/${SLUG}`)).toBe(`/v1/in/${SLUG}`);
    expect(ingestPath(`/v1/send/${SLUG}/`)).toBe(`/v1/send/${SLUG}`);
    expect(ingestPath("/v1/health")).toBe("/v1/health");
    expect(ingestPath("/api/admin/session")).toBeNull();
    expect(ingestPath("/x/y")).toBeNull();
  });
});
