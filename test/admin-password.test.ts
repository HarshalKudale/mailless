import { describe, expect, it, vi } from "vitest";
import { createApp } from "../worker/app";
import { authState } from "../worker/auth";
import { b64url, getInstanceSecret, hmac } from "../worker/crypto";
import { ensureSchema } from "../worker/schema";
import { getSetting } from "../worker/settings";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";
import { client } from "./helpers/accounts";

const SAVED = "a-long-random-password";
const NEXT = "another-long-password";
const SECRET = "the-secret-from-cloudflare";

async function dashboard(extra: Partial<Env> = {}) {
  const { d1 } = sqliteD1();
  const env = { DB: d1, EMAIL: { send: vi.fn() }, ...extra } as unknown as Env;
  await ensureSchema(env);
  const { request, as } = client(createApp(), env);
  const post = (path: string, body: unknown, cookie = "") => request(`/api/admin${path}`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0];
  const signIn = async (password: string) => {
    const r = await post("/login", { password });
    expect(r.status).toBe(200);
    return cookieOf(r);
  };
  const setUp = async () => cookieOf(await post("/setup", { password: SAVED }));
  const session = async (cookie = "") => (await as(cookie)("/session")).body;
  const signedIn = async (cookie: string) => (await session(cookie)).authenticated as boolean;
  return { env, as, post, cookieOf, signIn, setUp, session, signedIn };
}

describe("the ADMIN_PASSWORD secret", () => {
  it("works alongside the saved password, which still works and can still be changed", async () => {
    const w = await dashboard();
    await w.setUp();
    w.env.ADMIN_PASSWORD = SECRET;
    const cookie = await w.signIn(SAVED);
    expect(await w.signedIn(await w.signIn(SECRET))).toBe(true);
    expect((await w.post("/login", { password: "neither-of-the-two" })).status).toBe(401);

    const changed = await w.post("/password", { current: SAVED, password: NEXT }, cookie);
    expect(changed.status).toBe(200);
    expect(await w.signedIn(w.cookieOf(changed))).toBe(true);
    expect(await w.signedIn(cookie)).toBe(false);
    expect((await w.post("/login", { password: SAVED })).status).toBe(401);
    await w.signIn(NEXT);
    await w.signIn(SECRET);
  });

  it("gets back in someone who forgot, and lets them save a new password", async () => {
    const w = await dashboard();
    const old = await w.setUp();
    w.env.ADMIN_PASSWORD = SECRET;
    const cookie = await w.signIn(SECRET);
    expect((await w.post("/password", { current: SECRET, password: NEXT }, cookie)).status).toBe(200);
    expect(await w.signedIn(old)).toBe(false);
    delete w.env.ADMIN_PASSWORD;
    await w.signIn(NEXT);
    expect((await w.post("/login", { password: SECRET })).status).toBe(401);
  });

  it("signs every device out when it is added, changed or removed", async () => {
    const w = await dashboard();
    const before = await w.setUp();
    w.env.ADMIN_PASSWORD = SECRET;
    expect(await w.signedIn(before)).toBe(false);
    const first = await w.signIn(SAVED);
    w.env.ADMIN_PASSWORD = "a-rolled-secret-value";
    expect(await w.signedIn(first)).toBe(false);
    const second = await w.signIn(SAVED);
    delete w.env.ADMIN_PASSWORD;
    expect(await w.signedIn(second)).toBe(false);
  });

  it("leaves sessions as they were for a dashboard without it", async () => {
    const w = await dashboard();
    await w.setUp();
    // A cookie as it was made before there was a secret: signed with a key bound to the saved hash alone.
    const exp = String(Math.floor(Date.now() / 1000) + 3600);
    const key = new Uint8Array(await hmac(await getInstanceSecret(w.env), "session-key:" + (await getSetting(w.env, "admin_password_hash"))));
    expect(await w.signedIn(`cmfr_session=${exp}.${b64url(await hmac(key, exp))}`)).toBe(true);
  });

  it("replaces the setup screen on a new deployment, where a password can be added later", async () => {
    const w = await dashboard({ ADMIN_PASSWORD: SECRET });
    expect((await w.session()).mode).toBe("password");
    expect((await w.post("/setup", { password: SAVED })).status).toBe(409);
    const cookie = await w.signIn(SECRET);
    expect((await w.post("/password", { current: SECRET, password: SAVED }, cookie)).status).toBe(200);
    await w.signIn(SAVED);
    await w.signIn(SECRET);
  });

  it("isn't used when it is too weak, and only the owner is told", async () => {
    const w = await dashboard({ ADMIN_PASSWORD: "short" });
    expect(await w.session()).toMatchObject({ mode: "setup", admin_password_ignored: true });
    const cookie = await w.setUp();
    expect((await w.post("/login", { password: "short" })).status).toBe(401);
    expect(JSON.stringify(await w.session())).not.toContain("admin_password");
    expect((await w.as(cookie)("/instance?local=1")).body.instance.admin_password).toBe("ignored");
  });

  it("changes nothing behind Cloudflare Access or with accounts", async () => {
    const w = await dashboard({ ADMIN_PASSWORD: SECRET, ACCESS_TEAM_DOMAIN: "a.cloudflareaccess.com", ACCESS_AUD: "x" });
    expect((await w.post("/login", { password: SECRET })).status).toBe(400);
    expect((await authState({ ADMIN_PASSWORD: SECRET, EXTENSION: {} } as unknown as Env)).mode).toBe("accounts");
  });
});

describe("forgot password", () => {
  const recover = (w: Awaited<ReturnType<typeof dashboard>>, body: unknown) => w.post("/recover", body);
  const saved = async (extra: Partial<Env> = {}) => {
    const w = await dashboard();
    const cookie = await w.setUp();
    Object.assign(w.env, extra);
    return { ...w, cookie, hash: () => getSetting(w.env, "admin_password_hash") };
  };

  it("signs in with the secret alone, leaving the saved password as it was", async () => {
    const w = await saved({ ADMIN_PASSWORD: SECRET });
    const before = await w.hash();
    const r = await recover(w, { admin_password: SECRET });
    expect(r.status).toBe(200);
    expect(await w.signedIn(w.cookieOf(r))).toBe(true);
    expect(await w.hash()).toBe(before);
    expect((await w.post("/login", { password: SAVED })).status).toBe(200);
  });

  it("saves a new password, signing out everyone else", async () => {
    const w = await saved({ ADMIN_PASSWORD: SECRET });
    const old = await w.signIn(SAVED);
    const r = await recover(w, { admin_password: SECRET, password: NEXT });
    expect(r.status).toBe(200);
    expect(await w.signedIn(w.cookieOf(r))).toBe(true);
    expect(await w.signedIn(old)).toBe(false);
    expect((await w.post("/login", { password: SAVED })).status).toBe(401);
    expect((await w.post("/login", { password: NEXT })).status).toBe(200);
  });

  it("takes only the secret: not the saved password, a guess, or anything when there is no secret", async () => {
    const w = await saved({ ADMIN_PASSWORD: SECRET });
    const before = await w.hash();
    for (const admin_password of [SAVED, "neither-of-the-two", ""]) {
      const r = await recover(w, { admin_password, password: NEXT });
      expect(r.status).toBe(401);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    for (const unusable of [undefined, "short"]) {
      w.env.ADMIN_PASSWORD = unusable;
      expect((await recover(w, { admin_password: unusable ?? "", password: NEXT })).status).toBe(401);
    }
    expect(await w.hash()).toBe(before);
  });

  it("holds a new password to the usual rules, and changes nothing when it fails them", async () => {
    const w = await saved({ ADMIN_PASSWORD: SECRET });
    const before = await w.hash();
    for (const password of ["short", "password-password", SECRET]) {
      const r = await recover(w, { admin_password: SECRET, password });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: { field: string } }).error.field).toBe("password");
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    expect(await w.hash()).toBe(before);
  });

  it("has a limit on guesses of its own, so a flood of sign-in guesses can't lock it", async () => {
    const w = await saved({ ADMIN_PASSWORD: SECRET });
    for (let n = 0; n < 11; n++) await w.post("/login", { password: "a-wrong-guess-here" });
    expect((await w.post("/login", { password: SECRET })).status).toBe(429);
    expect((await recover(w, { admin_password: SECRET })).status).toBe(200);
    for (let n = 0; n < 10; n++) await recover(w, { admin_password: "a-wrong-guess-here" });
    expect((await recover(w, { admin_password: SECRET })).status).toBe(429);
  });

  it("turns a burst away at the edge before counting it in D1", async () => {
    const keys: string[] = [];
    const w = await saved({ ADMIN_PASSWORD: SECRET, AUTH_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: keys.length <= 2 }) } });
    const rows = () => w.env.DB.prepare("SELECT COUNT(*) AS n FROM rate_counters").first<{ n: number }>().then((r) => r!.n);
    expect((await w.post("/login", { password: "a-wrong-guess-here" })).status).toBe(401);
    expect((await w.post("/login", { password: "a-wrong-guess-here" })).status).toBe(401);
    const counted = await rows();
    const refused = await w.post("/login", { password: SECRET });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await rows()).toBe(counted);
    expect(keys.every((k) => k.startsWith("login:"))).toBe(true);
  });

  it("is only for dashboards that sign in with a password", async () => {
    const unclaimed = await dashboard();
    expect((await unclaimed.post("/recover", { admin_password: SECRET })).status).toBe(400);
    const access = await dashboard({ ADMIN_PASSWORD: SECRET, ACCESS_TEAM_DOMAIN: "a.cloudflareaccess.com", ACCESS_AUD: "aud" });
    expect((await access.post("/recover", { admin_password: SECRET })).status).toBe(400);
  });
});
