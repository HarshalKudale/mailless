// Signing in and out of the dashboard, and changing its password. These routes are open (see OPEN in ../admin.ts), except
// /password and /sign-out-everywhere.

import { Hono } from "hono";
import type { Env } from "../../env";
import { authState, changePassword, checkPassword, claimPassword, clearSession, currentSession, endAllSessions, issueSession } from "../../auth";
import { hashPassword, validateNewPassword } from "../../password";
import { safeEqual } from "../../crypto";
import { maybeRunMaintenance } from "../../maintenance";
import { err, tooManyAttempts } from "./shared";

export const session = new Hono<{ Bindings: Env }>();

session.get("/session", async (c) => {
  const session = await currentSession(c);
  if (session.authenticated) c.executionCtx.waitUntil(maybeRunMaintenance(c.env).catch(() => {}));
  return c.json(session);
});
session.post("/login", async (c) => {
  const state = await authState(c.env);
  if (state.mode !== "password") return err(c, 400, "not_password_mode", "Password login is not enabled for this instance");
  const limited = await tooManyAttempts(c, "login");
  if (limited) return limited;
  const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
  const password = typeof body?.password === "string" ? body.password : "";
  if (!(await checkPassword(state, password))) return err(c, 401, "invalid_credentials", "Incorrect password");
  await issueSession(c);
  return c.json({ ok: true });
});

/**
 * "Forgot password": signs in with the ADMIN_PASSWORD secret, and saves a new dashboard password if one is given. Only
 * the secret will do here, so replacing a forgotten password always takes the Cloudflare account.
 */
session.post("/recover", async (c) => {
  const state = await authState(c.env);
  if (state.mode !== "password") return err(c, 400, "not_password_mode", "This dashboard doesn't sign in with a password.");
  const limited = await tooManyAttempts(c, "recover");
  if (limited) return limited;
  const body = (await c.req.json().catch(() => null)) as { admin_password?: unknown; password?: unknown } | null;
  const secret = typeof body?.admin_password === "string" ? body.admin_password : "";
  const password = typeof body?.password === "string" ? body.password : "";
  // One answer whether the secret is wrong, missing or unusable, so a stranger learns nothing about the Worker.
  if (!state.secret || !(await safeEqual(secret, state.secret))) {
    return err(c, 401, "invalid_credentials", "That doesn't match ADMIN_PASSWORD. Check the secret is on your Worker, at least 12 characters long, and deployed.", "admin_password");
  }
  if (password) {
    const problem = validateNewPassword(password);
    if (problem) return err(c, 400, "weak_password", problem, "password");
    if (password === state.secret) return err(c, 400, "same_password", "Choose something other than ADMIN_PASSWORD.", "password");
    await changePassword(c.env, await hashPassword(password));
  }
  await issueSession(c);
  return c.json({ ok: true });
});

/**
 * First launch: the first password set wins. An unclaimed instance has no Cloudflare token and can act on nothing, so
 * there is nothing to protect yet; the claim is one atomic insert, so two simultaneous setups can't both win.
 */
session.post("/setup", async (c) => {
  const state = await authState(c.env);
  if (state.mode !== "setup") return err(c, 409, "already_set_up", "This dashboard already has a password.");
  const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
  const password = typeof body?.password === "string" ? body.password : "";
  const problem = validateNewPassword(password);
  if (problem) return err(c, 400, "weak_password", problem, "password");
  const hash = await hashPassword(password);
  if (!(await claimPassword(c.env, hash))) return err(c, 409, "already_set_up", "This dashboard already has a password.");
  await issueSession(c);
  return c.json({ ok: true });
});

session.post("/logout", async (c) => {
  clearSession(c);
  return c.json({ ok: true });
});

/** Signed-in routes about the password: mounted after the sign-in check (../admin.ts). */
export const password = new Hono<{ Bindings: Env }>();

// Changing the password with the current one, over the API. The dashboard doesn't offer it: it uses /recover.
password.post("/password", async (c) => {
  const state = await authState(c.env);
  if (state.mode !== "password") return err(c, 400, "not_password_mode", "This dashboard doesn't sign in with a password.");
  const limited = await tooManyAttempts(c, "password");
  if (limited) return limited;
  const body = (await c.req.json().catch(() => null)) as { current?: unknown; password?: unknown } | null;
  const current = typeof body?.current === "string" ? body.current : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!(await checkPassword(state, current))) return err(c, 401, "invalid_credentials", "Your current password isn't right.", "current");
  const problem = validateNewPassword(password);
  if (problem) return err(c, 400, "weak_password", problem, "password");
  if (password === current) return err(c, 400, "same_password", "Choose a different password.", "password");
  const hash = await hashPassword(password);
  await changePassword(c.env, hash);
  await issueSession(c); // the old password's sessions stop working; keep this one signed in
  return c.json({ ok: true });
});

/** Signs out every device, this one included, then signs this one back in: for a lost phone or a shared computer. */
password.post("/sign-out-everywhere", async (c) => {
  if (c.env.TENANT !== undefined && c.env.EXTENSION) {
    if (!c.env.EXTENSION.signOutEverywhere) return err(c, 404, "not_found", "Not found");
    await c.env.EXTENSION.signOutEverywhere(c, c.env.TENANT);
    return c.json({ ok: true });
  }
  const state = await authState(c.env);
  if (state.mode !== "password") return err(c, 400, "not_password_mode", "Cloudflare Access decides who is signed in here. End sessions in Zero Trust.");
  await endAllSessions(c);
  return c.json({ ok: true });
});
