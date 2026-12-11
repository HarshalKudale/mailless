import { beforeEach, describe, expect, it, vi } from "vitest";
import { authState } from "../worker/auth";
import { admin } from "../worker/routes/admin";
import { hashPassword, validateNewPassword, verifyPassword } from "../worker/password";
import { bustCaches, saveToken, tokenSource, tokenUnreadable } from "../worker/cf-api";
import type { Env } from "../worker/env";

/** In-memory stand-in for the D1 statements auth, rate limiting and the settings table use. */
function fakeDb() {
  const settings = new Map<string, string>();
  const counters = new Map<string, number>();
  return {
    settings,
    prepare(sql: string) {
      let a: unknown[] = [];
      const stmt = {
        bind(...x: unknown[]) { a = x; return stmt; },
        async first() {
          if (sql.includes("rate_counters")) { const n = (counters.get(String(a[0])) ?? 0) + 1; counters.set(String(a[0]), n); return { count: n }; }
          if (sql.includes("'instance_secret'")) return settings.has("instance_secret") ? { value: settings.get("instance_secret")! } : null;
          return settings.has(String(a[0])) ? { value: settings.get(String(a[0]))! } : null;
        },
        async run() {
          let changes = 0;
          if (sql.includes("'instance_secret'")) { if (!settings.has("instance_secret")) { settings.set("instance_secret", String(a[0])); changes = 1; } }
          else if (sql.startsWith("INSERT OR IGNORE") || sql.includes("DO NOTHING")) { if (!settings.has(String(a[0]))) { settings.set(String(a[0]), String(a[1])); changes = 1; } }
          else if (sql.startsWith("INSERT")) { settings.set(String(a[0]), String(a[1])); changes = 1; }
          else if (sql.startsWith("DELETE")) { changes = settings.delete(String(a[0])) ? 1 : 0; }
          return { meta: { changes } };
        },
      };
      return stmt;
    },
  };
}

const GOOD = "a-long-random-password";
let db: ReturnType<typeof fakeDb>;
let env: Env;
beforeEach(() => { db = fakeDb(); env = { DB: db } as unknown as Env; bustCaches(); });

const call = (path: string, body: unknown, cookie?: string, e: Env = env) =>
  admin.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) }, e);
const json = async (res: Response) => (await res.json()) as any;
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];

describe("password rules and hashing", () => {
  it("requires 12+ characters and rejects placeholders", () => {
    expect(validateNewPassword("short")).toMatch(/at least 12/);
    expect(validateNewPassword("change-me-please-now")).toMatch(/placeholder/);
    expect(validateNewPassword(GOOD)).toBeNull();
  });
  it("stores a salted hash, never the password", async () => {
    const h1 = await hashPassword(GOOD);
    const h2 = await hashPassword(GOOD);
    expect(h1).not.toContain(GOOD);
    expect(h1).not.toBe(h2);
    expect(await verifyPassword(GOOD, h1)).toBe(true);
    expect(await verifyPassword(GOOD + "x", h1)).toBe(false);
    expect(await verifyPassword(GOOD, "garbage")).toBe(false);
  });
});

describe("first-launch setup", () => {
  it("starts in setup mode, and Cloudflare Access still wins", async () => {
    expect((await authState(env)).mode).toBe("setup");
    expect((await authState({ ...env, ACCESS_TEAM_DOMAIN: "a.cloudflareaccess.com", ACCESS_AUD: "x" } as Env)).mode).toBe("access");
  });

  it("refuses a weak password, then sets a good one and signs in", async () => {
    const weak = await call("/setup", { password: "short" });
    expect(weak.status).toBe(400);
    expect((await json(weak)).error.code).toBe("weak_password");
    expect((await authState(env)).mode).toBe("setup");

    const ok = await call("/setup", { password: GOOD });
    expect(ok.status).toBe(200);
    expect(cookieOf(ok)).toMatch(/^cmfr_session=/);
    expect((await authState(env)).mode).toBe("password");
    expect([...db.settings.values()].join()).not.toContain(GOOD);
  });

  it("can only be completed once", async () => {
    expect((await call("/setup", { password: GOOD })).status).toBe(200);
    expect((await call("/setup", { password: "another-long-password" })).status).toBe(409);
    expect((await call("/login", { password: GOOD })).status).toBe(200);
    expect((await call("/login", { password: "another-long-password" })).status).toBe(401);
  });

  it("two simultaneous setups can't both win", async () => {
    const res = await Promise.all([call("/setup", { password: GOOD }), call("/setup", { password: "another-long-password" })]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("does not allow login before a password exists", async () => {
    expect((await call("/login", { password: GOOD })).status).toBe(400);
  });
});

describe("changing the password", () => {
  const setUp = async () => {
    const res = await call("/setup", { password: GOOD });
    return cookieOf(res);
  };
  const me = (cookie: string) => admin.request("/session", { headers: { Cookie: cookie } }, env, { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext);

  it("needs a session, the current password and a valid new one", async () => {
    const cookie = await setUp();
    expect((await call("/password", { current: GOOD, password: "another-long-password" })).status).toBe(401); // no cookie
    expect((await call("/password", { current: "nope-nope-nope-nope", password: "another-long-password" }, cookie)).status).toBe(401);
    expect((await call("/password", { current: GOOD, password: "short" }, cookie)).status).toBe(400);
    expect((await call("/password", { current: GOOD, password: GOOD }, cookie)).status).toBe(400);
  });

  it("ends other sessions, keeps this one, and the new password works", async () => {
    const old = await setUp();
    expect((await json(await me(old))).authenticated).toBe(true);
    const res = await call("/password", { current: GOOD, password: "another-long-password" }, old);
    expect(res.status).toBe(200);
    const fresh = cookieOf(res);
    expect((await json(await me(old))).authenticated).toBe(false);
    expect((await json(await me(fresh))).authenticated).toBe(true);
    expect((await call("/login", { password: GOOD })).status).toBe(401);
    expect((await call("/login", { password: "another-long-password" })).status).toBe(200);
  });

  it("signs out every other device on request, and keeps the password", async () => {
    const phone = await setUp();
    const laptop = cookieOf(await call("/login", { password: GOOD }));
    expect((await call("/sign-out-everywhere", {})).status).toBe(401); // needs a session
    const res = await call("/sign-out-everywhere", {}, laptop);
    expect(res.status).toBe(200);
    const fresh = cookieOf(res);
    expect((await json(await me(phone))).authenticated).toBe(false);
    expect((await json(await me(laptop))).authenticated).toBe(false);
    expect((await json(await me(fresh))).authenticated).toBe(true);
    expect((await call("/login", { password: GOOD })).status).toBe(200);
  });

  it("leaves the saved Cloudflare token readable", async () => {
    const cookie = await setUp();
    await saveToken(env, "dashboard-token-1234567890");
    await call("/password", { current: GOOD, password: "another-long-password" }, cookie);
    bustCaches();
    expect(await tokenSource(env)).toBe("dashboard");
    expect(await tokenUnreadable(env)).toBe(false);
  });
});

describe("guard", () => {
  it("rejects admin calls with no password set yet", async () => {
    const res = await admin.request("/instance", {}, env);
    expect(res.status).toBe(401);
    expect((await json(res)).error.code).toBe("setup_required");
  });
});
