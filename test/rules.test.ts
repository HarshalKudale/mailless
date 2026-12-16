import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { admin } from "../worker/routes/admin";
import { ingest } from "../worker/routes/ingest";
import { addInboxRules, migrate } from "../worker/schema";
import { convertConditions } from "../worker/legacy-rules";
import { listRules } from "../worker/rules";
import { matchesRules } from "../worker/match";
import { envelopeFrom, storedEnvelope } from "../worker/envelope";
import { holds, matches, readField, type Condition, type Envelope, type Rule } from "../shared/rules";
import type { Env } from "../worker/env";
import type { MatchRule } from "../shared/types";
import { sqliteD1 } from "./helpers/d1";

afterEach(() => vi.unstubAllGlobals());

const envelope = (body: Record<string, unknown> = {}, more: Partial<Envelope> = {}): Envelope => ({
  header: { "user-agent": "curl/8", "x-github-event": "issues" },
  body,
  fields: Object.values(body).map(String),
  meta: { content_type: "application/json", size_bytes: 42, country: "IN", links: 0, ip: null, auth: null },
  raw: "please UNSUBSCRIBE me",
  ...more,
});
const is = (field: string, op: Condition["op"], value = "") => holds({ field, op, value }, envelope({ email: " A@B.com ", empty: "", n: 5, repository: { name: "postsink" }, "user.name": "ada", tags: ["x", "y"], items: [{ id: 7 }], none: null }));

describe("reading a message's fields", () => {
  it("compares text ignoring capitals and the space around it", () => {
    expect(is("body.email", "equals", "a@b.com")).toBe(true);
    expect(is("body.Email", "starts_with", "A@")).toBe(true);
    expect(is("body.email", "ends_with", ".COM")).toBe(true);
    expect(is("body.email", "contains", "@b")).toBe(true);
    expect(is("body.email", "not_contains", "@b")).toBe(false);
    expect(is("body.email", "not_equals", "x@y.z")).toBe(true);
    expect(is("header.User-Agent", "contains", "CURL")).toBe(true);
    expect(is("meta.country", "equals", "in")).toBe(true);
    expect(is("raw", "contains", "unsubscribe")).toBe(true);
  });

  it("follows nested paths, lists and keys with dots in them", () => {
    expect(is("body.repository.name", "equals", "postsink")).toBe(true);
    expect(is("body.user.name", "equals", "ada")).toBe(true);
    expect(is("body.tags", "contains", "y")).toBe(true);
    expect(is("body.items.0.id", "equals", "7")).toBe(true);
    expect(is("body.repository", "contains", "postsink")).toBe(true);
  });

  it("matches nothing but 'does not exist' on a field the message doesn't have", () => {
    for (const op of ["equals", "not_equals", "contains", "not_contains", "starts_with", "ends_with", "gt", "lt", "exists"] as const) {
      expect(is("body.missing", op, "1"), op).toBe(false);
      expect(is("header.missing", op, ""), op).toBe(false);
      expect(is("body.repository.missing", op, ""), op).toBe(false);
    }
    expect(is("body.missing", "not_exists")).toBe(true);
    expect(is("body.empty", "exists")).toBe(true);
    expect(is("body.none", "exists")).toBe(true);
    expect(is("body.empty", "not_exists")).toBe(false);
  });

  it("is not fooled by names every object has", () => {
    for (const field of ["body.constructor", "body.__proto__", "body.toString", "header.constructor", "meta.constructor", "body.repository.constructor", "body.tags.length"]) {
      expect(is(field, "exists"), field).toBe(false);
    }
  });

  it("compares numbers only when both are numbers", () => {
    expect(is("body.n", "gt", "4")).toBe(true);
    expect(is("body.n", "lt", "4")).toBe(false);
    expect(is("body.empty", "lt", "4")).toBe(false);
    expect(is("body.email", "gt", "4")).toBe(false);
    expect(is("meta.size_bytes", "gt", "40")).toBe(true);
  });

  it("joins conditions with all or any, and matches nothing with none", () => {
    const conditions: Condition[] = [{ field: "body.a", op: "exists", value: "" }, { field: "body.b", op: "exists", value: "" }];
    expect(matches({ match_type: "all", conditions }, envelope({ a: 1 }))).toBe(false);
    expect(matches({ match_type: "any", conditions }, envelope({ a: 1 }))).toBe(true);
    expect(matches({ match_type: "all", conditions: [] }, envelope())).toBe(false);
    // Only a rule that says "everything" catches a message with no conditions, and then even an empty one.
    expect(matches({ match_type: "everything", conditions: [] }, envelope())).toBe(true);
    expect(matches({ match_type: "everything", conditions: [] }, envelope({ a: 1 }))).toBe(true);
  });

  it("reads JSON, forms, text and GitHub's wrapped payload the same way", async () => {
    const read = (text: string, type: string, headers: Record<string, string> = {}) => storedEnvelope({ bytes: new TextEncoder().encode(text), headers: { "content-type": type, ...headers } }, "signature", null, "");
    expect(readField(await read('{"a":{"b":1}}', "application/json"), "body.a.b")).toBe("1");
    expect(readField(await read("tag=a&tag=b", "application/x-www-form-urlencoded"), "body.tag")).toBe("a, b");
    const text = await read("hello", "text/plain");
    expect(readField(text, "raw")).toBe("hello");
    const multipart = await read('--x\r\nContent-Disposition: form-data; name="email"\r\n\r\na@b.co\r\n--x--\r\n', "multipart/form-data; boundary=x");
    expect(readField(multipart, "body.email")).toBe("a@b.co");
    const wrapped = await read(`payload=${encodeURIComponent('{"action":"opened"}')}`, "application/x-www-form-urlencoded", { "x-github-event": "issues" });
    expect(readField(wrapped, "body.action")).toBe("opened");
    const garbage = await read("{nope", "application/json");
    expect([readField(garbage, "body.a"), readField(garbage, "raw")]).toEqual([undefined, "{nope"]);
    expect(readField(envelopeFrom({ entries: [], bytes: new Uint8Array(), headers: {}, country: null, ip: null, auth: null, trap: "" }), "meta.country")).toBeUndefined();
  });
});

// ---- through the Worker -------------------------------------------------------------------------

const HOOK = "https://hooks.example.com/";

/** An inbox that starts with no checks or spam rules of its own, so each test sees only the rules it makes. */
const NONE = { maxLinks: null, maxFieldLength: 2 * 1024 * 1024 };

async function setup(inboxBody: Record<string, unknown> = { name: "Hooks", mode: "server" }) {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const sent: string[] = [];
  const mail: string[][] = [];
  const env = { DB: d1, EMAIL: { send: async (m: { to: string | string[] }) => { mail.push([m.to].flat()); return { messageId: "e1" }; } } } as unknown as Env;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { sent.push(String(url)); return new Response("ok"); }));
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const login = await admin.request("/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "a-long-test-password" }) }, env, ctx);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const dash = async <T = any>(path: string, method = "GET", body?: unknown) => {
    const r = await admin.request(path, { method, headers: { cookie, origin: "http://localhost", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env, ctx);
    return { status: r.status, body: (await r.json()) as T };
  };
  const made = (await dash("/inboxes", "POST", { ...inboxBody, filters: { ...NONE, ...(inboxBody.filters as object) } })).body;
  const inbox = made.inbox as { id: string; slug: string };
  const app = new Hono<{ Bindings: Env }>().route("/v1", ingest);
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const r = await app.request(`/v1/in/${inbox.slug}`, { method: "POST", headers: { "content-type": "application/json", ...(made.api_key ? { authorization: `Bearer ${made.api_key}` } : {}), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }, env, ctx);
    await Promise.all(pending.splice(0));
    return { status: r.status, body: (await r.json()) as { ok: boolean; id: string; error?: { code: string } } };
  };
  const rule = async (stage: string, conditions: [string, string, string?][], action: unknown = {}, extra: Record<string, unknown> = {}) => {
    const r = await dash(`/inboxes/${inbox.id}/rules`, "POST", { stage, name: `${stage} rule`, conditions: conditions.map(([field, op, value = ""]) => ({ field, op, value })), action, confirm: true, ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.rule as Rule;
  };
  const hook = async (name: string, mode?: string) => (await dash(`/inboxes/${inbox.id}/destinations`, "POST", { type: "webhook", name, mode, config: { url: HOOK + name } })).body.destination.id as string;
  const messages = () => raw.prepare("SELECT * FROM messages ORDER BY rowid").all() as Record<string, any>[];
  const jobs = (id: string) => raw.prepare("SELECT relay_id, name, state FROM relay_jobs WHERE message_id = ? ORDER BY relay_id").all(id) as { relay_id: string; name: string; state: string }[];
  const hits = (id: string) => (raw.prepare("SELECT hit_count FROM inbox_rules WHERE id = ?").get(id) as { hit_count: number }).hit_count;
  const get = async () => (await dash(`/inboxes/${inbox.id}`)).body.inbox;
  return { env, raw, dash, inbox, post, rule, hook, messages, jobs, hits, get, sent, mail };
}

describe("stage 1: drop", () => {
  it("saves and relays nothing, counts it apart, and looks like success", async () => {
    const w = await setup();
    await w.hook("a");
    const rule = await w.rule("drop", [["body.type", "equals", "ping"]]);
    const r = await w.post({ type: "ping" });
    expect([r.status, r.body.ok, typeof r.body.id]).toEqual([201, true, "string"]);
    expect(w.messages()).toHaveLength(0);
    expect(w.sent).toHaveLength(0);
    expect((await w.get()).dropped_count).toBe(1);
    expect(w.hits(rule.id)).toBe(1);
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM relay_jobs").get()).toEqual({ n: 0 });
  });

  it("can answer 403, and runs before the inbox's other checks", async () => {
    const w = await setup({ name: "Hooks", mode: "server", drop_response: "forbid", filters: { requiredFields: ["email"] } });
    await w.rule("drop", [["header.x-webhook-token", "not_exists"]]);
    expect((await w.post({})).status).toBe(403);
    expect(w.messages()).toHaveLength(0);
    // The header is never stored, but a rule sees the request as it arrived.
    expect((await w.post({ email: "a@b.co" }, { "x-webhook-token": "t" })).status).toBe(201);
    expect(w.messages()).toHaveLength(1);
  });

  it("has to be confirmed", async () => {
    const w = await setup();
    const draft = { stage: "drop", name: "x", conditions: [{ field: "raw", op: "contains", value: "x" }] };
    expect((await w.dash(`/inboxes/${w.inbox.id}/rules`, "POST", draft)).body.error.field).toBe("confirm");
    const made = await w.rule("drop", [["raw", "contains", "x"]]);
    const path = `/inboxes/${w.inbox.id}/rules/${made.id}`;
    expect((await w.dash(path, "PATCH", { enabled: false })).status).toBe(200);
    expect((await w.dash(path, "PATCH", { conditions: draft.conditions })).status).toBe(400);
    expect((await w.post({ a: "x" })).status).toBe(201);
    expect(w.messages()).toHaveLength(1); // switched off
  });
});

describe("stage 3: spam and archive", () => {
  it("keeps both out of the relays, spam in Spam and archived out of the way", async () => {
    const w = await setup();
    await w.hook("a");
    const spam = await w.rule("categorize", [["body.type", "equals", "ad"]], { type: "spam" });
    await w.rule("categorize", [["body.type", "equals", "log"]], { type: "archive" });
    const a = await w.post({ type: "ad" });
    await w.post({ type: "log" });
    expect([a.status, a.body.ok]).toEqual([201, true]);
    const [ad, log] = w.messages();
    expect(ad).toMatchObject({ status: "filtered", error_code: "rule", archived_at: null });
    expect(log).toMatchObject({ status: "received", error_code: null });
    expect(log.archived_at).not.toBeNull();
    expect(log.read_at).not.toBeNull();
    expect(w.sent).toHaveLength(0);
    expect(w.jobs(ad.id)).toEqual([]);
    expect(w.jobs(log.id)).toEqual([]);
    expect(w.hits(spam.id)).toBe(1);
    expect((await w.dash(`/messages?folder=archived`)).body.messages.map((m: { id: string }) => m.id)).toEqual([log.id]);
    // Spam can be moved back.
    expect((await w.dash(`/messages/${ad.id}`, "PATCH", { spam: false })).status).toBe(200);
  });

  it("lets the first matching rule decide, in the order they are put in", async () => {
    const w = await setup();
    const spam = await w.rule("categorize", [["body.a", "exists"]], { type: "spam" });
    const archive = await w.rule("categorize", [["body.a", "exists"]], { type: "archive" });
    await w.post({ a: 1 });
    expect(w.messages()[0].status).toBe("filtered");
    expect((await w.dash(`/inboxes/${w.inbox.id}/rules/order`, "PUT", { stage: "categorize", ids: [archive.id] })).status).toBe(400);
    expect((await w.dash(`/inboxes/${w.inbox.id}/rules/order`, "PUT", { stage: "categorize", ids: [archive.id, spam.id] })).status).toBe(200);
    await w.post({ a: 1 });
    expect(w.messages()[1]).toMatchObject({ status: "received" });
    expect([w.hits(spam.id), w.hits(archive.id)]).toEqual([1, 1]);
  });

  it("runs the spam trap as a rule that follows the inbox's setting", async () => {
    const w = await setup({ name: "Hooks", mode: "server", honeypot_field: "website" });
    expect(await listRules(w.env, w.inbox.id)).toMatchObject([{ name: "Spam trap", stage: "categorize", action: { type: "spam" } }]);
    await w.post({ message: "hi", website: "" });
    await w.post({ message: "buy", website: "http://spam" });
    expect(w.messages().map((m) => m.status)).toEqual(["received", "honeypot"]);
    await w.dash(`/inboxes/${w.inbox.id}`, "PATCH", { honeypot_field: "url" });
    expect((await listRules(w.env, w.inbox.id))[0].conditions[0].field).toBe("body.url");
    // Changing the setting leaves the rule switched off; changing the rule changes the setting.
    const path = `/inboxes/${w.inbox.id}/rules/trap:${w.inbox.id}`;
    await w.dash(path, "PATCH", { enabled: false });
    await w.dash(`/inboxes/${w.inbox.id}`, "PATCH", { honeypot_field: "homepage" });
    expect((await listRules(w.env, w.inbox.id))[0]).toMatchObject({ enabled: false, conditions: [{ field: "body.homepage" }, { field: "body.homepage" }] });
    await w.dash(path, "PATCH", { conditions: [{ field: "body.company", op: "exists", value: "" }] });
    expect((await w.get()).honeypot_field).toBe("company");
    await w.dash(path, "PATCH", { conditions: [{ field: "meta.country", op: "equals", value: "XX" }] });
    expect((await w.get()).honeypot_field).toBe("");
    await w.dash(`/inboxes/${w.inbox.id}`, "PATCH", { honeypot_field: "website" });
    await w.dash(path, "DELETE");
    expect((await w.get()).honeypot_field).toBe("");
  });
});

describe("stage 4: relay", () => {
  it("sends to those that take everything, adds those a rule sends to, and holding back wins", async () => {
    const w = await setup();
    const all = await w.hook("all");
    const chosen = await w.hook("chosen", "rule_only");
    await w.rule("relay", [["header.x-github-event", "equals", "issues"]], { type: "route_to", target_ids: [chosen] });
    await w.rule("relay", [["body.quiet", "exists"]], { type: "suppress", target_ids: [all] });
    await w.rule("relay", [["body.type", "equals", "test"]], { type: "suppress", all: true });

    const plain = await w.post({ n: 1 });
    expect(w.sent).toEqual([HOOK + "all"]);
    expect(w.jobs(plain.body.id).map((j) => j.relay_id)).toEqual([all]);

    w.sent.length = 0;
    await w.post({ n: 2 }, { "x-github-event": "issues" });
    expect(w.sent.sort()).toEqual([HOOK + "all", HOOK + "chosen"]);

    w.sent.length = 0;
    const quiet = await w.post({ quiet: true }, { "x-github-event": "issues" });
    expect(w.sent).toEqual([HOOK + "chosen"]);
    expect(w.jobs(quiet.body.id).find((j) => j.relay_id === all)?.state).toBe("held");

    w.sent.length = 0;
    await w.post({ type: "test" }, { "x-github-event": "issues" });
    expect(w.sent).toEqual([]);
  });

  it("routes and switches each email address on its own", async () => {
    const w = await setup();
    await w.dash(`/inboxes/${w.inbox.id}`, "PATCH", { sender_email: "inbox@example.com" });
    w.raw.exec(`UPDATE mappings SET forward_enabled = 1, forward_to = '["all@x.co","some@x.co","off@x.co"]'`);
    const path = `/inboxes/${w.inbox.id}/addresses`;
    expect((await w.dash(path, "PATCH", { address: "some@x.co", mode: "rule_only" })).status).toBe(200);
    expect((await w.dash(path, "PATCH", { address: "off@x.co", enabled: false })).status).toBe(200);
    await w.rule("relay", [["body.urgent", "exists"]], { type: "route_to", target_ids: ["email:some@x.co", "email:off@x.co"] });

    const a = await w.post({ n: 1 });
    expect(w.jobs(a.body.id)).toMatchObject([{ relay_id: "email", name: "all@x.co", state: "sent" }]);
    const b = await w.post({ urgent: 1 });
    expect(w.jobs(b.body.id)).toMatchObject([{ relay_id: "email", name: "all@x.co, some@x.co" }]);

    // Removing an address takes it out of the rules; a rule left naming nothing is switched off.
    await w.dash(path, "DELETE", { address: "some@x.co" });
    await w.dash(path, "DELETE", { address: "off@x.co" });
    expect(await listRules(w.env, w.inbox.id)).toMatchObject([{ enabled: false, action: { target_ids: [] } }]);
    await w.dash(path, "DELETE", { address: "all@x.co" });
    expect((await w.get())).toMatchObject({ forward_enabled: false, forward_to: [] });
  });

  it("can send every message to a relay, however empty, and still be held back by a rule", async () => {
    const w = await setup();
    const chat = await w.hook("chat", "rule_only");
    const other = await w.hook("other", "rule_only");
    const every = await w.dash(`/inboxes/${w.inbox.id}/rules`, "POST", { stage: "relay", name: "All of it", match_type: "everything", action: { type: "route_to", target_ids: [chat] } });
    expect(every.status, JSON.stringify(every.body)).toBe(201);
    expect(every.body.rule).toMatchObject({ match_type: "everything", conditions: [] });
    await w.rule("relay", [["body.quiet", "exists"]], { type: "suppress", target_ids: [chat] });

    const first = await w.post({ n: 1 });
    const second = await w.post({ other: "x" }, { "x-github-event": "ping" });
    expect(w.sent).toEqual([HOOK + "chat", HOOK + "chat"]);
    expect(w.jobs(first.body.id).map((j) => j.relay_id)).toEqual([chat]);
    expect(w.jobs(second.body.id).map((j) => j.relay_id)).toEqual([chat]);
    expect(w.jobs(first.body.id).some((j) => j.relay_id === other)).toBe(false);

    w.sent.length = 0;
    const quiet = await w.post({ quiet: true });
    expect(w.sent).toEqual([]);
    expect(w.jobs(quiet.body.id).find((j) => j.relay_id === chat)?.state).toBe("held");

    // Renaming it keeps it matching everything; giving it conditions again needs conditions.
    const id = every.body.rule.id as string;
    const stored = async () => (await listRules(w.env, w.inbox.id)).find((r) => r.id === id);
    expect((await w.dash(`/inboxes/${w.inbox.id}/rules/${id}`, "PATCH", { name: "Everything" })).status).toBe(200);
    expect(await stored()).toMatchObject({ name: "Everything", match_type: "everything", conditions: [] });
    const bare = await w.dash(`/inboxes/${w.inbox.id}/rules/${id}`, "PATCH", { match_type: "all" });
    expect(bare.status).toBe(400);
    const back = await w.dash(`/inboxes/${w.inbox.id}/rules/${id}`, "PATCH", { match_type: "all", conditions: [{ field: "body.n", op: "exists", value: "" }] });
    expect(back.status).toBe(200);
    expect(await stored()).toMatchObject({ match_type: "all", conditions: [{ field: "body.n" }] });
  });

  it("allows matching every message in the relay stage only", async () => {
    const w = await setup();
    for (const stage of ["drop", "check", "categorize"]) {
      const r = await w.dash(`/inboxes/${w.inbox.id}/rules`, "POST", { stage, name: "all", match_type: "everything", action: { type: "spam" }, confirm: true });
      expect(r.status, stage).toBe(400);
    }
    // Even one written into the database by hand does nothing outside the relay stage.
    w.raw.prepare("INSERT INTO inbox_rules (id, inbox_id, stage, name, enabled, priority, match_type, conditions_json, action_json, created_at) VALUES ('x', ?, 'drop', 'x', 1, 1, 'everything', '[]', '{\"type\":\"drop\"}', 1)").run(w.inbox.id);
    expect(await listRules(w.env, w.inbox.id)).toMatchObject([{ id: "x", match_type: "all" }]);
    expect((await w.post({ n: 1 })).body.ok).toBe(true);
    expect(w.messages()).toHaveLength(1);
  });

  it("takes a deleted relay out of its rules, and refuses one that isn't this inbox's", async () => {
    const w = await setup();
    const a = await w.hook("a", "rule_only");
    const b = await w.hook("b", "rule_only");
    const r = await w.dash(`/inboxes/${w.inbox.id}/rules`, "POST", { stage: "relay", name: "x", conditions: [{ field: "raw", op: "contains", value: "x" }], action: { type: "route_to", target_ids: ["nope"] } });
    expect(r.status).toBe(400);
    await w.rule("relay", [["raw", "contains", "x"]], { type: "route_to", target_ids: [a, b] });
    await w.dash(`/inboxes/${w.inbox.id}/destinations/${a}`, "DELETE");
    expect(await listRules(w.env, w.inbox.id)).toMatchObject([{ enabled: true, action: { target_ids: [b] } }]);
  });

  it("deletes an inbox's rules with it", async () => {
    const w = await setup();
    await w.rule("drop", [["raw", "contains", "x"]]);
    await w.dash(`/inboxes/${w.inbox.id}`, "DELETE");
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM inbox_rules").get()).toEqual({ n: 0 });
  });
});

describe("testing a draft", () => {
  it("says which recent messages would match, why not, and what fields they have", async () => {
    const w = await setup();
    await w.post({ email: "a@x.co", repository: { name: "one" } });
    await w.post({ email: "b@y.co" });
    const test = (conditions: unknown[], match_type = "all") => w.dash(`/inboxes/${w.inbox.id}/rules/test`, "POST", { conditions, match_type });
    const r = await test([{ field: "body.repository.name", op: "equals", value: "one" }]);
    expect(r.body.results.map((x: { match: boolean; why: string }) => [x.match, x.why]).sort()).toEqual([[false, "body.repository.name is missing"], [true, ""]]);
    expect(r.body.fields.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining(["body.email", "body.repository.name", "header.content-type", "meta.content_type", "raw"]));
    expect(r.body.fields.map((f: { path: string }) => f.path)).not.toContain("header.authorization");
    expect((await test([{ field: "body.email", op: "contains", value: "" }])).body.results[0].match).toBeNull();

    // A header that is never stored can't be answered, unless the other conditions settle it.
    const token = { field: "header.x-webhook-token", op: "not_exists", value: "" };
    const unsaved = await test([token]);
    expect(unsaved.body.unsaved).toEqual(["header.x-webhook-token"]);
    expect(unsaved.body.results.map((x: { match: unknown }) => x.match)).toEqual([null, null]);
    expect((await test([token, { field: "body.email", op: "equals", value: "nobody" }])).body.results.map((x: { match: unknown }) => x.match)).toEqual([false, false]);
    expect((await test([token, { field: "body.email", op: "exists", value: "" }], "any")).body.results.map((x: { match: unknown }) => x.match)).toEqual([true, true]);
    expect(w.messages()).toHaveLength(2);
  });
});

// ---- inboxes from before there were rules --------------------------------------------------------

describe("upgrading what an inbox already did", () => {
  it("gives the same answer as the old conditions for every message", () => {
    const olds: MatchRule[] = [
      { field: "type", op: "is", value: "Order" }, { field: "type", op: "is_not", value: "order" }, { field: "note", op: "contains", value: "urgent" },
      { field: "note", op: "not_contains", value: "urgent" }, { field: "email", op: "exists", value: "" },
    ];
    const messages: Record<string, string>[] = [{}, { type: "order" }, { type: "refund", note: "URGENT please" }, { note: "later", email: "" }, { email: "a@b.co", type: " order " }];
    const lists = olds.flatMap((a, i) => [[a], ...olds.slice(i + 1).map((b) => [a, b])]).concat([olds]);
    for (const list of lists) {
      for (const match of ["all", "any"] as const) {
        const made = convertConditions(list, match);
        for (const fields of messages) {
          const hit = made.rules.some((g) => matches(g, envelope(fields)));
          const delivered = made.action === "route_to" ? hit : !hit;
          expect(delivered, JSON.stringify({ list, match, fields })).toBe(matchesRules(list, Object.entries(fields), match));
        }
      }
    }
  });

  it("gives hundreds of forms their spam trap in one statement", async () => {
    const { d1, raw } = sqliteD1();
    await migrate(d1);
    const add = raw.prepare("INSERT INTO mappings (id, slug, name, mode, sender_email, sender_domain, receiver_email, verified_at, created_at, updated_at, honeypot_field) VALUES (?, ?, 'X', 'browser', '', '', '', 0, 1, 1, 'website')");
    for (let i = 0; i < 300; i++) add.run(`m${i}`, `s${i}`);
    let queries = 0;
    await addInboxRules({ ...d1, prepare: (sql: string) => (queries++, d1.prepare(sql)) } as D1Database);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM inbox_rules").get()).toEqual({ n: 300 });
    expect(queries).toBeLessThan(15);
    expect((await listRules({ DB: d1 } as Env, "m7"))[0].conditions).toEqual([{ field: "body.website", op: "exists", value: "" }, { field: "body.website", op: "not_equals", value: "" }]);
  });

  it("turns the spam trap and relay conditions into rules, once", async () => {
    const { d1, raw } = sqliteD1();
    await migrate(d1);
    raw.exec(`INSERT INTO mappings (id, slug, name, mode, sender_email, sender_domain, receiver_email, verified_at, created_at, updated_at, honeypot_field, forward_to, forward_rules)
      VALUES ('m1', 's', 'X', 'server', '', '', '', 0, 1, 1, 'website', '["me@x.co"]', '[{"field":"type","op":"is","value":"order"}]')`);
    raw.exec(`INSERT INTO destinations (id, mapping_id, type, name, summary, config, enabled, rules, created_at)
      VALUES ('d1', 'm1', 'discord', 'Chat', '', '', 1, '[{"field":"level","op":"is_not","value":"info"},{"field":"x","op":"exists","value":""}]', 1)`);
    await addInboxRules(d1);
    await addInboxRules(d1);
    const rules = await listRules({ DB: d1 } as Env, "m1");
    expect(rules.map((r) => [r.stage, r.name, r.action.type])).toEqual([["categorize", "Spam trap", "spam"], ["relay", "Email conditions", "route_to"], ["relay", "Chat conditions", "suppress"]]);
    expect(raw.prepare("SELECT forward_rules, forward_modes FROM mappings").get()).toEqual({ forward_rules: "[]", forward_modes: '{"me@x.co":{"mode":"rule_only"}}' });
    expect(raw.prepare("SELECT rules, routing_mode FROM destinations").get()).toEqual({ rules: "[]", routing_mode: "all" });
  });
});
