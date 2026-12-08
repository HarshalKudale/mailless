import { afterEach, describe, expect, it, vi } from "vitest";
import { migrate, addForwardRecord } from "../worker/schema";
import { ingest } from "../worker/routes/ingest";
import { matchesRules } from "../worker/match";
import { markSpam, releaseSpam } from "../worker/spam";
import { sealConfig } from "../worker/destinations";
import { parseInboxInput } from "../worker/inboxes";
import { sha256Hex } from "../worker/crypto";
import type { Env } from "../worker/env";
import type { MatchRule } from "../shared/types";
import { sqliteD1 } from "./helpers/d1";

afterEach(() => vi.unstubAllGlobals());

const URGENT: MatchRule[] = [{ field: "subject", op: "contains", value: "quote" }, { field: "message", op: "contains", value: "hire" }];
const DISCORD = "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_-ABCDEFG";

async function setup(opts: { match?: "all" | "any"; forwarding?: boolean } = {}) {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const EMAIL = { send: vi.fn(async () => ({ messageId: "cf-1" })) };
  const env = { DB: d1, EMAIL } as unknown as Env;
  raw.prepare(
    `INSERT INTO mappings (id, slug, name, mode, filters, sender_email, sender_domain, receiver_email, forward_enabled, forward_to, forward_rules, forward_match, verified_at, created_at, updated_at)
     VALUES ('I', 'slug', 'Portfolio', 'server', '{}', 'c@example.com', 'example.com', '', ?, '["me@example.com"]', ?, ?, 0, 1, 1)`,
  ).run(opts.forwarding === false ? 0 : 1, JSON.stringify(URGENT), opts.match ?? "any");
  raw.prepare("INSERT INTO api_keys (id, mapping_id, name, scope, prefix, key_hash, created_at) VALUES ('k', 'I', 'k', 'send', 'cmfr_', ?, 1)").run(await sha256Hex("send-key"));
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const post = async (body: unknown) => {
    const r = await ingest.request("/send/slug", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer send-key" }, body: JSON.stringify(body) }, env, ctx);
    await Promise.all(pending.splice(0));
    return ((await r.json()) as { id: string }).id;
  };
  const msg = (id: string) => raw.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, unknown>;
  const jobs = (id: string) => raw.prepare("SELECT type, name, state FROM relay_jobs WHERE message_id = ? ORDER BY rowid").all(id).map((j) => ({ ...j })) as { type: string; name: string; state: string }[];
  return { env, raw, post, msg, jobs, EMAIL };
}

describe("any / all", () => {
  const fields: [string, string][] = [["subject", "A quote please"], ["message", "hello"]];
  it("all needs every condition, any needs one, and no conditions matches either way", () => {
    expect(matchesRules(URGENT, fields, "all")).toBe(false);
    expect(matchesRules(URGENT, fields, "any")).toBe(true);
    expect(matchesRules([], fields, "any")).toBe(true);
  });
  it("does not contain", () => {
    expect(matchesRules([{ field: "message", op: "not_contains", value: "HELLO" }], fields)).toBe(false);
    expect(matchesRules([{ field: "message", op: "not_contains", value: "seo" }], fields)).toBe(true);
    expect(matchesRules([{ field: "missing", op: "not_contains", value: "seo" }], fields)).toBe(true);
  });
  it("is validated, defaults to all, and survives an unrelated edit", () => {
    const base = { name: "X", mode: "server" };
    expect(parseInboxInput(base).forward_match).toBe("all");
    expect(parseInboxInput({ ...base, forward_match: "any" }).forward_match).toBe("any");
    expect(() => parseInboxInput({ ...base, forward_match: "some" })).toThrow();
  });
});

describe("what a message records about forwarding", () => {
  it("emails only what matches, and marks the rest as held back", async () => {
    const { post, msg, jobs, EMAIL } = await setup();
    const sent = await post({ message: "I want to hire you" });
    const held = await post({ message: "nice site" });
    expect(EMAIL.send).toHaveBeenCalledTimes(1);
    expect(msg(sent).status).toBe("received");
    expect(jobs(sent)).toEqual([{ type: "email", name: "me@example.com", state: "sent" }]);
    expect(jobs(held)).toEqual([{ type: "email", name: "me@example.com", state: "held" }]);
  });

  it("with all, one matching condition isn't enough", async () => {
    const { post, jobs, EMAIL } = await setup({ match: "all" });
    const id = await post({ message: "I want to hire you" });
    expect(EMAIL.send).not.toHaveBeenCalled();
    expect(jobs(id)[0].state).toBe("held");
  });

  it("nothing is 'held back' when email forwarding is off", async () => {
    const { post, jobs } = await setup({ forwarding: false });
    expect(jobs(await post({ message: "nice site" }))).toEqual([]);
  });

  it("lists every enabled chat destination as sent, failed or held", async () => {
    const { env, raw, post, jobs } = await setup();
    const add = async (id: string, name: string, rules: MatchRule[], url = DISCORD) =>
      raw.prepare("INSERT INTO destinations (id, mapping_id, type, name, summary, config, enabled, rules, created_at) VALUES (?, 'I', 'discord', ?, 's', ?, 1, ?, ?)")
        .run(id, name, await sealConfig(env, id, { url }), JSON.stringify(rules), Number(id.slice(1)));
    await add("d1", "Team", []);
    await add("d2", "Errors only", [{ field: "status", op: "is", value: "error" }]);
    await add("d3", "Broken", [], DISCORD.replace("123456789012345678", "999999999999999999"));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("999999") ? new Response('{"message":"Unknown Webhook"}', { status: 404 }) : new Response(null, { status: 204 }))));
    const id = await post({ message: "nice site" });
    expect(jobs(id).filter((j) => j.type === "discord")).toEqual([
      { type: "discord", name: "Team", state: "sent" },
      { type: "discord", name: "Errors only", state: "held" },
      { type: "discord", name: "Broken", state: "failed" },
    ]);
  });
});

describe("moving messages in and out of Spam", () => {
  const insert = (raw: Awaited<ReturnType<typeof setup>>["raw"], id: string, status: string, code: string | null) =>
    raw.prepare("INSERT INTO messages (id, mapping_id, status, error_code, payload, created_at) VALUES (?, 'I', ?, ?, ?, 1)")
      .run(id, status, code, JSON.stringify([["email", "ada@example.com"]]));

  it("releases a wrongly caught message with its reply address, without sending anything", async () => {
    const { env, raw, msg, EMAIL } = await setup();
    insert(raw, "a", "filtered", "blocked_keyword");
    insert(raw, "b", "honeypot", "honeypot");
    expect(await releaseSpam(env, ["a", "b"])).toBe(2);
    expect(msg("a")).toMatchObject({ status: "received", error_code: null, error_message: null, reply_to: "ada@example.com" });
    expect(msg("b").status).toBe("received");
    expect(EMAIL.send).not.toHaveBeenCalled();
  });

  it("never releases a failed signature check", async () => {
    const { env, raw, msg } = await setup();
    insert(raw, "s", "filtered", "invalid_signature");
    expect(await releaseSpam(env, ["s"])).toBe(0);
    expect(msg("s")).toMatchObject({ status: "filtered", error_code: "invalid_signature" });
  });

  it("marks inbox messages as spam, more than one query's worth at once", async () => {
    const { env, raw, msg } = await setup();
    const ids = Array.from({ length: 200 }, (_, i) => `m${i}`);
    for (const id of ids) insert(raw, id, "received", null);
    expect(await markSpam(env, ids)).toBe(200);
    expect(msg("m199")).toMatchObject({ status: "filtered", error_code: "marked_spam" });
    expect(await markSpam(env, ids)).toBe(0);
  });
});

describe("migration v7", () => {
  it("is safe to run again", async () => {
    const { d1 } = sqliteD1();
    await migrate(d1);
    await addForwardRecord(d1);
    await addForwardRecord(d1);
  });
});
