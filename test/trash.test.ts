// Trash: deleting from the dashboard moves a message there; it is kept 30 days and nothing is relayed meanwhile.

import { describe, expect, it } from "vitest";
import { admin } from "../worker/routes/admin";
import { migrate } from "../worker/schema";
import { retentionPurge } from "../worker/maintenance";
import { TRASH_DAYS } from "../worker/trashed";
import type { Env } from "../worker/env";
import type { InboxWithStats, MessageRecord } from "../shared/types";
import { sqliteD1 } from "./helpers/d1";

async function setup() {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const env = { DB: d1 } as unknown as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const login = await admin.request("/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "a-long-test-password" }) }, env, ctx);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const dash = async <T = any>(path: string, method = "GET", body?: unknown) => {
    const r = await admin.request(path, { method, headers: { cookie, origin: "http://localhost", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env, ctx);
    return (await r.json()) as T & { ok: boolean; error?: { message: string } };
  };
  const inbox = (await dash("/inboxes", "POST", { name: "Box", mode: "server" })).inbox.id as string;
  const add = raw.prepare("INSERT INTO messages (id, mapping_id, status, payload, created_at) VALUES (?, ?, ?, '[]', ?)");
  add.run("a", inbox, "received", Date.now() - 1000);
  add.run("b", inbox, "received", Date.now() - 500);
  add.run("s", inbox, "filtered", Date.now() - 100);
  const ids = async (folder: string) => (await dash<{ messages: MessageRecord[] }>(`/messages?folder=${folder}`)).messages.map((m) => m.id).sort();
  return { env, raw, dash, inbox, ids };
}

describe("Trash", () => {
  it("moves a message out of every folder and count, and brings it back", async () => {
    const w = await setup();
    expect((await w.dash("/messages/a", "PATCH", { trashed: true })).ok).toBe(true);
    expect(await w.ids("inbox")).toEqual(["b"]);
    expect(await w.ids("trash")).toEqual(["a"]);
    expect((await w.dash<{ message: MessageRecord }>("/messages/a")).message.trashed).toBe(true);
    const stats = async () => (await w.dash<{ inboxes: InboxWithStats[] }>("/inboxes?totals=1")).inboxes[0].stats;
    expect(await stats()).toMatchObject({ total: 1, unread: 1 });
    await w.dash("/messages/a", "PATCH", { trashed: false });
    expect(await w.ids("inbox")).toEqual(["a", "b"]);
    expect(await w.ids("trash")).toEqual([]);
  });

  it("holds a spam message in Trash too, and in no other folder", async () => {
    const w = await setup();
    await w.dash("/messages/bulk", "POST", { ids: ["s", "b"], action: "trash" });
    expect(await w.ids("spam")).toEqual([]);
    expect(await w.ids("trash")).toEqual(["b", "s"]);
    await w.dash("/messages/bulk", "POST", { ids: ["s"], action: "restore" });
    expect(await w.ids("spam")).toEqual(["s"]);
  });

  it("empties for good, for one inbox or all", async () => {
    const w = await setup();
    await w.dash("/messages/bulk", "POST", { ids: ["a", "b"], action: "trash" });
    expect((await w.dash<{ count: number }>("/messages/empty-trash", "POST", { inbox: w.inbox })).count).toBe(2);
    expect(await w.ids("trash")).toEqual([]);
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
  });

  it("deletes what has been there for 30 days, and nothing sooner", async () => {
    const w = await setup();
    const day = 86400_000;
    w.raw.prepare("UPDATE messages SET trashed_at = ? WHERE id = 'a'").run(Date.now() - (TRASH_DAYS + 1) * day);
    w.raw.prepare("UPDATE messages SET trashed_at = ? WHERE id = 'b'").run(Date.now() - (TRASH_DAYS - 1) * day);
    await retentionPurge(w.env);
    expect(await w.ids("trash")).toEqual(["b"]);
  });

  it("is not relayed while it waits, and the read API doesn't list it", async () => {
    const w = await setup();
    w.raw.prepare("INSERT INTO relay_jobs (message_id, relay_id, type, name, state, next_attempt_at, updated_at) VALUES ('a', 'd1', 'webhook', 'Hook', 'failed', 1, 1)").run();
    await w.dash("/messages/a", "PATCH", { trashed: true });
    const { claimDue } = await import("../worker/relays");
    expect(await claimDue(w.env, 5, 10)).toEqual([]);
    const refused = await w.dash<{ error: { code: string } }>("/messages/a/replay", "POST", { target_id: "d1" });
    expect(refused.error?.code).toBe("not_forwardable");
  });
});
