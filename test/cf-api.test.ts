import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bustCaches, disconnect, listDestinations, listSendingDomains, resolveAccount, tokenConfigured, tokenSource, tokenUnreadable } from "../worker/cf-api";
import type { Env } from "../worker/env";

const ok = (result: unknown, info?: object) =>
  new Response(JSON.stringify({ success: true, errors: [], result, result_info: info }), { status: 200 });

/** An account whose Cloudflare is linked by an extension (OAuth): the only way left to reach Cloudflare's API. */
function linked(state: "none" | "connected" | "dead" = "connected", id = "u1") {
  const gone: string[] = [];
  const env = {
    TENANT: id,
    DB: fakeDb(),
    EXTENSION: { cloudflare: { available: () => true, state: async () => state, token: async () => (state === "connected" ? "oauth-token-1234567890" : null), disconnect: async () => void gone.push(id) } },
  } as unknown as Env;
  return { env, gone };
}

/** In-memory stand-in for the `settings` table queries cf-api makes. */
function fakeDb() {
  const rows = new Map<string, string>();
  return {
    rows,
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return stmt; },
        async first() { return sql.startsWith("SELECT") ? (rows.has(args[0] as string) ? { value: rows.get(args[0] as string)! } : null) : null; },
        async run() {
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

const denied = () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 });
const oneZone = (account = "acc1") => () => ok([{ id: "z1", name: "a.com", account: { id: account, name: "A" } }], { page: 1, total_pages: 1 });

describe("cloudflare api client", () => {
  it("has no connection of its own: without an extension's link there is nothing to call", async () => {
    const alone = { DB: fakeDb(), CF_API_TOKEN: "env-token-1234567890" } as unknown as Env;
    expect(await tokenConfigured(alone)).toBe(false);
    mockFetch({});
    await expect(listDestinations(alone)).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it("follows the extension's link, and calls Cloudflare with its token", async () => {
    const { env } = linked();
    expect(await tokenSource(env)).toBe("oauth");
    mockFetch({ "/client/v4/zones": oneZone(), "/client/v4/accounts/acc1/email/routing/addresses": () => ok([], { page: 1, total_pages: 1 }) });
    await listDestinations(env);
    expect(authHeaders.every((h) => h === "Bearer oauth-token-1234567890")).toBe(true);
  });

  it("says when the link has ended, so the dashboard can ask to connect again", async () => {
    const { env } = linked("dead");
    expect(await tokenSource(env)).toBe(null);
    expect(await tokenUnreadable(env)).toBe(true);
    mockFetch({});
    await expect(listDestinations(env)).rejects.toMatchObject({ status: 401 });
  });

  it("disconnecting ends the link and forgets the chosen account", async () => {
    const { env, gone } = linked();
    await disconnect(env);
    expect(gone).toEqual(["u1"]);
  });

  it("maps verified (timestamp) vs pending (null) addresses and paginates", async () => {
    mockFetch({
      "/client/v4/zones": oneZone(),
      "/client/v4/accounts/acc1/email/routing/addresses": (url) =>
        url.searchParams.get("page") === "1"
          ? ok([{ id: "a1", email: "Me@Gmail.com", verified: "2026-01-01T00:00:00Z" }], { page: 1, total_pages: 2 })
          : ok([{ tag: "a2", email: "pending@x.com", verified: null }], { page: 2, total_pages: 2 }),
    });
    const list = await listDestinations(linked().env);
    expect(list).toEqual([
      { id: "a1", email: "me@gmail.com", verified: true, created: null, verified_at: "2026-01-01T00:00:00Z" },
      { id: "a2", email: "pending@x.com", verified: false, created: null, verified_at: null },
    ]);
    expect(calls.filter((c) => c.includes("/addresses")).length).toBe(2);
  });

  it("discovers the account id from the first zone", async () => {
    mockFetch({ "/client/v4/zones": () => ok([{ id: "z1", name: "a.com", account: { id: "acc9", name: "Nine" } }], { page: 1, total_pages: 1 }) });
    expect(await resolveAccount(linked().env)).toEqual({ id: "acc9", name: "Nine" });
  });

  it("asks which account when the link covers several", async () => {
    const A = "a".repeat(32), B = "b".repeat(32);
    mockFetch({ "/client/v4/zones": () => ok([{ id: "z1", name: "a.com", account: { id: A, name: "Alpha" } }, { id: "z2", name: "b.com", account: { id: B, name: "Beta" } }], { page: 1, total_pages: 1 }) });
    await expect(resolveAccount(linked().env)).rejects.toThrow(/several/);
  });

  it("lists sending subdomains across zones, tolerating per-zone failures", async () => {
    mockFetch({
      "/client/v4/zones/z1/email/sending/subdomains": () => ok([{ name: "mail.a.com", enabled: true }, { name: "a.com", enabled: false }]),
      "/client/v4/zones/z2/email/sending/subdomains": denied,
      "/client/v4/zones": () => ok([{ id: "z1", name: "a.com", account: { id: "x", name: "X" } }, { id: "z2", name: "b.com", account: { id: "x", name: "X" } }], { page: 1, total_pages: 1 }),
    });
    const d = await listSendingDomains(linked().env);
    expect(d.map((x) => `${x.name}:${x.enabled}:${x.source}`)).toEqual(["a.com:false:cloudflare", "mail.a.com:true:cloudflare"]);
  });

  it("surfaces Cloudflare error messages", async () => {
    mockFetch({
      "/client/v4/zones": oneZone(),
      "/client/v4/accounts/acc1/email/routing/addresses": () => new Response(JSON.stringify({ success: false, errors: [{ code: 1004, message: "Address already exists" }] }), { status: 400 }),
    });
    await expect(listDestinations(linked().env)).rejects.toThrow("Address already exists");
  });
});
