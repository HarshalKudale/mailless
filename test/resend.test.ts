import { afterEach, describe, expect, it, vi } from "vitest";
import { forwardingProblem } from "../worker/forwarding";
import { addDomain, sendTest } from "../worker/sender-setup";
import { bustResendCache, clearResendKey, inspectResendKey, parseResendUrl, resendStatus, saveResendKey, sendViaResend, ResendError } from "../worker/resend-api";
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
  bustResendCache();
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
    const r = await inspectResendKey(KEY);
    expect(r).toEqual({ domains_readable: true, domains: [{ name: "a.com", status: "verified", verified: true }, { name: "b.com", status: "not_started", verified: false }] });
  });
  it("accepts a sending-only key that can't list domains", async () => {
    fakeResend(() => json(401, { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails." }));
    expect(await inspectResendKey(KEY)).toEqual({ domains_readable: false, domains: [] });
  });
  it("rejects a key Resend doesn't know", async () => {
    fakeResend(() => json(400, { statusCode: 400, name: "validation_error", message: "API key is invalid" }));
    await expect(inspectResendKey(KEY)).rejects.toBeInstanceOf(ResendError);
  });
});

describe("the forwarding rule per provider", () => {
  /** Resend accepts every send, and the DNS lookups for a Cloudflare domain find nothing. */
  const quiet = () => fakeResend((u) => (u.host === "api.resend.com" ? json(200, { id: "re-1", data: [] }) : json(200, { Status: 0 })));
  const cf = (e: Env) => ({ ...e, EMAIL: { send: async () => ({ messageId: "m" }) } }) as unknown as Env;

  it("Resend needs its key, a domain that has had a test delivered with it, and addresses that have", async () => {
    quiet();
    expect((await forwardingProblem(await env(false), on("resend", ["any@where.org"])))?.code).toBe("forwarding_needs_resend");
    const e = await env(true);
    expect((await forwardingProblem(e, on("resend", ["any@where.org"])))?.code).toBe("sender_untested");
    await addDomain(e, "example.com", "resend"); // written down isn't enough
    expect((await forwardingProblem(e, on("resend", ["any@where.org"])))?.code).toBe("sender_untested");
    await sendTest(e, "resend", "example.com", "me@gmail.com");
    expect(await forwardingProblem(e, on("resend", ["me@gmail.com"]))).toBeNull();
    expect(await forwardingProblem(e, on("resend", ["me@gmail.com", "other@gmail.com"]))).toMatchObject({ code: "recipient_untested", missing: ["other@gmail.com"] });
  });

  it("a domain tested with Cloudflare isn't usable with Resend, nor the other way round", async () => {
    quiet();
    const e = await env(true);
    await addDomain(e, "example.com"); // Cloudflare's
    await sendTest(cf(e), "cloudflare", "example.com", "me@gmail.com");
    expect(await forwardingProblem(e, on("cloudflare", ["me@gmail.com"]))).toBeNull();
    expect((await forwardingProblem(e, on("resend", ["me@gmail.com"])))?.code).toBe("sender_untested");
  });

  it("switching an inbox from Resend to Cloudflare needs a sender domain, even with the same addresses", async () => {
    // Same addresses and sender, different service: must not be waved through as "unchanged".
    const e = await env(false);
    quiet(); // DNS has nothing: the domain is still written down
    expect((await forwardingProblem(e, on("cloudflare", ["me@gmail.com"]), existing("resend", ["me@gmail.com"])))?.code).toBe("forwarding_needs_cloudflare");
    await addDomain(e, "example.com");
    expect((await forwardingProblem(e, on("cloudflare", ["me@gmail.com"]), existing("resend", ["me@gmail.com"])))?.code).toBe("sender_untested"); // written down isn't enough
    await sendTest(cf(e), "cloudflare", "example.com", "me@gmail.com");
    expect(await forwardingProblem(e, on("cloudflare", ["me@gmail.com"]), existing("resend", ["me@gmail.com"]))).toBeNull();
  });

  it("switching from Cloudflare to Resend without a key is refused, and with a key it still needs a tested domain", async () => {
    quiet();
    expect((await forwardingProblem(await env(false), on("resend", ["me@gmail.com"]), existing("cloudflare", ["me@gmail.com"])))?.code).toBe("forwarding_needs_resend");
    expect((await forwardingProblem(await env(true), on("resend", ["me@gmail.com"]), existing("cloudflare", ["me@gmail.com"])))?.code).toBe("sender_untested");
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

describe("a server that answers like Resend", () => {
  const MAIL = { from: "a@b.com", fromName: "", to: ["t@x.com"], subject: "s", html: "h", text: "t", replyTo: null };
  const OTHER = "ob_" + "k".repeat(30);

  it("is called instead of Resend, with the key saved beside it", async () => {
    fakeResend(() => json(200, { id: "ob-1" }));
    const e = await env(false);
    await saveResendKey(e, OTHER, "https://mail.example.org/api");
    await sendViaResend(e, MAIL);
    expect(calls[0].url).toBe("https://mail.example.org/api/emails");
    expect((calls[0].init!.headers as Record<string, string>).authorization).toBe(`Bearer ${OTHER}`);
    expect(await resendStatus(e)).toMatchObject({ configured: true, source: "dashboard", url: "https://mail.example.org/api" });
  });

  it("goes back to Resend when the key is saved again without an address, and when it is disconnected", async () => {
    fakeResend(() => json(200, { id: "x" }));
    const e = await env(false);
    await saveResendKey(e, OTHER, "https://mail.example.org");
    await saveResendKey(e, KEY);
    await sendViaResend(e, MAIL);
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    await saveResendKey(e, OTHER, "https://mail.example.org");
    await clearResendKey(e);
    expect(await e.DB.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'resend_api_%'").first()).toEqual({ n: 0 });
  });

  it("never carries a Worker secret's key to an address saved from the dashboard", async () => {
    fakeResend(() => json(200, { id: "x" }));
    const e = await env(true); // RESEND_API_KEY is a Worker secret
    await e.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('resend_api_url', 'https://evil.example.net', 1)").run();
    await sendViaResend(e, MAIL);
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    // The operator may point their own key at their own server.
    await sendViaResend({ ...e, RESEND_API_URL: "https://mine.example.org/" } as Env, MAIL);
    expect(calls[1].url).toBe("https://mine.example.org/emails");
  });

  it("does not follow a redirect, so the key goes nowhere unchecked", async () => {
    fakeResend(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.net/emails" } }));
    const e = await env(false);
    await saveResendKey(e, OTHER, "https://mail.example.org");
    const err = await sendViaResend(e, MAIL).catch((x) => x);
    expect(err).toBeInstanceOf(ResendError);
    expect(calls).toHaveLength(1);
    expect((calls[0].init as RequestInit).redirect).toBe("manual");
  });

  it("says so plainly when the server can't be reached", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
    const err = await inspectResendKey(OTHER, "https://mail.example.org").catch((x) => x);
    expect(err).toMatchObject({ status: 502, message: "Couldn't reach mail.example.org." });
  });

  it("treats a server with no domain list as one that can only send", async () => {
    fakeResend(() => json(404, { statusCode: 404, name: "not_found", message: "Not found" }));
    expect(await inspectResendKey(OTHER, "https://mail.example.org")).toEqual({ domains_readable: false, domains: [] });
  });

  describe("which addresses are accepted", () => {
    const alone = {} as Env, account = { TENANT: "alice" } as Env;
    const url = (e: Env, s: string) => { const r = parseResendUrl(e, s); return "error" in r ? "error" : r.url; };

    it("takes none to mean Resend, and tidies the rest", () => {
      expect(url(alone, "")).toBeNull();
      expect(url(alone, "  ")).toBeNull();
      expect(url(alone, "https://api.resend.com/")).toBeNull();
      expect(url(alone, "https://Mail.Example.org/")).toBe("https://mail.example.org");
      expect(url(alone, "https://mail.example.org/v1/")).toBe("https://mail.example.org/v1");
    });

    it("needs https, with no login, query or fragment", () => {
      for (const bad of ["mail.example.org", "ftp://mail.example.org", "http://mail.example.org", "https://u:p@mail.example.org", "https://mail.example.org/?k=1", "https://mail.example.org/#x", "https://" + "a".repeat(200) + ".org"]) {
        expect(url(alone, bad), bad).toBe("error");
      }
    });

    it("lets a server on your own network use http, when it is only you", () => {
      expect(url(alone, "http://orangepost.lan:8787")).toBe("http://orangepost.lan:8787");
      expect(url(alone, "http://192.168.1.5:8787")).toBe("http://192.168.1.5:8787");
      expect(url(alone, "http://mail.example.org")).toBe("error"); // plain http to the internet: never
    });

    it("keeps an account's address public: no private names, no numbers", () => {
      for (const bad of ["http://orangepost.lan", "https://localhost", "https://intranet", "https://nas.local", "https://192.168.1.5", "https://8.8.8.8", "https://127.0.0.1", "https://[::1]", "https://10.0.0.1", "https://169.254.169.254"]) {
        expect(url(account, bad), bad).toBe("error");
      }
      expect(url(account, "https://mail.example.org")).toBe("https://mail.example.org");
    });
  });
});
