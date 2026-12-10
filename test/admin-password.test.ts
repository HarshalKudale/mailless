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
