import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addAddress, addDomain, checkDns, classifyFailure, cloudflareConfigured, listAddresses, listDomains, recheckDomain, removeAddress, removeDomain, SetupError, testAddressDelivery, testDomain, testedDomains, untestedAddresses } from "../worker/sender-setup";
import { bustCaches } from "../worker/cf-api";
import { migrate } from "../worker/schema";
import { scopedEnv } from "../worker/tenant";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

/** DNS, as DNS-over-HTTPS answers it: TXT records by name. A name that isn't listed has none; `down` makes every lookup fail. */
let dns: Record<string, string[]>;
/** Name servers by name; a name that isn't listed has none (a subdomain answers nothing, and its parent does). */
let ns: Record<string, string[]>;
let down: boolean;
let asked: string[];
beforeEach(() => {
  bustCaches();
  dns = {};
  ns = {};
  down = false;
  asked = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const u = new URL(String(input));
    asked.push(u.searchParams.get("name") ?? u.href);
    if (down) return new Response("no", { status: 503 });
    const name = u.searchParams.get("name") ?? "";
    if (u.searchParams.get("type") === "NS") return Response.json({ Status: 0, Answer: (ns[name] ?? []).map((data) => ({ type: 2, data })) });
    return Response.json({ Status: 0, Answer: (dns[name] ?? []).map((data) => ({ type: 16, data: `"${data}"` })) });
  });
});
afterEach(() => vi.unstubAllGlobals());

/** The Worker's `send_email` binding: what it is given, and what it says (a Cloudflare error code, or nothing). */
let sent: { to: string[]; from: { email: string; name: string } | string }[];
let refuse: string | null;
async function env(extra: Partial<Env> = {}): Promise<Env> {
  const { d1 } = sqliteD1();
  await migrate(d1);
  sent = [];
  refuse = null;
  const EMAIL = { send: async (m: { to: string[]; from: { email: string; name: string } | string }) => {
    sent.push(m);
    if (refuse) throw Object.assign(new Error(`Cloudflare said ${refuse}`), { code: refuse });
    return { messageId: "m-1" };
  } };
  return { DB: d1, EMAIL, ...extra } as unknown as Env;
}

const GOOD = { "example.com": ["v=spf1 include:_spf.mx.cloudflare.net ~all"], "cf2024-1._domainkey.example.com": ["v=DKIM1; h=sha256; k=rsa; p=MIIB"] };

describe("looking at a domain's DNS", () => {
  it("is ready once SPF and DKIM are there, with or without DMARC", async () => {
    dns = { ...GOOD };
    const r = await checkDns("example.com");
    expect(r.state).toBe("ready");
    expect(r.records.map((x) => `${x.record}:${x.status}:${x.required}`)).toEqual(["SPF:ok:true", "DKIM:ok:true", "DMARC:missing:false"]);
  });

  it("is pending when a record is missing, and says which", async () => {
    dns = { "example.com": ["v=spf1 include:_spf.mx.cloudflare.net ~all"] };
    const r = await checkDns("example.com");
    expect(r.state).toBe("pending");
    expect(r.records.find((x) => x.record === "DKIM")).toMatchObject({ status: "missing", name: "cf2024-1._domainkey.example.com" });
  });

  it("calls an SPF record without Cloudflare's include wrong, and shows what was found", async () => {
    dns = { ...GOOD, "example.com": ["v=spf1 include:_spf.google.com ~all"] };
    const r = await checkDns("example.com");
    expect(r.state).toBe("pending");
    expect(r.records[0]).toMatchObject({ record: "SPF", status: "wrong", found: "v=spf1 include:_spf.google.com ~all" });
  });

  it("reads a TXT record that DNS split into pieces", async () => {
    dns = { ...GOOD, "example.com": ["v=spf1 include:_spf.mx.cloud\" \"flare.net ~all"] };
    expect((await checkDns("example.com")).state).toBe("ready");
  });

  it("says unknown, rather than pending, when DNS can't be asked", async () => {
    down = true;
    expect((await checkDns("example.com")).state).toBe("unknown");
  });
});

describe("the domains written down", () => {
  it("adds a domain, checks its DNS, and lists it", async () => {
    const e = await env();
    dns = { ...GOOD };
    const d = await addDomain(e, "  Example.COM ");
    expect(d).toMatchObject({ name: "example.com", source: "added", enabled: true, dns: { state: "ready" } });
    expect((await listDomains(e)).domains.map((x) => x.name)).toEqual(["example.com"]);
    expect(await cloudflareConfigured(e)).toBe(true);
  });

  it("still adds a domain whose DNS isn't there yet: it waits, and sending says what is wrong", async () => {
    const e = await env();
    const d = await addDomain(e, "new.example.org");
    expect(d).toMatchObject({ enabled: false, dns: { state: "pending" } });
  });

  it("looks at DNS again on request", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    expect((await listDomains(e)).domains[0].enabled).toBe(false);
    dns = { ...GOOD };
    expect(await recheckDomain(e, "example.com")).toMatchObject({ enabled: true });
    expect((await listDomains(e)).domains[0].enabled).toBe(true);
    await expect(recheckDomain(e, "nope.com")).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses what isn't a domain, and what is already listed", async () => {
    const e = await env();
    for (const bad of ["", "localhost", "not a domain", "a..b.com", "-x.com", "http://x.com", "x.c"]) {
      await expect(addDomain(e, bad), bad).rejects.toMatchObject({ code: "invalid_domain" });
    }
    await addDomain(e, "example.com");
    await expect(addDomain(e, "EXAMPLE.com")).rejects.toMatchObject({ code: "domain_exists" });
    expect(asked.filter((n) => n === "example.com")).toHaveLength(1); // the duplicate was refused before any lookup
  });

  it("removes a domain", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    await removeDomain(e, "Example.com");
    expect((await listDomains(e)).domains).toEqual([]);
    expect(await cloudflareConfigured(e)).toBe(false);
  });

  it("never asks Cloudflare who owns the domain: that is left to the send", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    expect(asked.every((n) => /example\.com$/.test(n))).toBe(true);
  });
});

describe("the addresses written down", () => {
  it("lists them as not checked, and adds each once", async () => {
    const e = await env();
    await addAddress(e, "me@gmail.com");
    await addAddress(e, "me@gmail.com");
    expect(await listAddresses(e)).toEqual([expect.objectContaining({ email: "me@gmail.com", verified: null, source: "added" })]);
    expect(asked).toEqual([]); // nothing looked up
  });

  it("removes an address", async () => {
    const e = await env();
    await addAddress(e, "me@gmail.com");
    await removeAddress(e, "ME@gmail.com");
    expect(await listAddresses(e)).toEqual([]);
  });

  it("keeps each account's own lists apart", async () => {
    const base = await env();
    const alice = { ...base, TENANT: "alice" } as Env, bob = { ...base, TENANT: "bob" } as Env;
    await addAddress(alice, "alice@gmail.com");
    expect(await listAddresses(bob)).toEqual([]);
    expect((await listAddresses(alice)).map((a) => a.email)).toEqual(["alice@gmail.com"]);
  });
});

describe("with a linked account", () => {
  const ACCOUNT = "a".repeat(32);
  /** An account's env, as the dashboard runs it: sending goes through the linked account's REST API, not the Worker's binding. */
  async function linked(id = "alice", state: "connected" | "none" = "connected") {
    const base = await env({ EXTENSION: { cloudflare: { available: () => true, state: async () => state, token: async () => "oauth-token-1234567890", disconnect: async () => {} } } } as unknown as Partial<Env>);
    return scopedEnv(base, id);
  }
  const cloudflare = () =>
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const page = (result: unknown) => Response.json({ success: true, result, result_info: { page: 1, total_pages: 1 } });
      if (u.pathname === "/client/v4/zones") return page([{ id: "z1", name: "example.com", account: { id: ACCOUNT, name: "A" } }, { id: "z2", name: "other.org", account: { id: ACCOUNT, name: "A" } }]);
      if (u.pathname.endsWith("/email/sending/send")) {
        const from = (JSON.parse(String(init?.body)) as { from: { address: string } }).from.address;
        return from.endsWith("@other.org")
          ? Response.json({ success: false, errors: [{ code: 10204, message: "Sender domain is not configured for Email Sending" }] }, { status: 403 })
          : Response.json({ success: true, result: { message_id: "cf-1", delivered: ["x"] } });
      }
      if (u.pathname.endsWith("/zones/z1/email/sending/subdomains")) return page([{ name: "example.com", enabled: true }]);
      if (u.pathname.endsWith("/email/sending/subdomains")) return page([]);
      if (u.pathname.endsWith("/email/routing/addresses")) return page([{ id: "d1", email: "me@gmail.com", verified: "2026-01-01" }, { id: "d2", email: "wait@gmail.com", verified: null }]);
      return Response.json({ success: false, errors: [{ code: 1, message: "no route" }] }, { status: 404 });
    });

  it("lists every domain in the account, onboarded or not, and they can't be written down here", async () => {
    cloudflare();
    const e = await linked();
    expect((await listDomains(e)).domains).toEqual([
      { name: "example.com", zone: "example.com", source: "cloudflare", enabled: true, test: { status: "pending", at: null } },
      { name: "other.org", zone: "other.org", source: "cloudflare", enabled: false, test: { status: "pending", at: null } },
    ]);
    await expect(addDomain(e, "other.com")).rejects.toMatchObject({ code: "managed_in_cloudflare", status: 409 });
  });

  it("a domain that isn't set up for Email Sending fails its test with where to fix it, and the others still pass", async () => {
    cloudflare();
    const e = await linked();
    const r = await testDomain(e, "other.org", "me@gmail.com");
    expect(r).toMatchObject({ tested: false, failure: { kind: "not_onboarded", link: "onboard" } });
    expect(r.failure!.message).toMatch(/isn't set up for Email Sending in your Cloudflare account/);
    expect((await listDomains(e)).domains.map((d) => `${d.name}:${d.test.status}`)).toEqual(["example.com:pending", "other.org:pending"]);
    expect((await listDomains(e)).domains[1].test.failure).toMatchObject({ kind: "not_onboarded" });
    expect(await testDomain(e, "example.com", "me@gmail.com")).toEqual({ tested: true });
  });

  it("shows the account's verified addresses, then the ones written down", async () => {
    cloudflare();
    const e = await linked();
    await addAddress(e, "extra@gmail.com");
    await addAddress(e, "wait@gmail.com"); // already known to Cloudflare: listed once, as Cloudflare has it
    expect((await listAddresses(e)).map((a) => `${a.email}:${a.verified}:${a.source}`)).toEqual([
      "me@gmail.com:true:cloudflare", "wait@gmail.com:false:cloudflare", "extra@gmail.com:null:added",
    ]);
  });

  it("shows nothing, and asks nothing of Cloudflare, until the account is linked", async () => {
    const f = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", f);
    const e = await linked("alice", "none");
    expect(await cloudflareConfigured(e)).toBe(false);
    expect((await listDomains(e)).domains).toEqual([]);
    expect(await listAddresses(e)).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("sending a test", () => {
  const CF = ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"];

  it("sends from the domain to the address, and when it goes through both are tested", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    expect((await listDomains(e)).domains[0].test).toEqual({ status: "pending", at: null });
    expect(await testDomain(e, "Example.com", "Me@Gmail.com")).toEqual({ tested: true });
    expect(sent).toEqual([expect.objectContaining({ to: ["me@gmail.com"], from: { email: "postsink@example.com", name: "PostSink" } })]);
    expect((await listDomains(e)).domains[0].test.status).toBe("tested");
    expect(await listAddresses(e)).toEqual([expect.objectContaining({ email: "me@gmail.com", test: expect.objectContaining({ status: "tested" }) })]); // added for the test
    expect(await testedDomains(e)).toEqual(["example.com"]);
    expect(await untestedAddresses(e, ["me@gmail.com", "other@gmail.com"])).toEqual(["other@gmail.com"]);
  });

  it("tests another address from a domain that works, and won't without one", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    await addAddress(e, "second@gmail.com");
    await expect(testAddressDelivery(e, "second@gmail.com")).rejects.toMatchObject({ code: "no_tested_domain", status: 409 });
    expect(sent).toHaveLength(0);
    await testDomain(e, "example.com", "me@gmail.com");
    expect(await testAddressDelivery(e, "second@gmail.com")).toEqual({ tested: true });
    expect(sent.at(-1)).toMatchObject({ to: ["second@gmail.com"], from: { email: "postsink@example.com" } });
    expect((await listAddresses(e)).map((a) => `${a.email}:${a.test.status}`)).toEqual(["second@gmail.com:tested", "me@gmail.com:tested"]);
    await expect(testAddressDelivery(e, "nobody@gmail.com")).rejects.toMatchObject({ code: "not_found" });
  });

  it("an unverified address on Workers Free is the address's problem, with a link to verify it", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    refuse = "E_RECIPIENT_PLAN_RESTRICTED";
    const r = await testDomain(e, "example.com", "me@gmail.com");
    expect(r).toMatchObject({ tested: false, failure: { kind: "email_unverified", link: "verify_email" } });
    expect(r.failure!.message).toMatch(/me@gmail.com isn't a verified address/);
    expect((await listDomains(e)).domains[0].test.status).toBe("pending");
    expect((await listAddresses(e))[0].test).toMatchObject({ status: "pending", failure: { kind: "email_unverified" } });
    refuse = null; // verified in Cloudflare since: the next test settles it
    expect(await testAddressDelivery(e, "me@gmail.com").catch((x) => x.code)).toBe("no_tested_domain");
    expect(await testDomain(e, "example.com", "me@gmail.com")).toEqual({ tested: true });
    expect((await listAddresses(e))[0].test).toMatchObject({ status: "tested" });
  });

  it("a domain that isn't on Cloudflare's name servers isn't yours: not owned, with nothing to onboard", async () => {
    const e = await env();
    await addDomain(e, "notmine.org");
    ns = { "notmine.org": ["ns1.someregistrar.net"] };
    refuse = "E_SENDER_DOMAIN_NOT_AVAILABLE";
    const r = await testDomain(e, "notmine.org", "me@gmail.com");
    expect(r).toMatchObject({ tested: false, failure: { kind: "not_owned", link: null } });
    expect(r.failure!.message).toMatch(/isn't on Cloudflare/);
    expect((await listDomains(e)).domains[0].test).toMatchObject({ status: "pending", failure: { kind: "not_owned" } });
  });

  it("a domain on Cloudflare that it refuses is not onboarded, with a link to Email Sending", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    ns = { "example.com": CF };
    refuse = "E_SENDER_DOMAIN_NOT_AVAILABLE";
    const r = await testDomain(e, "example.com", "me@gmail.com");
    expect(r).toMatchObject({ tested: false, failure: { kind: "not_onboarded", link: "onboard" } });
    expect(r.failure!.message).toMatch(/different Cloudflare account/);
    expect((await listAddresses(e))[0].test.status).toBe("pending"); // the address wasn't at fault
  });

  it("finds a subdomain's name servers on the domain above it", async () => {
    const e = await env();
    await addDomain(e, "mail.shop.example.com");
    ns = { "example.com": CF }; // nothing at mail.shop.example.com or shop.example.com
    refuse = "E_SENDER_DOMAIN_NOT_CONFIGURED";
    expect((await testDomain(e, "mail.shop.example.com", "me@gmail.com")).failure).toMatchObject({ kind: "not_onboarded", link: "onboard" });
    ns = {};
    expect((await testDomain(e, "mail.shop.example.com", "me@gmail.com")).failure).toMatchObject({ kind: "not_owned" });
  });

  it("when DNS can't be asked it says not onboarded rather than guessing it isn't yours", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    down = true;
    refuse = "E_SENDER_DOMAIN_NOT_AVAILABLE";
    expect((await testDomain(e, "example.com", "me@gmail.com")).failure).toMatchObject({ kind: "not_onboarded" });
  });

  it("says when onboarding isn't finished, and passes other errors on as they are", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    refuse = "E_EMAIL_SENDING_NOT_READY";
    expect((await testDomain(e, "example.com", "me@gmail.com")).failure).toMatchObject({ kind: "not_ready", link: "onboard" });
    refuse = "E_DAILY_LIMIT_EXCEEDED";
    expect((await testDomain(e, "example.com", "me@gmail.com")).failure).toMatchObject({ kind: "limit" });
    refuse = "E_SOMETHING_NEW";
    expect((await testDomain(e, "example.com", "me@gmail.com")).failure).toMatchObject({ kind: "other", message: "Cloudflare said E_SOMETHING_NEW" });
  });

  it("with a linked account the domain is already the account's, so a refusal is only ever not onboarded", async () => {
    const e = await env({ TENANT: "alice" } as Partial<Env>);
    expect(await classifyFailure(e, "E_SENDER_DOMAIN_NOT_AVAILABLE", "x", "example.com", "me@gmail.com")).toMatchObject({ kind: "not_onboarded", link: "onboard" });
    expect(asked).toEqual([]); // no name-server lookup
  });

  it("refuses to test what isn't listed or an address that isn't one", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    await expect(testDomain(e, "other.com", "me@gmail.com")).rejects.toMatchObject({ code: "not_found" });
    await expect(testDomain(e, "example.com", "not an address")).rejects.toMatchObject({ code: "invalid_email" });
    expect(sent).toHaveLength(0);
  });

  it("forgets a test when the domain or address is removed", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    await testDomain(e, "example.com", "me@gmail.com");
    await removeDomain(e, "example.com");
    await removeAddress(e, "me@gmail.com");
    await addDomain(e, "example.com");
    await addAddress(e, "me@gmail.com");
    expect((await listDomains(e)).domains[0].test.status).toBe("pending");
    expect((await listAddresses(e))[0].test.status).toBe("pending");
  });
});

it("SetupError carries what the dashboard needs", () => {
  const e = new SetupError("x", "msg", 409, "domain");
  expect([e.code, e.message, e.status, e.field]).toEqual(["x", "msg", 409, "domain"]);
});
