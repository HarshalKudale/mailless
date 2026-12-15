import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addAddress, addDomain, checkDns, cloudflareConfigured, listAddresses, listDomains, recheckDomain, removeAddress, removeDomain, SetupError } from "../worker/sender-setup";
import { bustCaches } from "../worker/cf-api";
import { migrate } from "../worker/schema";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

/** DNS, as DNS-over-HTTPS answers it: TXT records by name. A name that isn't listed has none; `down` makes every lookup fail. */
let dns: Record<string, string[]>;
let down: boolean;
let asked: string[];
beforeEach(() => {
  bustCaches();
  dns = {};
  down = false;
  asked = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const u = new URL(String(input));
    asked.push(u.searchParams.get("name") ?? u.href);
    if (down) return new Response("no", { status: 503 });
    const records = dns[u.searchParams.get("name") ?? ""] ?? [];
    return Response.json({ Status: 0, Answer: records.map((data) => ({ type: 16, data: `"${data}"` })) });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function env(extra: Partial<Env> = {}): Promise<Env> {
  const { d1 } = sqliteD1();
  await migrate(d1);
  return { DB: d1, ...extra } as unknown as Env;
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
  function linked(id = "alice", state: "connected" | "none" = "connected") {
    return env({ TENANT: id, EXTENSION: { cloudflare: { available: () => true, state: async () => state, token: async () => "oauth-token-1234567890", disconnect: async () => {} } } } as unknown as Partial<Env>);
  }
  const cloudflare = () =>
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const u = new URL(String(input));
      const page = (result: unknown) => Response.json({ success: true, result, result_info: { page: 1, total_pages: 1 } });
      if (u.pathname === "/client/v4/zones") return page([{ id: "z1", name: "example.com", account: { id: ACCOUNT, name: "A" } }]);
      if (u.pathname.endsWith("/email/sending/subdomains")) return page([{ name: "example.com", enabled: true }]);
      if (u.pathname.endsWith("/email/routing/addresses")) return page([{ id: "d1", email: "me@gmail.com", verified: "2026-01-01" }, { id: "d2", email: "wait@gmail.com", verified: null }]);
      return Response.json({ success: false, errors: [{ code: 1, message: "no route" }] }, { status: 404 });
    });

  it("reads the domains from the account, and they can't be written down here", async () => {
    cloudflare();
    const e = await linked();
    expect((await listDomains(e)).domains).toEqual([{ name: "example.com", zone: "example.com", source: "cloudflare", enabled: true }]);
    await expect(addDomain(e, "other.com")).rejects.toMatchObject({ code: "managed_in_cloudflare", status: 409 });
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

it("SetupError carries what the dashboard needs", () => {
  const e = new SetupError("x", "msg", 409, "domain");
  expect([e.code, e.message, e.status, e.field]).toEqual(["x", "msg", 409, "domain"]);
});
