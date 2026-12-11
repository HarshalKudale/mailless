import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeFilters, saveFilterRules } from "../worker/filters";
import { ingest } from "../worker/routes/ingest";
import { migrate } from "../worker/schema";
import { sha256Hex } from "../worker/crypto";
import {
  buildRequest as build, clip, clipBytes, deliver, noticeFrom, parseDestinationConfig, sealConfig, type DestinationConfig, type Notice,
} from "../worker/destinations";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

const DISCORD = "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_-ABCDEFG";
// Made-up path, assembled so secret scanners don't mistake the fixture for a live webhook.
const SLACK_PATH = `T00000000/B00000000/${"X".repeat(24)}`;
const SLACK = `https://hooks.slack.com/services/${SLACK_PATH}`;
const TG = { token: "123456789:AAH-abcdefghijklmnopqrstuvwxyz012345", chat_id: "-1001234567890" };

/** Chat and push bodies are always JSON text. */
const buildRequest = (...args: Parameters<typeof build>) => {
  const r = build(...args);
  return { ...r, init: { ...r.init, body: r.init.body as string } };
};

const ok = (type: string, cfg: unknown) => parseDestinationConfig(type, cfg).ok;

describe("destination addresses are checked hard", () => {
  it("accepts the real shapes and rebuilds the stored address from its parts", () => {
    const d = parseDestinationConfig("discord", { url: ` ${DISCORD} ` });
    expect(d.ok && d.config).toEqual({ url: DISCORD });
    expect(ok("slack", { url: SLACK })).toBe(true);
    expect(ok("telegram", TG)).toBe(true);
    expect(ok("telegram", { ...TG, chat_id: "@my_channel" })).toBe(true);
    expect(ok("ntfy", { topic: "my-topic_1" })).toBe(true); // default server
    expect(ok("ntfy", { server: "https://ntfy.example.org", topic: "t", token: "tk_AgQdq7mVBoFD37zQVN29RhuMzNIz2" })).toBe(true);
  });

  it("refuses look-alike and hostile Discord addresses", () => {
    const tail = "/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_-ABCDEFG";
    for (const url of [
      "https://discord.com.evil.com" + tail,
      "https://evil.com" + tail,
      "https://discord.com@evil.com" + tail,
      "https://evil.com/discord.com" + tail,
      "http://discord.com" + tail,
      "https://discord.com:8443" + tail,
      "https://user:pw@discord.com" + tail,
      "https://127.0.0.1" + tail,
      "https://[::1]" + tail,
      "https://discord.com." + tail,
      "https://notdiscord.com" + tail,
      "https://discord.com" + tail + "?thread_id=1",
      "https://discord.com" + tail + "/extra",
      "https://discord.com/api/webhooks/abc/def",
      "https://discord.com/api/channels/123456789012345678/messages",
      "javascript:alert(1)",
      "https://discord.com" + tail + "#x",
    ]) expect(ok("discord", { url }), url).toBe(false);
    expect(ok("discord", {})).toBe(false);
    expect(ok("discord", { url: 5 })).toBe(false);
  });

  it("refuses look-alike Slack addresses", () => {
    for (const url of [
      "https://hooks.slack.com.evil.com/services/T0/B0/XXXX",
      "https://evil.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
      `https://hooks.slack.com@evil.com/services/${SLACK_PATH}`,
      `http://hooks.slack.com/services/${SLACK_PATH}`,
      `https://hooks.slack.com/other/${SLACK_PATH}`,
      "https://slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
    ]) expect(ok("slack", { url }), url).toBe(false);
  });

  it("validates Telegram tokens and chats", () => {
    expect(ok("telegram", { token: "nope", chat_id: "1" })).toBe(false);
    expect(ok("telegram", { token: TG.token, chat_id: "abc" })).toBe(false);
    expect(ok("telegram", { token: TG.token + "/../x", chat_id: "1" })).toBe(false);
  });

  it("only allows an ordinary public hostname for a self-hosted ntfy", () => {
    for (const server of [
      "http://ntfy.example.org", "https://127.0.0.1", "https://10.0.0.5", "https://localhost", "https://ntfy.local", "https://ntfy.internal",
      "https://intranet", "https://[::1]", "https://ntfy.example.org/path", "https://ntfy.example.org:8080", "https://u:p@ntfy.example.org", "https://ntfy.example.org?x=1",
    ]) expect(ok("ntfy", { server, topic: "t" }), server).toBe(false);
    expect(ok("ntfy", { topic: "bad topic/../x" })).toBe(false);
    expect(ok("ntfy", { topic: "t", token: "not-a-token" })).toBe(false);
  });

  it("returns a masked summary and never the secret", () => {
    for (const [type, cfg, secret] of [["discord", { url: DISCORD }, "abcdefghijklmnopqrstuvwxyz"], ["slack", { url: SLACK }, "XXXXXXXXXXXXXXXXXXXXXXXX"], ["telegram", TG, TG.token], ["ntfy", { topic: "supersecret-topic-9" }, "supersecret-topic-9"]] as const) {
      const p = parseDestinationConfig(type, cfg);
      expect(p.ok && p.summary).toBeTruthy();
      expect(p.ok && p.summary).not.toContain(secret);
    }
  });
});

const longText = "日本語🎉".repeat(3000);
const big: Notice = {
  title: longText, body: longText, tone: "danger", inbox: longText, url: "https://x.example/mail/inbox/1?m=2", at: 1_700_000_000_000,
  fields: Array.from({ length: 50 }, (_, i) => [`field-${i}-${longText.slice(0, 200)}`, longText] as [string, string]),
};
const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("what is sent stays inside each service's limits and can't carry a stranger's formatting", () => {
  it("clipping never splits an emoji or a UTF-8 character", () => {
    for (let n = 1; n < 40; n++) expect(lone.test(clip("a🎉b🎉c🎉".repeat(10), n))).toBe(false);
    for (const max of [10, 11, 12, 13, 50, 4000]) expect(new TextEncoder().encode(clipBytes("日本語🎉x".repeat(2000), max)).length).toBeLessThanOrEqual(max);
    expect(clipBytes("short", 100)).toBe("short");
  });

  it("Discord: no mentions, and well under 6000 characters in all", () => {
    const req = buildRequest("discord", { url: DISCORD }, big);
    const body = JSON.parse(req.init.body);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    const e = body.embeds[0];
    expect(e.title.length).toBeLessThanOrEqual(256);
    expect(e.description.length).toBeLessThanOrEqual(4096);
    expect(e.fields.length).toBeLessThanOrEqual(25);
    for (const x of e.fields) { expect(x.name.length).toBeLessThanOrEqual(256); expect(x.value.length).toBeLessThanOrEqual(1024); }
    const total = e.title.length + e.description.length + e.footer.text.length + e.fields.reduce((n: number, x: { name: string; value: string }) => n + x.name.length + x.value.length, 0);
    expect(total).toBeLessThanOrEqual(6000);
    expect(lone.test(req.init.body.replace(/\\ud[89ab][0-9a-f]{2}\\ud[c-f][0-9a-f]{2}/gi, ""))).toBe(false);
    const ping = buildRequest("discord", { url: DISCORD }, { ...big, title: "@everyone <@&123>", body: "@here", fields: [] });
    expect(JSON.parse(ping.init.body).allowed_mentions.parse).toEqual([]);
  });

  it("Slack: escapes channel pings and links, and keeps blocks within limits", () => {
    const n: Notice = { ...big, title: "<!channel> <https://evil.example|click> &", body: "<!here>", fields: [["a<b", "c>d"]] };
    const text = JSON.stringify(buildRequest("slack", { url: SLACK }, n).init.body);
    expect(text).not.toContain("<!channel>");
    expect(text).not.toContain("<!here>");
    expect(text).not.toContain("<https://evil.example|click>");
    expect(text).toContain("&lt;!channel&gt;");
    const body = JSON.parse(buildRequest("slack", { url: SLACK }, big).init.body);
    expect(typeof body.text).toBe("string");
    for (const b of body.blocks) {
      if (b.text) expect(b.text.text.length).toBeLessThanOrEqual(3000);
      if (b.fields) { expect(b.fields.length).toBeLessThanOrEqual(10); for (const f of b.fields) expect(f.text.length).toBeLessThanOrEqual(2000); }
    }
  });

  it("Telegram: plain text only, under 4096, with the token only in the address", () => {
    const req = buildRequest("telegram", TG, big);
    const body = JSON.parse(req.init.body);
    expect(body.parse_mode).toBeUndefined();
    expect(body.text.length).toBeLessThanOrEqual(4096);
    expect(req.url).toBe(`https://api.telegram.org/bot${TG.token}/sendMessage`);
    expect(req.init.body).not.toContain(TG.token);
    expect(req.init.headers.authorization).toBeUndefined();
  });

  it("ntfy: JSON to the server root, title in the body, message under 4096 bytes, token only when set", () => {
    const req = buildRequest("ntfy", { server: "https://ntfy.sh", topic: "t" }, big);
    expect(req.url).toBe("https://ntfy.sh/");
    const body = JSON.parse(req.init.body);
    expect(body.topic).toBe("t");
    expect(new TextEncoder().encode(body.message).length).toBeLessThanOrEqual(4096);
    expect(body.markdown).toBeUndefined();
    expect(Object.keys(req.init.headers)).toEqual(["content-type"]); // nothing user-supplied in a header
    expect(body.priority).toBe(4);
    const authed = buildRequest("ntfy", { server: "https://ntfy.sh", topic: "t", token: "tk_AgQdq7mVBoFD37zQVN29RhuMzNIz2" }, { ...big, tone: null });
    expect(authed.init.headers.authorization).toBe("Bearer tk_AgQdq7mVBoFD37zQVN29RhuMzNIz2");
    expect(JSON.parse(authed.init.body).priority).toBe(3);
  });

  it("builds a notice from a message: title and body fields, the rest as fields, tone from the status", () => {
    const n = noticeFrom({ inboxName: "CI", kind: "webhook", subject: "[CI] x", fields: [["title", "Build failed"], ["message", "tests/auth"], ["status", "failed"], ["source", "actions"]], url: "u", at: 1 });
    expect(n).toMatchObject({ title: "Build failed", body: "tests/auth", tone: "danger", inbox: "CI" });
    expect(n.fields).toEqual([["status", "failed"], ["source", "actions"]]);
    expect(noticeFrom({ inboxName: "F", kind: "form", subject: "New message from Ada", fields: [["name", "Ada"], ["status", "failed"]], url: "u", at: 1 }).tone).toBeNull();
  });
});

afterEach(() => vi.unstubAllGlobals());

const notice: Notice = { title: "t", body: "b", fields: [], tone: null, inbox: "i", url: "https://x.example/m", at: 1 };
const env = (extra: Partial<Env> = {}) => ({ ...extra }) as Env;
const res = (status: number, body = "", headers: Record<string, string> = {}) => new Response(body || null, { status, headers });

describe("delivery", () => {
  it("never follows redirects, and says so", async () => {
    const f = vi.fn(async () => res(302, "", { location: "https://evil.example/" }));
    vi.stubGlobal("fetch", f);
    const r = await deliver(env(), "discord", { url: DISCORD }, notice);
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/redirect/i) });
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe("manual");
  });

  it("reads each service's idea of success", async () => {
    const cases: [string, DestinationConfig, Response, boolean][] = [
      ["discord", { url: DISCORD }, res(204), true],
      ["discord", { url: DISCORD }, res(400, '{"message":"Invalid Webhook Token"}'), false],
      ["slack", { url: SLACK }, res(200, "ok"), true],
      ["slack", { url: SLACK }, res(200, "weird"), false],
      ["slack", { url: SLACK }, res(400, "invalid_payload"), false],
      ["telegram", TG, res(200, '{"ok":true,"result":{}}'), true],
      ["telegram", TG, res(400, '{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}'), false],
      ["ntfy", { server: "https://ntfy.sh", topic: "t" }, res(200, '{"id":"x"}'), true],
      ["ntfy", { server: "https://ntfy.sh", topic: "t" }, res(403, '{"code":40301,"error":"forbidden"}'), false],
    ];
    for (const [type, cfg, response, expected] of cases) {
      vi.stubGlobal("fetch", vi.fn(async () => response));
      expect((await deliver(env(), type as "discord", cfg, notice)).ok, `${type} ${response.status}`).toBe(expected);
    }
  });

  it("surfaces the service's reasons, including Telegram's retry_after, and treats 429 as rate limiting", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res(429, '{"ok":false,"error_code":429,"description":"Too Many Requests","parameters":{"retry_after":7}}')));
    expect(await deliver(env(), "telegram", TG, notice)).toEqual({ ok: false, error: expect.stringMatching(/rate limiting/i) });
    vi.stubGlobal("fetch", vi.fn(async () => res(400, '{"ok":false,"description":"Bad Request: chat not found","parameters":{"retry_after":7}}')));
    expect(await deliver(env(), "telegram", TG, notice)).toEqual({ ok: false, error: expect.stringMatching(/chat not found.*7s/) });
  });

  it("sends once (retrying is the relay job's work) and says when it can't reach the service", async () => {
    const down = vi.fn(async () => { throw new TypeError("network"); });
    vi.stubGlobal("fetch", down);
    expect(await deliver(env(), "discord", { url: DISCORD }, notice)).toEqual({ ok: false, error: "Couldn't reach the service." });
    expect(down).toHaveBeenCalledTimes(1);
  });

  it("error text never contains the address, token or topic", async () => {
    for (const [type, cfg, secrets] of [["discord", { url: DISCORD }, ["abcdefghijklmnopqrstuvwxyz"]], ["telegram", TG, [TG.token]], ["ntfy", { server: "https://ntfy.sh", topic: "supersecret9" }, ["supersecret9"]]] as const) {
      for (const response of [res(400, "nope"), res(500, "boom")]) {
        vi.stubGlobal("fetch", vi.fn(async () => response.clone()));
        const r = await deliver(env(), type, cfg as DestinationConfig, notice);
        for (const s of secrets) expect(JSON.stringify(r)).not.toContain(s);
      }
      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error(`failed to fetch ${JSON.stringify(cfg)}`); }));
      for (const s of secrets) expect(JSON.stringify(await deliver(env(), type, cfg as DestinationConfig, notice))).not.toContain(s);
    }
  });

  it("the test-only base swaps the origin after validation and keeps the path", async () => {
    const f = vi.fn(async () => res(204));
    vi.stubGlobal("fetch", f);
    await deliver(env({ NOTIFY_API_BASE: "http://127.0.0.1:8903" }), "discord", { url: DISCORD }, notice);
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe("http://127.0.0.1:8903/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_-ABCDEFG");
  });
});

// ---- through the ingest endpoint --------------------------------------------------------------

async function setup(opts: { filters?: unknown } = {}) {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const e = { DB: d1 } as unknown as Env;
  raw.prepare(`INSERT INTO mappings (id, slug, name, mode, kind, filters, sender_email, sender_domain, receiver_email, verified_at, created_at, updated_at) VALUES ('I', 'slug', 'Alerts', 'server', 'webhook', ?, '', '', '', 0, 1, 1)`).run(JSON.stringify(opts.filters ?? {}));
  raw.prepare("INSERT INTO api_keys (id, mapping_id, name, scope, prefix, key_hash, created_at) VALUES ('k', 'I', 'k', 'send', 'cmfr_', ?, 1)").run(await sha256Hex("send-key"));
  if (opts.filters) await saveFilterRules(d1, [{ id: "I", mode: "server", replyToField: "", filters: normalizeFilters(opts.filters) }]);
  let n = 0;
  const add = async (type: "discord" | "slack" | "ntfy", cfg: DestinationConfig, extra: { enabled?: number; rules?: unknown[] } = {}) => {
    const id = `d${++n}`;
    raw.prepare("INSERT INTO destinations (id, mapping_id, type, name, summary, config, enabled, rules, created_at) VALUES (?, 'I', ?, ?, 's', ?, ?, ?, ?)")
      .run(id, type, type, await sealConfig(e, id, cfg), extra.enabled ?? 1, JSON.stringify(extra.rules ?? []), n);
    return id;
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p.catch(() => {})), passThroughOnException() {} } as unknown as ExecutionContext;
  const post = async (body: unknown, headers: Record<string, string> = { authorization: "Bearer send-key" }) => {
    const r = await ingest.request("/send/slug", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }, e, ctx);
    await Promise.all(pending.splice(0));
    return r;
  };
  const row = (id: string) => raw.prepare("SELECT last_status, last_error FROM destinations WHERE id = ?").get(id) as { last_status: string | null; last_error: string | null };
  return { e, raw, add, post, row };
}

describe("destinations through the ingest endpoint", () => {
  it("a stored message is pushed to every enabled destination, with the headline from the payload", async () => {
    const { add, post, row } = await setup();
    const fetchMock = vi.fn(async (url: string) => (url.includes("hooks.slack") ? res(200, "ok") : res(204)));
    vi.stubGlobal("fetch", fetchMock);
    const a = await add("discord", { url: DISCORD });
    const b = await add("slack", { url: SLACK });
    await add("ntfy", { server: "https://ntfy.sh", topic: "off" }, { enabled: 0 });
    expect((await post({ title: "Build 42 failed", message: "tests/auth", status: "failed" })).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const discordBody = JSON.parse((fetchMock.mock.calls.find((c) => String(c[0]).includes("discord")) as unknown as [string, RequestInit])[1].body as string);
    expect(discordBody.embeds[0].title).toBe("Build 42 failed");
    expect(row(a).last_status).toBe("ok");
    expect(row(b).last_status).toBe("ok");
  });

  it("rules decide per destination", async () => {
    const { add, post } = await setup();
    const f = vi.fn(async () => res(204));
    vi.stubGlobal("fetch", f);
    await add("discord", { url: DISCORD }, { rules: [{ field: "status", op: "is", value: "error" }] });
    await post({ title: "fine", status: "ok" });
    expect(f).not.toHaveBeenCalled();
    await post({ title: "bad", status: "error" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("spam, filtered and unauthorised requests never notify", async () => {
    const { add, post } = await setup({ filters: { requiredFields: ["must"] } });
    const f = vi.fn(async () => res(204));
    vi.stubGlobal("fetch", f);
    await add("discord", { url: DISCORD });
    expect((await post({ title: "no required field" })).status).toBe(422);
    expect((await post({ title: "x" }, {})).status).toBe(401);
    expect(f).not.toHaveBeenCalled();
  });

  it("a failing destination is recorded, doesn't change the sender's answer, and doesn't stop the others", async () => {
    const { add, post, row } = await setup();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("discord") ? res(400, '{"message":"Invalid Webhook Token"}') : res(200, "ok"))));
    const bad = await add("discord", { url: DISCORD });
    const good = await add("slack", { url: SLACK });
    const r = await post({ title: "hi" });
    expect(r.status).toBe(200);
    expect(row(bad)).toMatchObject({ last_status: "failed", last_error: expect.stringContaining("Invalid Webhook Token") });
    expect(row(good).last_status).toBe("ok");
  });

  it("only writes the result when it changes", async () => {
    const { add, post, raw } = await setup();
    vi.stubGlobal("fetch", vi.fn(async () => res(204)));
    const id = await add("discord", { url: DISCORD });
    await post({ title: "1" });
    const first = (raw.prepare("SELECT last_at FROM destinations WHERE id = ?").get(id) as { last_at: number }).last_at;
    await new Promise((r) => setTimeout(r, 5));
    await post({ title: "2" });
    expect((raw.prepare("SELECT last_at FROM destinations WHERE id = ?").get(id) as { last_at: number }).last_at).toBe(first);
  });

  it("an unreadable saved config fails that destination only, and isn't retried", async () => {
    const { add, post, raw, row } = await setup();
    const f = vi.fn(async () => res(204));
    vi.stubGlobal("fetch", f);
    const id = await add("discord", { url: DISCORD });
    await add("discord", { url: DISCORD });
    raw.prepare("UPDATE destinations SET config = 'garbage' WHERE id = ?").run(id);
    await post({ title: "x" });
    expect(f).toHaveBeenCalledTimes(1);
    expect(row(id).last_error).toMatch(/can't be read/);
    expect(raw.prepare("SELECT state, attempts, next_attempt_at FROM relay_jobs WHERE relay_id = ?").get(id)).toMatchObject({ state: "failed", attempts: 1, next_attempt_at: null });
  });
});
