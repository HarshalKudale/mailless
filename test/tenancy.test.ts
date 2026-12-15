// Core's side of having several accounts: the isolation, and that an extension's answers are obeyed. The extension here
// is a stand-in: a cookie says who is signed in.

import { getCookie, deleteCookie } from "hono/cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, createWorker } from "../worker/app";
import { ensureSchema, migrate } from "../worker/schema";
import { sweepRelays } from "../worker/sweep";
import { maybeRunMaintenance, retentionPurge } from "../worker/maintenance";
import { bustCaches } from "../worker/cf-api";
import { bustResendCache } from "../worker/resend-api";
import type { Env } from "../worker/env";
import type { Extension, Happened } from "../worker/extension";
import { sqliteD1 } from "./helpers/d1";
import { bigText, fakeR2 } from "./helpers/r2";
import { ACCOUNT, ALICE_RESEND, OPERATOR, ORIGIN, client, expectNoReach, inboxFor, internet, twoAccounts, type Someone } from "./helpers/accounts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  bustCaches();
  bustResendCache();
});

function standIn() {
  const limits = { inboxes: 5, messageBytes: 64 * 1024, messages: 1000, retentionDays: 7 };
  const used = new Map<string, number>();
  const linked = new Map<string, "connected" | "dead">();
  const purge = vi.fn(async () => {});
  const extension: Extension = {
    account: async (c) => {
      const id = getCookie(c, "who");
      return id ? { id, email: `${id}@example.com`, name: id } : null;
    },
    signOut: (c) => void deleteCookie(c, "who"),
    sessionInfo: () => ({ hello: "there" }),
    limits: async (_env, id) => ({ inboxes: limits.inboxes, messageBytes: limits.messageBytes, usage: { name: "test", inboxes_limit: limits.inboxes, messages_limit: limits.messages, messages_used: Math.min(used.get(id) ?? 0, limits.messages), retention_limit_days: limits.retentionDays } }),
    allowance: async (_env, id) => {
      used.set(id, (used.get(id) ?? 0) + 1);
      return used.get(id)! <= limits.messages;
    },
    purge,
    cloudflare: {
      available: () => true,
      state: async (env) => linked.get(env.TENANT!) ?? "none",
      token: async (env) => (linked.get(env.TENANT!) === "connected" ? `linked-${env.TENANT}` : null),
      disconnect: async (env) => void linked.delete(env.TENANT!),
    },
    retriesPerRun: 30,
  };
  return { extension, limits, linked, purge, used };
}

async function accounts(extra: Partial<Env> = {}) {
  const net = internet();
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const ext = standIn();
  const operatorEmail = vi.fn(async () => ({ messageId: "operator" }));
  const env = {
    DB: d1, EXTENSION: ext.extension, EMAIL: { send: operatorEmail },
    RESEND_API_KEY: OPERATOR.resend,
    ...extra,
  } as unknown as Env;
  const app = createApp(ext.extension);
  const { request, as, send } = client(app, env);
  const user = (id: string): Someone => ({ id, cookie: `who=${id}`, api: as(`who=${id}`) });
  return { ...ext, env, app, raw, net, request, as, send, user, operatorEmail };
}

const two = async () => {
  const w = await accounts();
  return twoAccounts(w, w.user("alice-id"), w.user("bob-id"));
};

describe("without an extension", () => {
  it("there is one owner, whatever the environment says", async () => {
    const { d1 } = sqliteD1();
    const env = { DB: d1, APP_MODE: "cloud" } as unknown as Env;
    await ensureSchema(env);
    const r = await createWorker().fetch(new Request("https://app.example.com/api/admin/session"), env, {} as ExecutionContext);
    expect(await r.json()).toMatchObject({ mode: "setup", authenticated: false });
  });
});

describe("signed out", () => {
  it("sees the extension's session facts, and nothing else opens", async () => {
    const w = await accounts();
    const anon = w.as("");
    expect((await anon("/session")).body).toMatchObject({ mode: "accounts", authenticated: false, extension: { hello: "there" } });
    expect((await anon("/setup", "POST", { password: "a-long-test-password" })).status).toBe(409);
    expect((await anon("/login", "POST", { password: "x" })).status).toBe(400);
    // Records whose ids look like the open routes are not open.
    for (const path of ["/inboxes", "/messages/setup", "/messages/session", "/messages/recover", "/inboxes/login", "/inboxes/recover", "/instance", "/export"]) expect((await anon(path)).status, path).toBe(401);
    expect((await anon("/cloudflare/destinations/logout", "DELETE")).status).toBe(401);
    expect(w.net.calls).toHaveLength(0);
  });
});

describe("one account can't reach another's anything", () => {
  it("on every dashboard route there is", async () => {
    await expectNoReach(await two());
  });

  it("while each still sees their own", async () => {
    const { w, alice, bob, message } = await two();
    expect((await alice.api("/messages")).text).toContain("AliceMarkerMessage");
    expect((await alice.api(`/messages/${message}`)).status).toBe(200);
    expect((await alice.api("/export")).body.total).toBe(1);
    const mine = await bob.api("/messages?folder=all");
    expect(mine.body.messages).toHaveLength(1);
    expect(mine.text).toContain("bobs own");
    expect((await bob.api("/inboxes")).body.inboxes.map((i: { name: string }) => i.name)).toEqual(["Bob"]);
    expect((await bob.api("/analytics")).body.analytics.totals.total).toBe(1);
    // Alice's failing relay is hers alone.
    w.raw.prepare("UPDATE messages SET forward_status = 'failed' WHERE id = ?").run(message);
    expect((await alice.api("/messages?folder=failed")).body.messages).toHaveLength(1);
    expect((await bob.api("/messages?folder=failed")).body.messages).toHaveLength(0);
  });

  it("through the read API either: a key opens its own inbox only", async () => {
    const { w, bob, inbox, bobInbox, message } = await two();
    const key = (await bob.api(`/inboxes/${bobInbox.id}/keys`, "POST", { scope: "read" })).body.api_key as string;
    const read = (path: string) => w.request(`/v1/inbox/${path}`, { headers: { authorization: `Bearer ${key}` } });
    expect((await read(`${inbox.slug}/messages`)).status).toBe(401);
    expect((await read(`${bobInbox.slug}/messages/${message}`)).status).toBe(404);
  });
});

describe("email goes out only through the owner's own connection", () => {
  const relay = (provider: "cloudflare" | "resend") => ({ forward_enabled: true, forward_provider: provider, forward_to: ["me@example.com"], sender_email: "hello@example.com" });
  type W = Awaited<ReturnType<typeof accounts>>;
  const sends = (w: W, path: string) => w.net.calls.filter((c) => c.url.endsWith(path));
  /** What an inbox needs before it may send: its domain and address have each had a test delivered. */
  const tested = async (w: W, who: Someone) => {
    const r = await who.api("/cloudflare/domains/example.com/test", "POST", { email: "me@example.com" });
    expect(r.body, r.text).toMatchObject({ ok: true, tested: true });
    w.net.calls.length = 0;
  };

  it("Cloudflare: the REST API with the account's linked token, never the Worker's binding", async () => {
    const w = await accounts();
    const alice = w.user("alice-id");
    w.linked.set("alice-id", "connected");
    await tested(w, alice);
    const inbox = await inboxFor(alice, relay("cloudflare"));
    await w.send(inbox.slug, inbox.key, { name: "Ada", message: "hi" });
    const [sent] = sends(w, "/email/sending/send");
    expect(sent.url).toContain(`/accounts/${ACCOUNT}/`);
    expect(sent.auth).toBe("Bearer linked-alice-id");
    expect(JSON.parse(sent.body)).toMatchObject({ to: ["me@example.com"], from: { address: "hello@example.com", name: "Hooks" } });
    expect(w.operatorEmail).not.toHaveBeenCalled();
    expect(w.raw.prepare("SELECT state FROM relay_jobs").get()).toEqual({ state: "sent" });
  });

  it("an extension's connection supplies the token, until it is disconnected", async () => {
    const w = await accounts();
    const alice = w.user("alice-id");
    w.linked.set("alice-id", "connected");
    expect((await alice.api("/instance")).body.instance.cloudflare).toMatchObject({ mode: "oauth", oauth_available: true, configured: true });
    await tested(w, alice);
    const inbox = await inboxFor(alice, relay("cloudflare"));
    await w.send(inbox.slug, inbox.key, { message: "hi" });
    expect(sends(w, "/email/sending/send")[0].auth).toBe("Bearer linked-alice-id");

    w.linked.set("alice-id", "dead");
    bustCaches();
    expect((await alice.api("/instance")).body.instance.cloudflare).toMatchObject({ configured: false, unreadable: true });

    expect((await alice.api("/cloudflare/connection", "DELETE")).status).toBe(200);
    expect(w.linked.size).toBe(0);
  });

  it("an account with nothing connected sends nothing, even though the operator has keys", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await accounts();
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice);
    expect((await alice.api(`/inboxes/${inbox.id}`, "PATCH", relay("resend"))).body.error.code).toBe("forwarding_needs_resend");
    expect((await alice.api(`/inboxes/${inbox.id}`, "PATCH", relay("cloudflare"))).body.error.code).toBe("forwarding_needs_cloudflare");
    // Even if a relay is somehow on without a connection (it was disconnected since).
    w.raw.prepare("UPDATE mappings SET forward_enabled = 1, forward_to = '[\"me@example.com\"]', sender_email = 'a@example.com'").run();
    await w.send(inbox.slug, inbox.key, { message: "hi" });
    expect(w.operatorEmail).not.toHaveBeenCalled();
    expect(w.net.calls.filter((c) => /cloudflare|resend/.test(c.url))).toHaveLength(0);
    expect(w.raw.prepare("SELECT state, error_code FROM relay_jobs").get()).toEqual({ state: "failed", error_code: "E_CF_NOT_CONNECTED" });
  });

  it("a retry from the cron runs as the message's owner", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await accounts();
    const alice = w.user("alice-id");
    await alice.api("/resend/key", "PUT", { key: ALICE_RESEND });
    const inbox = await inboxFor(alice, relay("resend"));
    await w.send(inbox.slug, inbox.key, { message: "hi" });
    w.raw.prepare("UPDATE relay_jobs SET state = 'failed', attempts = 2, next_attempt_at = 1").run();
    w.net.calls.length = 0;
    expect(await sweepRelays(w.env)).toBe(1);
    expect(sends(w, "/emails").map((c) => c.auth)).toEqual([`Bearer ${ALICE_RESEND}`]);
  });

  it("an inbox can't send through a domain or to an address that hasn't had a test delivered", async () => {
    const w = await accounts();
    const alice = w.user("alice-id");
    w.linked.set("alice-id", "connected");
    const inbox = await inboxFor(alice);
    const untested = await alice.api(`/inboxes/${inbox.id}`, "PATCH", relay("cloudflare"));
    expect([untested.status, untested.body.error.code]).toEqual([400, "sender_untested"]);
    // Testing the domain to an address tests both, and then the inbox may use them.
    await tested(w, alice);
    expect((await alice.api(`/inboxes/${inbox.id}`, "PATCH", relay("cloudflare"))).status).toBe(200);
    const other = await alice.api(`/inboxes/${inbox.id}`, "PATCH", { ...relay("cloudflare"), forward_to: ["me@example.com", "new@example.com"] });
    expect(other.body).toMatchObject({ error: { code: "recipient_untested" }, missing: ["new@example.com"] });
    // Bob has tested nothing, whatever Alice has.
    w.linked.set("bob-id", "connected");
    const bobs = await inboxFor(w.user("bob-id"));
    expect((await w.user("bob-id").api(`/inboxes/${bobs.id}`, "PATCH", relay("cloudflare"))).body.error.code).toBe("sender_untested");
  });

  it("tests send real email, so only a few go out a minute", async () => {
    const w = await accounts();
    const alice = w.user("alice-id");
    w.linked.set("alice-id", "connected");
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await alice.api("/cloudflare/domains/example.com/test", "POST", { email: "me@example.com" })).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 429, 429]);
    expect(w.net.calls.filter((c) => c.url.endsWith("/email/sending/send"))).toHaveLength(6);
  });

  it("an account may use a Resend-compatible server by its public address, and sends there with its own key", async () => {
    const w = await accounts();
    const net = internet((u) => (u.host === "mail.example.org" ? Response.json(u.pathname.endsWith("/emails") ? { id: "ob-1" } : { data: [] }) : undefined));
    const alice = w.user("alice-id");
    for (const url of ["http://mail.example.org", "https://192.168.1.5", "https://localhost", "https://intranet"]) {
      const r = await alice.api("/resend/key", "PUT", { key: "ob_" + "k".repeat(30), url });
      expect([r.status, r.body.error.code], url).toEqual([400, "invalid_url"]);
    }
    expect((await alice.api("/resend/key", "PUT", { key: "ob_" + "k".repeat(30), url: "https://mail.example.org" })).status).toBe(200);
    expect((await alice.api("/instance")).body.instance.resend).toMatchObject({ configured: true, url: "https://mail.example.org" });
    expect((await w.user("bob-id").api("/instance")).body.instance.resend).toMatchObject({ configured: false, url: null }); // not Bob's
    const inbox = await inboxFor(alice, relay("resend"));
    await w.send(inbox.slug, inbox.key, { message: "hi" });
    const sent = net.calls.filter((c) => c.url === "https://mail.example.org/emails");
    expect(sent.map((c) => c.auth)).toEqual(["Bearer ob_" + "k".repeat(30)]);
    expect(net.calls.some((c) => c.url.startsWith("https://api.resend.com"))).toBe(false);
  });
});

describe("the extension's limits are kept", () => {
  it("on inboxes, messages and retention", async () => {
    const w = await accounts();
    Object.assign(w.limits, { inboxes: 1, messages: 1 });
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice);
    expect((await alice.api("/inboxes", "POST", { name: "one more", mode: "server" })).body.error.code).toBe("plan_limit");
    expect((await w.send(inbox.slug, inbox.key, { message: "fine" })).status).toBe(201);
    const over = await w.send(inbox.slug, inbox.key, { message: "one too many" });
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    expect((await alice.api("/settings", "PUT", { default_retention_days: 30 })).status).toBe(400);
    expect((await alice.api("/instance")).body.instance).toMatchObject({ auth_mode: "accounts", inboxes: 1, usage: { name: "test" }, default_retention_days: 7 });
  });

  it("turns a used-up account's senders away before counting anything, and stops asking D1 for a while", async () => {
    const w = await accounts();
    Object.assign(w.limits, { messages: 2 });
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice);
    const form = (await alice.api("/inboxes", "POST", { name: "Site", mode: "browser", allowed_origins: [ORIGIN] })).body.inbox;
    expect((await w.send(inbox.slug, inbox.key, { n: 1 })).status).toBe(201);
    expect((await w.send(inbox.slug, inbox.key, { n: 2 })).status).toBe(201);
    const counters = () => (w.raw.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(count), 0) AS hits FROM rate_counters").get() as { n: number; hits: number });
    const before = counters();
    // The plan shows the month used up, so this is turned away before any counter moves.
    const over = await w.send(inbox.slug, inbox.key, { n: 3 });
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    expect(counters()).toEqual(before);
    // After that, this isolate doesn't ask the plan, or D1, again for a while, whichever inbox is posted to.
    const limits = vi.spyOn(w.extension, "limits");
    const prepare = vi.spyOn(w.env.DB, "prepare");
    const post = (n: number) => w.request(`/v1/in/${form.slug}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "CF-Connecting-IP": "198.51.100.9" }, body: JSON.stringify({ n }) });
    for (let i = 0; i < 5; i++) expect((await w.send(inbox.slug, inbox.key, { n: 4 + i })).status).toBe(429);
    for (let i = 0; i < 5; i++) expect((await post(i)).status).toBe(429);
    expect(limits).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalled();
    expect(prepare.mock.calls.map(([sql]) => sql).filter((sql) => !/FROM mappings WHERE slug|FROM api_keys WHERE key_hash|last_maintenance|schema_version/.test(sql))).toEqual([]);
    expect(counters()).toEqual(before);
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 2 });
  });

  it("stops writing a counter once it is over its limit", async () => {
    const w = await accounts();
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice, { rate_limit_max: 3, rate_limit_window: 60 });
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) codes.push((await w.send(inbox.slug, inbox.key, { n: i })).status);
    expect(codes).toEqual([201, 201, 201, ...Array(7).fill(429)]);
    // One past the limit is the most it ever reads: the rest were turned away without a write.
    expect(w.raw.prepare("SELECT count FROM rate_counters WHERE key LIKE 'rl:%'").all()).toEqual([{ count: 4 }]);
  });

  it("asks D1 about a made-up address once, and records a key's use at most every quarter of an hour", async () => {
    const w = await accounts();
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice);
    const prepare = vi.spyOn(w.env.DB, "prepare");
    const lookups = () => prepare.mock.calls.filter(([sql]) => sql.includes("FROM mappings WHERE slug")).length;
    expect((await w.send("no-such-inbox", "x", {})).status).toBe(404);
    expect((await w.send("no-such-inbox", "x", {})).status).toBe(404);
    expect(lookups()).toBe(1);
    const seen = () => prepare.mock.calls.filter(([sql]) => sql.startsWith("UPDATE api_keys SET last_used_at")).length;
    for (let i = 0; i < 3; i++) expect((await w.send(inbox.slug, inbox.key, { n: i })).status).toBe(201);
    expect(seen()).toBe(1);
  });

  it("keeps strangers posting to a website form from using up the month", async () => {
    const w = await accounts();
    Object.assign(w.limits, { messages: 300 }); // a tenth of it, 30, is the most the account's forms take in a day
    const alice = w.user("alice-id");
    const form = (await alice.api("/inboxes", "POST", { name: "Site", mode: "browser", allowed_origins: [ORIGIN], rate_limit_max: 1000, daily_limit: 0 })).body.inbox;
    const post = (ip: string) => w.request(`/v1/in/${form.slug}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify({ message: "hi" }) });
    const codes = async (ip: string, n: number) => {
      const out: (string | number)[] = [];
      for (let i = 0; i < n; i++) {
        const r = await post(ip);
        out.push(r.status === 201 ? 201 : ((await r.json()) as { error: { code: string } }).error.code);
      }
      return out;
    };
    // One visitor: 20 a day.
    expect(await codes("198.51.100.1", 21)).toEqual([...Array(20).fill(201), "visitor_daily_limit"]);
    // Many visitors: the account's forms stop at 30 for the day, well short of the month's 300.
    expect(await codes("198.51.100.2", 11)).toEqual([...Array(10).fill(201), "daily_limit"]);
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 30 });
    // Its server inboxes, which need a key, aren't held back by the forms.
    const hooks = await inboxFor(alice);
    expect((await w.send(hooks.slug, hooks.key, { message: "from my backend" })).status).toBe(201);
  });

  it("leaves the clean-up to the extension", async () => {
    const w = await accounts();
    w.raw.prepare("INSERT INTO mappings (id, slug, name, mode, sender_email, sender_domain, receiver_email, verified_at, created_at, updated_at) VALUES ('old', 'old', 'Old', 'server', '', '', '', 0, 1, 1)").run();
    w.raw.prepare("INSERT INTO messages (id, mapping_id, status, payload, created_at) VALUES ('m', 'old', 'received', '[]', 1)").run();
    await retentionPurge(w.env);
    expect(w.purge).toHaveBeenCalledOnce();
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
  });

  it("on size: large messages go to R2, and are their owner's only", async () => {
    const r2 = fakeR2();
    const w = await accounts({ BUCKET: r2.bucket });
    const alice = w.user("alice-id");
    const bob = w.user("bob-id");
    const inbox = await inboxFor(alice, { filters: { maxFieldLength: 1024 * 1024 } });
    const report = { message: bigText(100) };
    expect((await w.send(inbox.slug, inbox.key, report)).status).toBe(413);
    expect((await alice.api("/instance")).body.instance.storage).toEqual({ r2_available: false, r2_enabled: false, max_message_bytes: 65536 });
    expect((await alice.api("/settings", "PUT", { use_r2: true })).status).toBe(400); // not a switch with accounts

    w.limits.messageBytes = 1024 * 1024;
    const sent = await w.send(inbox.slug, inbox.key, report);
    expect(sent.status).toBe(201);
    const { id } = (await sent.json()) as { id: string };
    expect([...r2.objects.keys()]).toEqual([`messages/${inbox.id}/${id}`]);
    expect((await alice.api(`/messages/${id}`)).text).toContain("the-very-end");
    expect((await bob.api(`/messages/${id}`)).status).toBe(404);
    expect((await bob.api("/export")).text).not.toContain("the-very-end");
    expect((await bob.api(`/messages/${id}/replay`, "POST", {})).status).toBe(404);
  });
});

describe("what an extension's plans leave out, and where it puts bodies", () => {
  it("refuses to set up or use a feature, and still honours what was set up before", async () => {
    const w = await accounts();
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice);
    const hook = (await alice.api(`/inboxes/${inbox.id}/destinations`, "POST", { type: "webhook", config: { url: "https://hooks.example.com/in" } })).body.destination.id as string;
    const { id } = (await (await w.send(inbox.slug, inbox.key, { note: "hi" })).json()) as { id: string };

    w.extension.refusal = async (_env, _account, feature) => (feature === "relay:discord" ? null : `No ${feature}`);
    w.net.calls.length = 0;
    const refused = [
      await alice.api("/export"),
      await alice.api(`/inboxes/${inbox.id}/signing`, "PUT", { scheme: "github" }),
      await alice.api(`/inboxes/${inbox.id}/destinations`, "POST", { type: "webhook", config: { url: "https://hooks.example.com/two" } }),
      await alice.api(`/messages/${id}/replay`, "POST", {}),
      await alice.api(`/messages/${id}/replay`, "POST", { target_id: hook }),
    ];
    expect(refused.map((r) => [r.status, r.body.error.code])).toEqual(refused.map(() => [403, "plan_limit"]));
    expect(w.net.calls).toEqual([]);
    expect((await alice.api(`/inboxes/${inbox.id}/destinations`, "POST", { type: "discord", config: { url: "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_-ABCDEFG" } })).status).toBe(201);
    await w.send(inbox.slug, inbox.key, { note: "still relayed" });
    expect(w.net.calls.some((c) => c.url === "https://hooks.example.com/in")).toBe(true);
  });

  it("keeps bodies from the rule's size in the bucket, and lists them from a preview", async () => {
    const r2 = fakeR2();
    const get = vi.spyOn(r2.bucket, "get");
    const w = await accounts({ BUCKET: r2.bucket });
    w.limits.messageBytes = 100 * 1024;
    w.extension.bucket = { from: 4096, key: (account, inboxId, messageId) => `tenants/${account}/${inboxId}/${messageId}` };
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice, { filters: { maxFieldLength: 100 * 1024 } });
    const post = async (body: unknown) => ((await (await w.send(inbox.slug, inbox.key, body)).json()) as { id: string }).id;
    /** A request of exactly `bytes`. */
    const sized = (bytes: number) => ({ title: "Sized", message: "x".repeat(bytes - JSON.stringify({ title: "Sized", message: "" }).length) });

    const small = await post(sized(4095));
    expect(r2.objects.size).toBe(0);
    const large = await post(sized(4096));
    expect([...r2.objects.keys()]).toEqual([`tenants/alice-id/${inbox.id}/${large}`]);
    for (let i = 0; i < 12; i++) await post(sized(5000));

    get.mockClear();
    const listed = (await alice.api("/messages?limit=100")).body;
    expect(listed.messages).toHaveLength(14); // not cut short for bodies it never fetched
    expect(listed.messages.every((m: { subject: string }) => m.subject === "[Hooks] Sized")).toBe(true);
    expect(get).not.toHaveBeenCalled();
    expect((await alice.api("/messages?search=sized")).body.messages.length).toBeGreaterThan(0);

    const whole = (await alice.api(`/messages/${large}`)).body.message;
    expect(whole.payload.find(([k]: [string, string]) => k === "message")[1]).toHaveLength(sized(4096).message.length);
    expect(get).toHaveBeenCalledOnce();
    expect((await alice.api(`/messages/${small}`)).status).toBe(200);
  });

  it("holds website forms to the plan's size", async () => {
    const w = await accounts({ BUCKET: fakeR2().bucket });
    w.limits.messageBytes = 100 * 1024;
    const form = await w.user("alice-id").api("/inboxes", "POST", { name: "Form", mode: "browser", allowed_origins: ["https://site.example"], filters: { maxFieldLength: 100 * 1024 } });
    const post = (kb: number) => w.request(`/v1/in/${form.body.inbox.slug}`, { method: "POST", headers: { "content-type": "application/json", origin: "https://site.example" }, body: JSON.stringify({ message: bigText(kb) }) });
    expect((await post(80)).status).toBe(201);
    expect((await post(110)).status).toBe(413);
  });

  it("comes back soon for a clean-up it didn't finish", async () => {
    const w = await accounts();
    const slot = () => w.raw.prepare("SELECT value FROM settings WHERE key = 'last_maintenance'").get();
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(3_000_000_000_000); // later than any real run in this file, which would otherwise throttle this one
    w.extension.purge = async () => true;
    await maybeRunMaintenance(w.env);
    expect(slot()).toBeUndefined();
    clock.mockReturnValue(3_000_000_700_000);
    w.extension.purge = async () => false;
    await maybeRunMaintenance(w.env);
    expect(slot()).toBeDefined();
  });
});

describe("an extension's own pieces", () => {
  it("routes under the dashboard API are behind sign-in, and run as the account", async () => {
    const { extension } = standIn();
    extension.routes = (app) => app.get("/api/admin/mine", (c) => c.json({ tenant: c.env.TENANT, operator: c.env.RESEND_API_KEY ?? null }));
    const { d1 } = sqliteD1();
    await migrate(d1);
    const { as } = client(createApp(extension), { DB: d1, EXTENSION: extension, RESEND_API_KEY: OPERATOR.resend } as unknown as Env);
    expect((await as("")("/mine")).status).toBe(401);
    expect((await as("who=alice-id")("/mine")).body).toEqual({ tenant: "alice-id", operator: null });
  });

  it("tables are created after core's, with a version of their own", async () => {
    const { extension } = standIn();
    extension.migrations = [{ version: 1, run: async (db) => void (await db.prepare("CREATE TABLE theirs (inbox TEXT REFERENCES mappings(id))").run()) }];
    const { d1, raw } = sqliteD1();
    await ensureSchema({ DB: d1, EXTENSION: extension } as unknown as Env);
    expect(raw.prepare("SELECT key, value FROM settings WHERE key LIKE '%schema_version' ORDER BY key").all()).toEqual([
      { key: "extension_schema_version", value: "1" },
      { key: "schema_version", value: "19" },
    ]);
  });
});

describe("telling an extension what happened", () => {
  async function listening() {
    const w = await accounts();
    const heard: (Happened & { account?: string })[] = [];
    w.extension.notify = async (env, happened) => void heard.push({ ...happened, account: env.TENANT });
    const alice = w.user("alice-id");
    const inbox = await inboxFor(alice);
    return { ...w, heard, alice, inbox };
  }
  const hook = (alice: Someone, id: string) => alice.api(`/inboxes/${id}/destinations`, "POST", { type: "webhook", config: { url: "https://hooks.example.com/in" } });

  it("says once, to the owner, that a message arrived", async () => {
    const w = await listening();
    const sent = (await (await w.send(w.inbox.slug, w.inbox.key, { title: "Disk full" })).json()) as { id: string };
    expect(w.heard).toEqual([expect.objectContaining({ kind: "message", account: "alice-id", inbox: { id: w.inbox.id, name: "Hooks" }, messageId: sent.id, fields: [["title", "Disk full"]] })]);
  });

  it("says that a relay failed only when nothing will try it again", async () => {
    const w = await listening();
    await hook(w.alice, w.inbox.id);
    w.net.failHooks();
    await w.send(w.inbox.slug, w.inbox.key, { a: 1 });
    const failed = () => w.heard.filter((h) => h.kind === "relay_failed");
    expect(failed()).toEqual([]);
    await sweepRelays(w.env, Date.now() + 6 * 60_000);
    expect(failed()).toEqual([]);
    await sweepRelays(w.env, Date.now() + 40 * 60_000);
    expect(failed()).toEqual([expect.objectContaining({ account: "alice-id" })]);
  });

  it("takes the message and relays it when telling fails", async () => {
    const w = await listening();
    w.extension.notify = async () => { throw new Error("no"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await hook(w.alice, w.inbox.id);
    expect((await w.send(w.inbox.slug, w.inbox.key, { a: 1 })).status).toBe(201);
    expect(w.net.calls.filter((c) => c.url.startsWith("https://hooks.example.com"))).toHaveLength(1);
  });
});
