import { afterEach, describe, expect, it, vi } from "vitest";
import { forwardingProblem } from "../worker/forwarding";
import { bustCaches } from "../worker/cf-api";
import { bustResendCache, inspectResendKey, saveResendKey, sendViaResend, ResendError } from "../worker/resend-api";
import { parseInboxInput, type InternalInbox } from "../worker/inboxes";
import { migrate } from "../worker/schema";
import { sendMail } from "../worker/mail";
import { subjectFor } from "../worker/mail";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

const KEY = "re_" + "k".repeat(30);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
let calls: { url: string; init?: RequestInit }[];

function fakeResend(handler: (url: URL, init?: RequestInit) => Response) {
  calls = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return handler(new URL(String(input)), init);
  });
}
async function env(withKey: boolean): Promise<Env> {
  const { d1 } = sqliteD1();
  await migrate(d1);
  bustResendCache(); bustCaches();
  return { DB: d1, ...(withKey ? { RESEND_API_KEY: KEY } : {}) } as unknown as Env;
}
afterEach(() => vi.unstubAllGlobals());

const on = (provider: string, to: string[]) => parseInboxInput({ name: "Alerts", mode: "server", forward_enabled: true, forward_provider: provider, forward_to: to, sender_email: "bot@example.com" });
const existing = (provider: string, to: string[]) => ({ ...on(provider, to), id: "i1" }) as unknown as InternalInbox;

describe("sending through Resend", () => {
  it("posts what Resend documents: Bearer key, from as 'Name <addr>', to list, reply_to", async () => {
    fakeResend(() => json(200, { id: "re-1" }));
    const out = await sendMail(await env(true), {
      provider: "resend", from: "bot@example.com", fromName: "My Bot", to: ["a@x.com", "b@y.com"],
      composed: { subject: "Hi", html: "<b>x</b>", text: "x", replyTo: "visitor@z.com" },
    });
    expect(out.messageId).toBe("re-1");
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    expect((calls[0].init!.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(calls[0].init!.body))).toEqual({ from: "My Bot <bot@example.com>", to: ["a@x.com", "b@y.com"], subject: "Hi", html: "<b>x</b>", text: "x", reply_to: "visitor@z.com" });
  });

  it("maps an unverified sending domain to a code with a hint", async () => {
    fakeResend(() => json(403, { statusCode: 403, name: "validation_error", message: "The example.com domain is not verified. Please, add and verify your domain." }));
    const e = await sendViaResend(await env(true), { from: "a@example.com", fromName: "", to: ["t@x.com"], subject: "s", html: "h", text: "t", replyTo: null }).catch((x) => x);
    expect(e).toBeInstanceOf(ResendError);
    expect(e.code).toBe("E_RESEND_DOMAIN_NOT_VERIFIED");
  });

  it("never reaches Resend without a key", async () => {
    fakeResend(() => json(200, { id: "x" }));
    const e = await sendViaResend(await env(false), { from: "a@b.com", fromName: "", to: ["t@x.com"], subject: "s", html: "h", text: "t", replyTo: null }).catch((x) => x);
    expect(e.code).toBe("E_RESEND_BAD_KEY");
    expect(calls).toHaveLength(0);
  });

  it("stores a dashboard key encrypted and uses it", async () => {
    fakeResend(() => json(200, { id: "re-2" }));
    const e = await env(false);
    await saveResendKey(e, KEY);
    const stored = await e.DB.prepare("SELECT value FROM settings WHERE key = 'resend_api_key'").first<{ value: string }>();
    expect(stored!.value).not.toContain(KEY);
    await sendViaResend(e, { from: "a@b.com", fromName: "", to: ["t@x.com"], subject: "s", html: "h", text: "t", replyTo: null });
    expect((calls[0].init!.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("checking a key", () => {
  it("lists the account's domains and marks which are verified", async () => {
    fakeResend(() => json(200, { object: "list", data: [{ name: "a.com", status: "verified" }, { name: "b.com", status: "not_started" }] }));
    const r = await inspectResendKey(await env(false), KEY);
    expect(r).toEqual({ domains_readable: true, domains: [{ name: "a.com", status: "verified", verified: true }, { name: "b.com", status: "not_started", verified: false }] });
  });
  it("accepts a sending-only key that can't list domains", async () => {
    fakeResend(() => json(401, { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails." }));
    expect(await inspectResendKey(await env(false), KEY)).toEqual({ domains_readable: false, domains: [] });
  });
  it("rejects a key Resend doesn't know", async () => {
    fakeResend(() => json(400, { statusCode: 400, name: "validation_error", message: "API key is invalid" }));
    await expect(inspectResendKey(await env(false), KEY)).rejects.toBeInstanceOf(ResendError);
  });
});

describe("the forwarding rule per provider", () => {
  it("Resend needs its key, and needs nothing from Cloudflare", async () => {
    fakeResend(() => json(200, {}));
    expect((await forwardingProblem(await env(false), on("resend", ["any@where.org"])))?.code).toBe("forwarding_needs_resend");
    expect(await forwardingProblem(await env(true), on("resend", ["any@where.org"]))).toBeNull();
    expect(calls).toHaveLength(0); // no Cloudflare lookups, no verification
  });

  it("switching an inbox from Resend to Cloudflare re-checks the same addresses", async () => {
    // Same addresses and sender, different service: must not be waved through as "unchanged".
    const e = { ...(await env(false)), CF_API_TOKEN: "test-token-123456" } as Env;
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/email/routing/addresses")) return json(200, { success: true, result: [], result_info: { page: 1, total_pages: 1 } });
      if (u.pathname === "/client/v4/zones") return json(200, { success: true, result: [{ id: "z", name: "example.com", account: { id: "a".repeat(32), name: "A" } }], result_info: { page: 1, total_pages: 1 } });
      return json(404, { success: false, errors: [{ code: 1, message: "no" }] });
    });
    const p = await forwardingProblem(e, on("cloudflare", ["me@gmail.com"]), existing("resend", ["me@gmail.com"]));
    expect(p?.code).toBe("unverified_recipient");
  });

  it("switching from Cloudflare to Resend without a key is refused, with a key it's allowed", async () => {
    expect((await forwardingProblem(await env(false), on("resend", ["me@gmail.com"]), existing("cloudflare", ["me@gmail.com"])))?.code).toBe("forwarding_needs_resend");
    expect(await forwardingProblem(await env(true), on("resend", ["me@gmail.com"]), existing("cloudflare", ["me@gmail.com"]))).toBeNull();
  });

  it("an unchanged Resend inbox saves even if the key is gone", async () => {
    expect(await forwardingProblem(await env(false), on("resend", ["me@gmail.com"]), existing("resend", ["me@gmail.com"]))).toBeNull();
  });
});

describe("webhook friendliness", () => {
  it("uses the payload's own title as the subject when the inbox has the default subject", () => {
    const inbox = parseInboxInput({ name: "Deploys", mode: "server" });
    expect(subjectFor(inbox, [["title", "Build 42 failed"], ["status", "failed"]])).toBe("[Deploys] Build 42 failed");
    expect(subjectFor({ ...inbox, subject_template: "Custom {{status}}" }, [["title", "x"], ["status", "ok"]])).toBe("Custom ok");
  });
});
