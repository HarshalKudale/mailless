import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainNotInAccountError, onboardSendingDomain, addDestination, bustCaches, clearToken, listDestinations, listSendingDomains, readWorkersPlan, resolveAccount, saveToken, tokenConfigured, tokenSource, tokenUnreadable, inspectToken, TokenCheckError } from "../worker/cf-api";
import type { Env } from "../worker/env";

const env = { CF_API_TOKEN: "test-token-123456", DB: fakeDb() } as unknown as Env;
const ok = (result: unknown, info?: object) =>
  new Response(JSON.stringify({ success: true, errors: [], result, result_info: info }), { status: 200 });

/** In-memory stand-in for the `settings` table queries cf-api makes. */
function fakeDb() {
  const rows = new Map<string, string>();
  return {
    rows,
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return stmt; },
        async first() {
          if (sql.includes("'instance_secret'")) return rows.has("instance_secret") ? { value: rows.get("instance_secret")! } : null;
          return sql.startsWith("SELECT") ? (rows.has(args[0] as string) ? { value: rows.get(args[0] as string)! } : null) : null;
        },
        async run() {
          if (sql.includes("'instance_secret'")) { if (!rows.has("instance_secret")) rows.set("instance_secret", args[0] as string); return {}; }
          if (sql.startsWith("INSERT")) rows.set(args[0] as string, args[1] as string);
          if (sql.startsWith("DELETE")) rows.delete(args[0] as string);
          return {};
        },
      };
      return stmt;
    },
  };
}

let calls: string[];
let authHeaders: string[];
function mockFetch(routes: Record<string, (url: URL, init?: RequestInit) => Response>) {
  calls = [];
  authHeaders = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    authHeaders.push(String((init?.headers as Record<string, string> | undefined)?.Authorization));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    for (const [prefix, h] of Object.entries(routes)) if (url.pathname.startsWith(prefix)) return h(url, init);
    return new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: "no route" }] }), { status: 404 });
  });
}

beforeEach(() => bustCaches());
afterEach(() => vi.unstubAllGlobals());

describe("cloudflare api client", () => {
  it("treats short/placeholder env tokens as not configured", async () => {
    expect(await tokenConfigured({ CF_API_TOKEN: "none", DB: fakeDb() } as unknown as Env)).toBe(false);
    expect(await tokenConfigured({ DB: fakeDb() } as unknown as Env)).toBe(false);
    expect(await tokenConfigured(env)).toBe(true);
    expect(await tokenSource(env)).toBe("env");
  });

  it("falls back to the token connected from the dashboard (D1), and env wins when both exist", async () => {
    const db = fakeDb();
    const e = { DB: db } as unknown as Env;
    expect(await tokenSource(e)).toBe(null);
    await saveToken(e, "dashboard-token-1234567890");
    expect(await tokenSource(e)).toBe("dashboard");
    mockFetch({
      "/client/v4/zones": () => ok([{ id: "z1", name: "a.com", account: { id: "acc1", name: "A" } }], { page: 1, total_pages: 1 }),
      "/client/v4/accounts/acc1/email/routing/addresses": () => ok([], { page: 1, total_pages: 1 }),
    });
    await listDestinations(e);
    expect(authHeaders.every((h) => h === "Bearer dashboard-token-1234567890")).toBe(true);
    expect(await tokenSource({ ...e, CF_API_TOKEN: "env-token-1234567890" } as Env)).toBe("env");
    await clearToken(e);
    expect(await tokenSource(e)).toBe(null);
  });

  const denied = () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 });
  const zones = () => ok([{ id: "z1", name: "a.com", account: { id: "acc1", name: "A" } }], { page: 1, total_pages: 1 });

  it("inspectToken reports what the token can see", async () => {
    const e = { DB: fakeDb() } as unknown as Env;
    mockFetch({
      "/client/v4/zones/z1/email/sending/subdomains": () => ok([]),
      "/client/v4/zones": zones,
      "/client/v4/accounts/acc1/email/routing/addresses": () => ok([{ id: "a1", email: "me@x.com", verified: "2026-01-01" }, { id: "a2", email: "p@x.com", verified: null }], { page: 1, total_pages: 1 }),
    });
    expect(await inspectToken(e, "candidate-token-1234567890")).toEqual({ account: { id: "acc1", name: "A" }, domains: 1, addresses: 2, verified: 1, sending_readable: true });
    expect(authHeaders.every((h) => h === "Bearer candidate-token-1234567890")).toBe(true);
    expect(await tokenSource(e)).toBe(null); // nothing saved, no cache left behind
  });

  it("inspectToken names the missing permission", async () => {
    const e = { DB: fakeDb() } as unknown as Env;
    mockFetch({ "/client/v4/zones": denied });
    await expect(inspectToken(e, "candidate-token-1234567890")).rejects.toMatchObject({ problem: "zone" });
    mockFetch({ "/client/v4/zones": zones, "/client/v4/accounts/acc1/email/routing/addresses": denied });
    await expect(inspectToken(e, "candidate-token-1234567890")).rejects.toMatchObject({ problem: "routing" });
    mockFetch({ "/client/v4/zones": () => ok([], { page: 1, total_pages: 1 }) });
    await expect(inspectToken(e, "candidate-token-1234567890")).rejects.toBeInstanceOf(TokenCheckError);
  });

  it("stores the token encrypted: the database never holds the plaintext", async () => {
    const db = fakeDb();
    const e = { DB: db } as unknown as Env;
    await saveToken(e, "dashboard-token-1234567890", "a".repeat(32));
    const stored = db.rows.get("cf_api_token")!;
    expect(stored.startsWith("v2:")).toBe(true);
    expect(stored).not.toContain("dashboard-token-1234567890");
    expect(JSON.stringify([...db.rows.values()])).not.toContain("dashboard-token-1234567890");
    bustCaches();
    expect(await tokenSource(e)).toBe("dashboard");
    mockFetch({ "/client/v4/zones": () => ok([], { page: 1, total_pages: 1 }) });
    await listDestinations(e).catch(() => {});
    expect(authHeaders).toContain("Bearer dashboard-token-1234567890");
  });

  it("the saved token doesn't depend on any password, so changing the dashboard password can't lose it", async () => {
    const db = fakeDb();
    await saveToken({ DB: db } as unknown as Env, "dashboard-token-1234567890");
    bustCaches();
    const later = { DB: db } as unknown as Env;
    expect(await tokenSource(later)).toBe("dashboard");
    expect(await tokenUnreadable(later)).toBe(false);
  });

  it("treats an old plaintext or tampered value as unreadable", async () => {
    const db = fakeDb();
    const e = { DB: db } as unknown as Env;
    db.rows.set("cf_api_token", "plain-old-token-1234567890");
    expect(await tokenUnreadable(e)).toBe(true);
    await saveToken(e, "dashboard-token-1234567890");
    const good = db.rows.get("cf_api_token")!;
    db.rows.set("cf_api_token", good.slice(0, -4) + "AAAA");
    bustCaches();
    expect(await tokenUnreadable(e)).toBe(true);
    expect(await tokenSource(e)).toBe(null);
  });

  it("a token that spans several accounts asks which one, and then stays pinned to it", async () => {
    const db = fakeDb();
    const e = { DB: db } as unknown as Env;
    const A = "a".repeat(32), B = "b".repeat(32);
    const twoAccounts = () => ok([{ id: "z1", name: "a.com", account: { id: A, name: "Alpha" } }, { id: "z2", name: "b.com", account: { id: B, name: "Beta" } }], { page: 1, total_pages: 1 });
    mockFetch({
      "/client/v4/zones/": () => ok([]),
      "/client/v4/zones": twoAccounts,
      [`/client/v4/accounts/${B}/email/routing/addresses`]: () => ok([], { page: 1, total_pages: 1 }),
    });
    await expect(inspectToken(e, "candidate-token-1234567890")).rejects.toMatchObject({ problem: "account", accounts: [{ id: A, name: "Alpha" }, { id: B, name: "Beta" }] });
    const found = await inspectToken(e, "candidate-token-1234567890", B);
    expect(found.account).toEqual({ id: B, name: "Beta" });
    await saveToken(e, "candidate-token-1234567890", B);
    expect(await resolveAccount(e)).toEqual({ id: B, name: "Beta" });
  });

  it("tells a mistyped token apart from a missing permission (both are 403 from Cloudflare)", async () => {
    const e = { DB: fakeDb() } as unknown as Env;
    const invalid = () => new Response(JSON.stringify({ success: false, errors: [{ code: 9109, message: "Invalid access token" }] }), { status: 403 });
    mockFetch({ "/client/v4/zones": invalid });
    await expect(inspectToken(e, "candidate-token-1234567890")).rejects.toMatchObject({ problem: "token" });
    mockFetch({ "/client/v4/zones": denied });
    await expect(inspectToken(e, "candidate-token-1234567890")).rejects.toMatchObject({ problem: "zone" });
  });

  it("a token without Email Sending access still passes (it is optional)", async () => {
    const e = { DB: fakeDb() } as unknown as Env;
    mockFetch({
      "/client/v4/zones/z1/email/sending/subdomains": denied,
      "/client/v4/zones": zones,
      "/client/v4/accounts/acc1/email/routing/addresses": () => ok([], { page: 1, total_pages: 1 }),
    });
    expect((await inspectToken(e, "candidate-token-1234567890")).sending_readable).toBe(false);
  });

  describe("onboarding a sending domain", () => {
    const twoZones = () =>
      ok([
        { id: "z1", name: "example.com", account: { id: "acc1", name: "A" } },
        { id: "z2", name: "shop.example.com", account: { id: "acc1", name: "A" } },
      ], { page: 1, total_pages: 1 });
    const e = () => ({ CF_API_TOKEN: "env-token-1234567890", DB: fakeDb() }) as unknown as Env;

    it("creates the sending subdomain in the longest matching zone and returns the expected DNS records", async () => {
      const bodies: string[] = [];
      mockFetch({
        "/client/v4/zones/z2/email/sending/subdomains/tag1/dns": () => ok([{ type: "MX", name: "cf-bounce.mail.shop.example.com", content: "route1.mx.cloudflare.net", priority: 10 }]),
        "/client/v4/zones/z2/email/sending/subdomains": (_u, init) => { bodies.push(String(init?.body)); return ok({ name: "mail.shop.example.com", enabled: true, tag: "tag1" }); },
        "/client/v4/zones": twoZones,
      });
      const r = await onboardSendingDomain(e(), "Mail.Shop.Example.com");
      expect(bodies).toEqual([JSON.stringify({ name: "mail.shop.example.com" })]);
      expect(calls).toContain("POST /client/v4/zones/z2/email/sending/subdomains");
      expect(r).toEqual({
        name: "mail.shop.example.com", zone: "shop.example.com", enabled: true,
        records: [{ type: "MX", name: "cf-bounce.mail.shop.example.com", content: "route1.mx.cloudflare.net", priority: 10 }],
      });
    });

    it("still succeeds when the expected records can't be read", async () => {
      mockFetch({
        "/client/v4/zones/z1/email/sending/subdomains/tag1/dns": denied,
        "/client/v4/zones/z1/email/sending/subdomains": () => ok({ name: "example.com", enabled: true, tag: "tag1" }),
        "/client/v4/zones": twoZones,
      });
      expect(await onboardSendingDomain(e(), "example.com")).toMatchObject({ name: "example.com", zone: "example.com", enabled: true, records: [] });
    });

    it("refuses a domain that isn't in the account, without calling the create endpoint", async () => {
      mockFetch({ "/client/v4/zones": twoZones });
      await expect(onboardSendingDomain(e(), "notmine.org")).rejects.toBeInstanceOf(DomainNotInAccountError);
      await expect(onboardSendingDomain(e(), "evilexample.com")).rejects.toBeInstanceOf(DomainNotInAccountError);
      expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
    });

    it("passes a permission error through so the caller can explain it", async () => {
      mockFetch({ "/client/v4/zones/z1/email/sending/subdomains": denied, "/client/v4/zones": twoZones });
      await expect(onboardSendingDomain(e(), "example.com")).rejects.toMatchObject({ status: 403 });
    });
  });

  it("maps verified (timestamp) vs pending (null) addresses and paginates", async () => {
    mockFetch({
      "/client/v4/zones": () => ok([{ id: "z1", name: "example.com", account: { id: "acc1", name: "Acme" } }], { page: 1, total_pages: 1 }),
      "/client/v4/accounts/acc1/email/routing/addresses": (url) =>
        url.searchParams.get("page") === "1"
          ? ok([{ id: "a1", email: "Me@Gmail.com", verified: "2026-01-01T00:00:00Z" }], { page: 1, total_pages: 2 })
          : ok([{ tag: "a2", email: "pending@x.com", verified: null }], { page: 2, total_pages: 2 }),
    });
    const list = await listDestinations(env);
    expect(list).toEqual([
      { id: "a1", email: "me@gmail.com", verified: true, created: null, verified_at: "2026-01-01T00:00:00Z" },
      { id: "a2", email: "pending@x.com", verified: false, created: null, verified_at: null },
    ]);
    expect(calls.filter((c) => c.includes("/addresses")).length).toBe(2);
  });

  it("discovers the account id from the first zone", async () => {
    mockFetch({ "/client/v4/zones": () => ok([{ id: "z1", name: "a.com", account: { id: "acc9", name: "Nine" } }], { page: 1, total_pages: 1 }) });
    expect(await resolveAccount(env)).toEqual({ id: "acc9", name: "Nine" });
    expect(await resolveAccount({ ...env, CF_ACCOUNT_ID: "explicit" } as Env)).toEqual({ id: "explicit", name: null });
  });

  it("lists sending subdomains across zones, tolerating per-zone failures", async () => {
    mockFetch({
      "/client/v4/zones/z1/email/sending/subdomains": () => ok([{ name: "mail.a.com", enabled: true }, { name: "a.com", enabled: false }]),
      "/client/v4/zones/z2/email/sending/subdomains": () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "denied" }] }), { status: 403 }),
      "/client/v4/zones": () => ok([{ id: "z1", name: "a.com", account: { id: "x", name: "X" } }, { id: "z2", name: "b.com", account: { id: "x", name: "X" } }], { page: 1, total_pages: 1 }),
    });
    const d = await listSendingDomains(env);
    expect(d.map((x) => `${x.name}:${x.enabled}`)).toEqual(["a.com:false", "mail.a.com:true"]);
  });

  it("surfaces Cloudflare error messages", async () => {
    mockFetch({
      "/client/v4/zones": () => ok([{ id: "z1", name: "a.com", account: { id: "acc1", name: "A" } }], { page: 1, total_pages: 1 }),
      "/client/v4/accounts/acc1/email/routing/addresses": () => new Response(JSON.stringify({ success: false, errors: [{ code: 1004, message: "Address already exists" }] }), { status: 400 }),
    });
    await expect(addDestination(env, "x@y.com")).rejects.toThrow("Address already exists");
  });
});

describe("readWorkersPlan (best-effort reading of the subscriptions list)", () => {
  const sub = (id: string, name: string, state = "Paid") => ({ state, rate_plan: { id, public_name: name } });
  it("says paid when an active Workers Paid subscription is listed", () => {
    expect(readWorkersPlan([sub("free", "Free"), sub("workers_paid", "Workers Paid")])).toBe("paid");
    expect(readWorkersPlan([{ state: "Provisioned", product: { name: "Workers Standard" } }])).toBe("paid");
  });
  it("says free when the list loads but has no paid Workers plan", () => {
    expect(readWorkersPlan([sub("pro", "Pro Website")])).toBe("free");
    expect(readWorkersPlan([])).toBe("free");
    expect(readWorkersPlan([sub("workers_paid", "Workers Paid", "Cancelled")])).toBe("free");
    expect(readWorkersPlan([sub("workers_free", "Workers Free")])).toBe("free");
  });
  it("can't tell from anything unexpected", () => {
    expect(readWorkersPlan(null)).toBeNull();
    expect(readWorkersPlan({ nope: true })).toBeNull();
  });
});
