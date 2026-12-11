import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { admin } from "../worker/routes/admin";
import { ingest } from "../worker/routes/ingest";
import { addCheckStage, migrate, MIGRATIONS } from "../worker/schema";
import { normalizeFilters, rulesFromFilters } from "../worker/filters";
import { listRules, parseRuleInput } from "../worker/rules";
import { envelopeFrom } from "../worker/envelope";
import { holds, matches, type Condition, type Envelope } from "../shared/rules";
import type { Env } from "../worker/env";
import type { Filters, InboxMode } from "../shared/types";
import { sqliteD1 } from "./helpers/d1";

afterEach(() => vi.unstubAllGlobals());

const envelope = (body: Record<string, unknown>, more: { ip?: string; auth?: string } = {}): Envelope =>
  envelopeFrom({ entries: Object.entries(body), bytes: new TextEncoder().encode(JSON.stringify(body)), headers: {}, country: null, ip: more.ip ?? null, auth: more.auth ?? "origin", trap: "website" });
const is = (body: Record<string, unknown>, field: string, op: Condition["op"], value = "") => holds({ field, op, value }, envelope(body));

describe("what a check can ask", () => {
  it("tells a field that is missing or empty from one that is filled in", () => {
    for (const body of [{}, { a: "" }, { a: "  " }, { a: null }]) expect(is(body, "body.a", "blank"), JSON.stringify(body)).toBe(true);
    for (const body of [{ a: "x" }, { a: 0 }, { a: false }]) expect(is(body, "body.a", "blank"), JSON.stringify(body)).toBe(false);
  });

  it("checks an address only where there is one, and a length", () => {
    expect(is({ email: "nope" }, "body.email", "not_email")).toBe(true);
    expect(is({ email: "a@b.co" }, "body.email", "not_email")).toBe(false);
    expect(is({ email: "" }, "body.email", "not_email")).toBe(false);
    expect(is({}, "body.email", "not_email")).toBe(false);
    expect(is({ a: "12345" }, "body.a", "longer_than", "4")).toBe(true);
    expect(is({ a: "1234 " }, "body.a", "longer_than", "4")).toBe(false);
  });

  it("takes one value a line to mean any of them, and a negation to mean none", () => {
    expect(is({ a: "I love Casinos" }, "body.a", "contains", "viagra\ncasino")).toBe(true);
    expect(is({ a: "hello" }, "body.a", "contains", "viagra\n\ncasino")).toBe(false);
    expect(is({ a: "x@good.co" }, "body.a", "not_ends_with", "@good.co\n.good.co")).toBe(false);
    expect(is({ a: "x@bad.co" }, "body.a", "not_ends_with", "@good.co\n.good.co")).toBe(true);
  });

  it("reads body.* as any field, leaving out the ones meant for MailLess", () => {
    const body = { name: "Ada", message: "see www.a.co and https://b.co", website: "http://trap.example", _redirect: "https://site.example/thanks", "cf-turnstile-response": "t".repeat(50) };
    expect(is(body, "body.*", "contains", "ada")).toBe(true);
    expect(is(body, "body.*", "contains", "trap.example")).toBe(false);
    expect(is(body, "body.*", "longer_than", "40")).toBe(false);
    expect(is(body, "body.*", "not_contains", "ada")).toBe(false);
    expect(is(body, "meta.links", "equals", "2")).toBe(true);
    expect(is({}, "body.*", "blank")).toBe(true);
  });
});

// ---- the settings inboxes had, as rules ----------------------------------------------------------

const FULL: Partial<Filters> = {
  requiredFields: ["name", "message"], requireValidReplyTo: true, maxFieldLength: 100, maxLinks: 1,
  blockedKeywords: ["casino", "free money"], blockedEmailDomains: ["spam.co"], allowedEmailDomains: [], blockedIps: ["203.0.113.9"],
};

function outcome(filters: Partial<Filters>, body: Record<string, unknown>, more: { ip?: string; auth?: string; mode?: InboxMode } = {}): string {
  const rules = rulesFromFilters({ filters: normalizeFilters(filters), replyToField: "email", mode: more.mode ?? "browser" });
  const seen = envelope(body, more);
  const check = rules.find((r) => r.stage === "check" && matches(r, seen));
  if (check) return check.action.type === "reject" ? check.action.message : "?";
  return rules.find((r) => r.stage === "categorize" && matches(r, seen))?.name ?? "in";
}

describe("filter settings become the rules that did the same", () => {
  const ok = { name: "Ada", email: "ada@x.com", message: "hello" };
  it("turns away what was turned away, and marks as spam what was refused as spam", () => {
    expect(outcome(FULL, ok)).toBe("in");
    expect(outcome(FULL, { ...ok, name: "" })).toBe('"name" is required');
    expect(outcome(FULL, { name: "Ada", message: "hi" })).toBe('"email" is required');
    expect(outcome(FULL, { ...ok, email: "nope" })).toBe('"email" must be a valid email address');
    expect(outcome(FULL, { ...ok, message: "x".repeat(101) })).toBe("A field is longer than 100 characters.");
    expect(outcome(FULL, { ...ok, message: "http://a.co http://b.co" })).toBe("Too many links");
    expect(outcome(FULL, { ...ok, message: "FREE Money" })).toBe("Blocked words");
    expect(outcome(FULL, { ...ok, email: "a@spam.co" })).toBe("Blocked email domains");
    expect(outcome(FULL, { ...ok, email: "a@mail.spam.co" })).toBe("Blocked email domains");
    expect(outcome(FULL, { ...ok, email: "a@notspam.co" })).toBe("in");
    expect(outcome(FULL, ok, { ip: "203.0.113.9" })).toBe("Blocked IP addresses");
  });

  it("keeps to the allowed email domains only when there is an address", () => {
    const only = { allowedEmailDomains: ["corp.com"], requiredFields: [] };
    expect(outcome(only, { email: "a@corp.com" })).toBe("in");
    expect(outcome(only, { email: "a@eu.corp.com" })).toBe("in");
    expect(outcome(only, { email: "a@evilcorp.com" })).toBe("Only these email domains");
    expect(outcome(only, { message: "no address" })).toBe("in");
    expect(outcome(only, { email: "", message: "x" })).toBe("in");
  });

  it("still spares signed requests the length and link limits, and nothing else", () => {
    const body = { message: "http://a.co http://b.co " + "x".repeat(200) };
    const filters = { maxFieldLength: 100, maxLinks: 1, blockedKeywords: ["xxx"] };
    expect(outcome(filters, body, { mode: "server", auth: "api_key" })).toBe("A field is longer than 100 characters.");
    expect(outcome(filters, body, { mode: "server", auth: "signature" })).toBe("Blocked words");
  });

  it("makes rules the dashboard would accept, however long the lists", () => {
    const long = (n: number, size: number, end = "") => Array.from({ length: n }, (_, i) => `${i}${"d".repeat(size)}`.slice(0, size - end.length) + end);
    const most = normalizeFilters({
      requiredFields: long(50, 64), requireValidReplyTo: true, maxFieldLength: 1, maxLinks: 0,
      blockedKeywords: long(200, 120), blockedEmailDomains: long(200, 120), allowedEmailDomains: long(200, 120), blockedIps: long(200, 64),
    });
    const rules = rulesFromFilters({ filters: most, replyToField: "email", mode: "server" });
    expect(rules.filter((r) => r.stage === "check").length).toBeLessThanOrEqual(20);
    for (const r of rules) expect(() => parseRuleInput(r, new Set()), r.name).not.toThrow();
  });
});

// ---- through the Worker --------------------------------------------------------------------------

async function setup(inboxBody: Record<string, unknown>) {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const env = { DB: d1 } as unknown as Env;
  const sent: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { sent.push(String(url)); return new Response("ok"); }));
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const login = await admin.request("/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "a-long-test-password" }) }, env, ctx);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const dash = async <T = any>(path: string, method = "GET", body?: unknown) => {
    const r = await admin.request(path, { method, headers: { cookie, origin: "http://localhost", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env, ctx);
    return { status: r.status, body: (await r.json()) as T };
  };
  const made = (await dash("/inboxes", "POST", inboxBody)).body;
  const inbox = made.inbox as { id: string; slug: string };
  const app = new Hono<{ Bindings: Env }>().route("/v1", ingest);
  const post = async (body: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json", ...(made.api_key ? { authorization: `Bearer ${made.api_key}` } : { origin: "https://site.example" }), accept: "application/json" };
    const r = await app.request(`/v1/in/${inbox.slug}`, { method: "POST", headers, body: JSON.stringify(body) }, env, ctx);
    await Promise.all(pending.splice(0));
    return { status: r.status, body: (await r.json()) as { ok: boolean; id: string; error?: { code: string; message: string } } };
  };
  const messages = () => raw.prepare("SELECT status, error_code, error_message FROM messages ORDER BY rowid").all() as Record<string, string | null>[];
  const rules = () => listRules(env, inbox.id);
  return { env, raw, dash, inbox, post, messages, rules, sent };
}

const FORM = { name: "Contact", mode: "browser", allowed_origins: ["https://site.example"], honeypot_field: "website", reply_to_field: "email", filters: { requiredFields: ["email", "message"], blockedKeywords: ["casino"] } };

describe("stage 2: checks", () => {
  it("gives a new inbox its filters as rules, and nothing else to set", async () => {
    const w = await setup(FORM);
    expect((await w.rules()).map((r) => [r.stage, r.name])).toEqual([
      ["categorize", "Spam trap"], ["categorize", "Too many links"], ["categorize", "Blocked words"],
      ["check", "Email required"], ["check", "Message required"], ["check", "Too long"], ["check", "Not an email address"],
    ]);
    const got = (await w.dash(`/inboxes/${w.inbox.id}`)).body.inbox;
    expect(got.filters).toMatchObject({ requiredFields: [], blockedKeywords: [], maxLinks: null, stripHtml: false, allowedFields: [] });
    // An older app sends the settings back; they change nothing.
    expect((await w.dash(`/inboxes/${w.inbox.id}`, "PATCH", { filters: { requiredFields: ["phone"] } })).status).toBe(200);
    expect(await w.rules()).toHaveLength(7);
    expect((await w.post({ email: "a@b.co", message: "hi" })).status).toBe(201);
  });

  it("turns a message away with its own words, keeps a copy in Spam and relays nothing", async () => {
    const w = await setup(FORM);
    await w.dash(`/inboxes/${w.inbox.id}/destinations`, "POST", { type: "webhook", name: "a", config: { url: "https://hooks.example.com/a" } });
    const r = await w.post({ email: "a@b.co" });
    expect([r.status, r.body.error]).toEqual([422, { code: "missing_field", message: '"message" is required' }]);
    expect(w.messages()).toEqual([{ status: "filtered", error_code: "missing_field", error_message: '"message" is required' }]);
    expect(w.sent).toEqual([]);
    expect((await w.rules()).find((x) => x.name === "Message required")!.hit_count).toBe(1);
    expect((await w.post({ email: "nope", message: "hi" })).body.error!.code).toBe("invalid_email");
    expect((await w.post({ email: "a@b.co", message: "x".repeat(5001) })).body.error!.code).toBe("field_too_long");
  });

  it("runs after drop and before spam", async () => {
    const w = await setup(FORM);
    await w.dash(`/inboxes/${w.inbox.id}/rules`, "POST", { stage: "drop", name: "d", confirm: true, conditions: [{ field: "body.dropme", op: "exists", value: "" }] });
    expect((await w.post({ dropme: 1 })).status).toBe(201);
    expect(w.messages()).toEqual([]);
    expect((await w.post({ message: "casino" })).status).toBe(422); // missing its email, so it never gets as far as spam
    expect((await w.post({ email: "a@b.co", message: "casino" })).status).toBe(201);
    expect(w.messages().at(-1)).toMatchObject({ status: "filtered", error_code: "rule" });
  });

  it("can be written by hand, about headers too, and be tested first", async () => {
    const w = await setup({ name: "Hooks", mode: "server", filters: { maxLinks: null, maxFieldLength: 2 * 1024 * 1024 } });
    expect(await w.rules()).toEqual([]);
    const made = await w.dash(`/inboxes/${w.inbox.id}/rules`, "POST", { stage: "check", name: "Needs an id", conditions: [{ field: "header.x-request-id", op: "not_exists", value: "" }] });
    expect(made.status).toBe(201);
    expect(made.body.rule.action).toEqual({ type: "reject", message: "This message didn't pass the inbox's checks." });
    const r = await w.post({ a: 1 });
    expect([r.status, r.body.error!.code]).toEqual([422, "missing_field"]);
    const test = await w.dash(`/inboxes/${w.inbox.id}/rules/test`, "POST", { conditions: [{ field: "body.a", op: "blank", value: "" }] });
    expect(test.body.results.map((x: { match: boolean }) => x.match)).toEqual([false]);
    const ip = await w.dash(`/inboxes/${w.inbox.id}/rules/test`, "POST", { conditions: [{ field: "meta.ip", op: "equals", value: "1.2.3.4" }] });
    expect([ip.body.unsaved, ip.body.results[0].match]).toEqual([["meta.ip"], null]);
  });

  it("still refuses a message with nothing in it", async () => {
    const w = await setup({ name: "Hooks", mode: "server" });
    expect((await w.post({ a: "" })).body.error!.code).toBe("empty_payload");
  });
});

// ---- upgrading -----------------------------------------------------------------------------------

describe("upgrading to checks", () => {
  const at14 = async () => {
    const db = sqliteD1();
    await migrate(db.d1, MIGRATIONS.filter((m) => m.version <= 14));
    return db;
  };
  const add = (raw: ReturnType<typeof sqliteD1>["raw"], id: string, mode: string, filters: unknown) =>
    raw.prepare("INSERT INTO mappings (id, slug, name, mode, reply_to_field, filters, sender_email, sender_domain, receiver_email, verified_at, created_at, updated_at) VALUES (?, ?, 'X', ?, 'email', ?, '', '', '', 0, 1, 1)").run(id, id, mode, JSON.stringify(filters));

  it("keeps the rules there were and puts the settings' after them, once", async () => {
    const { d1, raw } = await at14();
    add(raw, "m1", "browser", { requiredFields: ["message"], blockedKeywords: ["casino"], stripHtml: true, allowedFields: ["message"] });
    raw.exec(`INSERT INTO inbox_rules (id, inbox_id, stage, name, priority, conditions_json, action_json, hit_count, created_at)
      VALUES ('trap:m1', 'm1', 'categorize', 'Spam trap', 0, '[{"field":"body.website","op":"exists","value":""}]', '{"type":"spam"}', 7, 1),
             ('mine', 'm1', 'categorize', 'Mine', 3, '[{"field":"raw","op":"contains","value":"x"}]', '{"type":"archive"}', 0, 2)`);
    await migrate(d1);
    const env = { DB: d1 } as Env;
    const names = async () => (await listRules(env, "m1")).map((r) => [r.stage, r.name, r.hit_count]);
    const expected = [
      ["categorize", "Spam trap", 7], ["categorize", "Mine", 0], ["categorize", "Too many links", 0], ["categorize", "Blocked words", 0],
      ["check", "Message required", 0], ["check", "Too long", 0],
    ];
    expect(await names()).toEqual(expected);
    await addCheckStage(d1);
    expect(await names()).toEqual(expected);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_rules_inbox_stage'").all()).toHaveLength(1);
    // Deleting an inbox still takes its rules with it.
    raw.exec("PRAGMA foreign_keys = ON; DELETE FROM mappings WHERE id = 'm1'");
    expect(raw.prepare("SELECT COUNT(*) AS n FROM inbox_rules").get()).toEqual({ n: 0 });
  });

  it("converts hundreds of inboxes in a few statements", async () => {
    const { d1, raw } = await at14();
    for (let i = 0; i < 300; i++) add(raw, `m${i}`, i % 2 ? "server" : "browser", {});
    let queries = 0;
    await addCheckStage({ ...d1, prepare: (sql: string) => (queries++, d1.prepare(sql)) } as D1Database);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM inbox_rules").get()).toEqual({ n: 600 });
    expect(queries).toBeLessThan(15);
  });
});
