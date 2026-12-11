import { seal } from "../secret-box";
import { generateSigningSecret, validSecret } from "../signing";
import { parseRules } from "../match";
import { deliveryLogs } from "../delivery-log";
import { SIGNING_SCHEMES } from "../signing";
import { DESTINATION_TYPES, MAX_DESTINATIONS_PER_INBOX, deliverRow, noticeFrom, parseDestinationConfig, rowToDestination, sealConfig, type DestinationRow } from "../destinations";
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import type { Analytics, AnalyticsPoint, DestinationAddress, DestinationType, InstanceInfo, KeyScope, MessageRecord, WorkersPlanSetting } from "../../shared/types";
import { VERSION } from "../env";
import {
  adminPassword, authState, changePassword, checkPassword, claimPassword, clearSession, currentSession, issueSession, requireAdmin,
} from "../auth";
import { hashPassword, validateNewPassword } from "../password";
import { hashVisitor, randomToken, safeEqual, sha256Hex, uuid } from "../crypto";
import { hit } from "../ratelimit";
import {
  ValidationError,
  getInboxById,
  listInboxesWithStats,
  ownedBy,
  ownedMessages,
  parseInboxInput,
  publicInbox,
  rowToInbox,
  rowToKey,
  type InboxRow,
  type InboxInput,
  type InternalInbox,
} from "../inboxes";
import { isEmail, saveFilterRules } from "../filters";
import { maybeRunMaintenance } from "../maintenance";
import { getDefaultRetention, setDefaultRetention, setWorkersPlanSetting, getUseR2, setUseR2 } from "../settings";
import { forwardingPlan } from "../plan";
import { forwardingProblem } from "../forwarding";
import * as resend from "../resend-api";
import { resendStatus } from "../resend-api";
import * as cfApi from "../cf-api";
import { CfApiError } from "../cf-api";
import { markSpam, releaseSpam } from "../spam";
import { createRule, forgetTarget, listRules, ofStage, parseRuleInput, setSpamTrap, testRule, trapFieldOf, trapRuleId } from "../rules";
import { MAX_CONDITIONS, MAX_RULES_PER_STAGE, RULE_STAGES, conditionProblem, type Condition } from "../../shared/rules";
import { emailTargetId, emailTargets } from "../../shared/targets";
import { composeSubmission, describeError, sendMail } from "../mail";

import { acceptMessage } from "../pipeline";
import { EMAIL_RELAY, availableRelays, canForward, destinationRows, originalFor, retryByHand } from "../relays";
import { loadForRelay } from "../messages";
import { MissingBodyError, limitsFor } from "../bodies";
import { emailStateSql, jobsFor, relayFailedSql, withJobs } from "../relay-state";
import { jsonRequest, parseHeaders } from "../stored";
import { pageThatFits, storedPreview, viewRow, SOURCE_COLUMNS, type SourceRow } from "../view";
import type { Feature } from "../extension";
import { previewOf } from "../storage";

export const admin = new Hono<{ Bindings: Env }>();

const DAY = 86400_000;

function err(c: { json: (b: unknown, s: number) => Response }, status: number, code: string, message: string, field?: string) {
  return c.json({ ok: false, error: { code, message, field } }, status);
}

/** With accounts: refuses what the account's plan leaves out. */
async function notIncluded(c: Context<{ Bindings: Env }>, feature: Feature): Promise<Response | null> {
  const why = c.env.TENANT === undefined ? null : await c.env.EXTENSION?.refusal?.(c.env, c.env.TENANT, feature);
  return why ? err(c, 403, "plan_limit", why) : null;
}

// ---- session -------------------------------------------------------------------------------

admin.get("/session", async (c) => {
  const session = await currentSession(c);
  if (session.authenticated) c.executionCtx.waitUntil(maybeRunMaintenance(c.env).catch(() => {}));
  return c.json(session);
});

/** Throttle password guesses (login, recovery and the current password on change): per visitor and instance-wide. */
async function tooManyAttempts(c: Context<{ Bindings: Env }>, bucket: string): Promise<Response | null> {
  const who = await hashVisitor(c.env, c.req.header("CF-Connecting-IP") ?? "unknown");
  const [perIp, global] = await Promise.all([hit(c.env, `${bucket}:${who}`, 900), hit(c.env, `${bucket}:all`, 900)]);
  if (perIp.count > 10 || global.count > 100) {
    return c.json({ ok: false, error: { code: "too_many_attempts", message: "Too many attempts. Try again in a few minutes." } }, 429, { "Retry-After": String(perIp.resetIn) });
  }
  return null;
}

admin.post("/login", async (c) => {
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
admin.post("/recover", async (c) => {
  const state = await authState(c.env);
  if (state.mode !== "password") return err(c, 400, "not_password_mode", "This dashboard doesn't sign in with a password.");
  const limited = await tooManyAttempts(c, "login");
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
admin.post("/setup", async (c) => {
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

admin.post("/logout", async (c) => {
  clearSession(c);
  return c.json({ ok: true });
});

// Everything below requires an authenticated admin. The open routes are matched whole: matching only the end of the
// path would let a request for some record called "setup" or "login" through unchecked.
const OPEN = /^(\/api\/admin)?\/(session|login|recover|setup|logout)$/;
admin.use("*", async (c, next) => {
  if (OPEN.test(new URL(c.req.url).pathname)) return next();
  return requireAdmin(c, next);
});

// With accounts: someone else's inbox or message answers exactly like one that doesn't exist.
admin.use("/inboxes/:id/*", async (c, next) => {
  if (c.env.TENANT !== undefined && !(await getInboxById(c.env, c.req.param("id") ?? ""))) return err(c, 404, "not_found", "Inbox not found");
  await next();
});
admin.use("/messages/:id/*", async (c, next) => {
  const id = c.req.param("id") ?? "";
  if (c.env.TENANT !== undefined && id !== "bulk" && id !== "read-all" && (await ownMessageIds(c.env, [id])).length === 0) return err(c, 404, "not_found", "Message not found");
  await next();
});

/** D1 allows 100 bound values per query, so a long list of ids is handled in slices. */
const slices = (ids: string[]) => Array.from({ length: Math.ceil(ids.length / 90) }, (_, i) => ids.slice(i * 90, (i + 1) * 90));

/** Which of these messages are the user's (all of them without accounts). */
async function ownMessageIds(env: Env, ids: string[]): Promise<string[]> {
  if (env.TENANT === undefined) return ids;
  const mine = ownedMessages(env);
  const out: string[] = [];
  for (const part of slices(ids)) {
    const rows = (await env.DB.prepare(`SELECT id FROM messages WHERE id IN (${part.map(() => "?").join(",")}) AND ${mine.sql}`).bind(...part, ...mine.args).all<{ id: string }>()).results;
    out.push(...rows.map((r) => r.id));
  }
  return out;
}

// The web dashboard no longer calls this (it uses /recover), but the phone app's settings screen does.
admin.post("/password", async (c) => {
  const state = await authState(c.env);
  if (state.mode !== "password") return err(c, 400, "not_password_mode", "This dashboard doesn't sign in with a password.");
  const limited = await tooManyAttempts(c, "login");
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

// ---- instance info -------------------------------------------------------------------------

admin.get("/instance", async (c) => {
  const env = c.env;
  const mine = ownedBy(env);
  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM mappings WHERE ${mine.sql}`).bind(...mine.args).first<{ n: number }>();
  const mode = (await authState(env)).mode;
  const usage = env.TENANT === undefined ? undefined : (await env.EXTENSION?.limits(env, env.TENANT))?.usage;
  let account: { id: string; name: string | null } | null = null;
  const source = await cfApi.tokenSource(env);
  // `?local=1` answers without asking Cloudflare anything, which can take many seconds: no account, no detected plan.
  const ask = c.req.query("local") !== "1";
  if (ask && (source || env.CF_ACCOUNT_ID)) {
    try {
      account = await cfApi.resolveAccount(env);
    } catch {
      /* surfaced by /cloudflare/status */
    }
  }
  const exportRefused = env.TENANT === undefined ? null : await env.EXTENSION?.refusal?.(env, env.TENANT, "export");
  const refused: Record<string, string> = {};
  if (env.TENANT !== undefined && env.EXTENSION?.refusal) {
    for (const feature of ["signing", ...DESTINATION_TYPES.map((t) => `relay:${t}` as const)] as const) {
      const why = await env.EXTENSION.refusal(env, env.TENANT, feature);
      if (why) refused[feature] = why;
    }
  }
  // One owner chooses whether to use R2. An account gets it, or not, with its limits.
  const storage = { r2_available: !!env.BUCKET && env.TENANT === undefined, r2_enabled: env.TENANT === undefined && (await getUseR2(env)), max_message_bytes: (await limitsFor(env)).maxBytes };
  const info: InstanceInfo = {
    storage,
    auth_mode: mode === "setup" ? "password" : mode,
    ...(usage ? { usage } : {}),
    ...(exportRefused ? { export_refused: exportRefused } : {}),
    ...(Object.keys(refused).length ? { refused } : {}),
    ...(mode === "password" || mode === "setup" ? { admin_password: adminPassword(env).status } : {}),
    base_url: new URL(c.req.url).origin,
    default_retention_days: usage?.retention_limit_days ? Math.min(usage.retention_limit_days, (await getDefaultRetention(env)) || usage.retention_limit_days) : await getDefaultRetention(env),
    cloudflare: { oauth_available: env.TENANT !== undefined && !!env.EXTENSION?.cloudflare?.available(env), token_configured: source !== null, token_unreadable: await cfApi.tokenUnreadable(env), token_source: source, account_id: account?.id ?? null, account_name: account?.name ?? null },
    resend: await resendStatus(env),
    forwarding: await forwardingPlan(env, ask),
    inboxes: count?.n ?? 0,
  };
  return c.json({ ok: true, instance: info, version: VERSION });
});

// ---- instance settings ---------------------------------------------------------------------

admin.put("/settings", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { default_retention_days?: unknown; workers_plan?: unknown; use_r2?: unknown } | null;
  if (body?.default_retention_days === undefined && body?.workers_plan === undefined && body?.use_r2 === undefined) return err(c, 400, "nothing_to_save", "Nothing to save.");
  if (body.use_r2 !== undefined) {
    if (c.env.TENANT !== undefined) return err(c, 400, "not_yours", "Storage comes with your plan.", "use_r2");
    if (typeof body.use_r2 !== "boolean") return err(c, 400, "validation", "use_r2 must be true or false.", "use_r2");
    if (body.use_r2 && !c.env.BUCKET) return err(c, 400, "no_bucket", "Bind an R2 bucket named BUCKET to this Worker first.", "use_r2");
    await setUseR2(c.env, body.use_r2);
  }
  if (body.default_retention_days !== undefined) {
    const days = body.default_retention_days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 3650) {
      return err(c, 400, "invalid_retention", "Retention must be a whole number of days between 0 (keep forever) and 3650", "default_retention_days");
    }
    const limit = c.env.TENANT === undefined ? null : ((await c.env.EXTENSION?.limits(c.env, c.env.TENANT))?.usage.retention_limit_days ?? null);
    if (limit !== null && (days === 0 || days > limit)) return err(c, 400, "invalid_retention", `Your plan keeps messages for up to ${limit} days.`, "default_retention_days");
    await setDefaultRetention(c.env, days);
  }
  if (body.workers_plan !== undefined) {
    const plan = body.workers_plan;
    if (plan !== "auto" && plan !== "free" && plan !== "paid") return err(c, 400, "invalid_plan", "The plan must be auto, free or paid.", "workers_plan");
    await setWorkersPlanSetting(c.env, plan as WorkersPlanSetting);
  }
  return c.json({ ok: true });
});

// ---- Cloudflare lookups --------------------------------------------------------------------

function cfError(c: Parameters<typeof err>[0], e: unknown) {
  if (e instanceof CfApiError) {
    if (e.status === 401 || e.status === 403) {
      return err(c, 502, "cloudflare_api", "Cloudflare refused the request. The token may have been deleted or is missing a permission. Reconnect to fix it.");
    }
    return err(c, 502, "cloudflare_api", e.message);
  }
  return err(c, 500, "internal", e instanceof Error ? e.message : "Unexpected error");
}

admin.get("/cloudflare/destinations", async (c) => {
  if (!(await cfApi.tokenConfigured(c.env))) return c.json({ ok: true, configured: false, addresses: [] });
  try {
    const list = await cfApi.listDestinations(c.env);
    const mine = ownedBy(c.env);
    const used = (await c.env.DB.prepare(`SELECT forward_to, forward_enabled, name FROM mappings WHERE ${mine.sql}`).bind(...mine.args).all<{ forward_to: string; forward_enabled: number; name: string }>()).results;
    const forwardsTo = (u: { forward_to: string }, email: string) => {
      try { return (JSON.parse(u.forward_to) as string[]).includes(email); } catch { return false; }
    };
    const addresses: DestinationAddress[] = list.map((a) => ({ ...a, used_by: used.filter((u) => u.forward_enabled && forwardsTo(u, a.email)).map((u) => u.name) }));
    return c.json({ ok: true, configured: true, addresses });
  } catch (e) {
    return cfError(c, e);
  }
});

admin.post("/cloudflare/destinations", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!isEmail(email)) return err(c, 400, "invalid_email", "Enter a valid email address", "email");
  try {
    const a = await cfApi.addDestination(c.env, email);
    return c.json({ ok: true, address: { ...a, used_by: [] } });
  } catch (e) {
    return cfError(c, e);
  }
});

admin.delete("/cloudflare/destinations/:id", async (c) => {
  try {
    await cfApi.deleteDestination(c.env, c.req.param("id"));
    return c.json({ ok: true });
  } catch (e) {
    return cfError(c, e);
  }
});

admin.get("/cloudflare/domains", async (c) => {
  if (!(await cfApi.tokenConfigured(c.env))) return c.json({ ok: true, configured: false, domains: [], zones: [] });
  try {
    const [domains, zones] = await Promise.all([cfApi.listSendingDomains(c.env), cfApi.listZoneNames(c.env)]);
    return c.json({ ok: true, configured: true, domains, zones });
  } catch (e) {
    return cfError(c, e);
  }
});

const DOMAIN = /^([a-z0-9-]+\.)+[a-z]{2,}$/;

/** Onboard a domain for Email Sending with the connected token, instead of sending the user to the Cloudflare dashboard. */
admin.post("/cloudflare/domains", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { domain?: unknown } | null;
  const domain = typeof body?.domain === "string" ? body.domain.trim().toLowerCase().replace(/^@/, "") : "";
  if (!DOMAIN.test(domain) || domain.length > 253) return err(c, 400, "invalid_domain", "Enter a domain like example.com.", "domain");
  if (!(await cfApi.tokenConfigured(c.env))) return err(c, 400, "not_connected", "Connect your Cloudflare account first.");
  try {
    const result = await cfApi.onboardSendingDomain(c.env, domain);
    return c.json({ ok: true, domain: result });
  } catch (e) {
    if (e instanceof cfApi.DomainNotInAccountError) {
      return err(c, 404, "domain_not_in_account", `${domain} isn't one of the domains this token can see. Add it to your Cloudflare account first, or pick another domain.`, "domain");
    }
    if (e instanceof CfApiError) {
      if (e.status === 401 || e.status === 403) {
        return err(c, 403, "token_cannot_onboard", "The connected token can't set up sending. Reconnect with the Email Sending permission, or do it in Cloudflare.");
      }
      console.error("onboarding a sending domain failed", e.status, e.code, e.message);
      return err(c, 502, "cloudflare_api", `Cloudflare didn't accept that: ${e.message}`);
    }
    throw e;
  }
});

// Connect / disconnect the Cloudflare account from the dashboard (instead of a deploy-time secret).
/**
 * Validates a candidate token against Cloudflare: is it accepted, can it see domains, can it manage inboxes.
 * `save` stores it (encrypted) only after every check passes. The server re-validates on save rather than trusting
 * that the client ran the check first.
 */
async function handleToken(c: Context<{ Bindings: Env }>, save: boolean) {
  if (save && (await cfApi.tokenSource(c.env)) === "env") {
    return err(c, 409, "token_from_secret", "A CF_API_TOKEN secret is set on this Worker and takes precedence. Remove it first to manage the token here.");
  }
  const body = (await c.req.json().catch(() => null)) as { token?: unknown; account_id?: unknown } | null;
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  const accountId = typeof body?.account_id === "string" && /^[0-9a-f]{32}$/i.test(body.account_id) ? body.account_id : undefined;
  if (token.length < 20 || token.length > 200 || /\s/.test(token)) return err(c, 400, "invalid_token", "That doesn't look like a complete token. Copy it again.", "token");
  try {
    const found = await cfApi.inspectToken(c.env, token, accountId);
    if (save) {
      try {
        await cfApi.saveToken(c.env, token, found.account.id);
      } catch (e) {
        console.error("saving the token failed", e);
        return err(c, 500, "save_failed", "We couldn't store the token securely. Check that the database is reachable and try again.");
      }
    }
    return c.json({ ok: true, ...found });
  } catch (e) {
    if (e instanceof cfApi.TokenCheckError) {
      if (e.problem === "account") return c.json({ ok: false, error: { code: "choose_account", message: e.message, field: "account" }, accounts: e.accounts }, 400);
      const code = e.problem === "zone" ? "token_missing_zone" : e.problem === "routing" ? "token_missing_routing" : "token_rejected";
      return err(c, 400, code, e.message, e.problem);
    }
    if (e instanceof CfApiError && (e.status === 400 || e.status === 401 || e.status === 403)) {
      return err(c, 400, "token_rejected", "Cloudflare didn't accept this token. Copy it again in full.", "token");
    }
    return cfError(c, e);
  }
}

admin.get("/cloudflare/accounts", async (c) => {
  if (!(await cfApi.tokenConfigured(c.env))) return c.json({ ok: true, accounts: [] });
  try {
    return c.json({ ok: true, accounts: await cfApi.listAccounts(c.env) });
  } catch (e) {
    return cfError(c, e);
  }
});

admin.put("/cloudflare/account", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { account_id?: unknown } | null;
  try {
    if (typeof body?.account_id !== "string" || !(await cfApi.chooseAccount(c.env, body.account_id))) return err(c, 400, "invalid_account", "That account isn't covered by this connection.", "account_id");
    return c.json({ ok: true });
  } catch (e) {
    return cfError(c, e);
  }
});

admin.post("/cloudflare/token/check", (c) => handleToken(c, false));
admin.put("/cloudflare/token", (c) => handleToken(c, true));

admin.delete("/cloudflare/token", async (c) => {
  if ((await cfApi.tokenSource(c.env)) === "env") return err(c, 409, "token_from_secret", "The token comes from a Worker secret; remove it with `wrangler secret delete CF_API_TOKEN`.");
  await cfApi.clearToken(c.env);
  return c.json({ ok: true });
});

admin.post("/cloudflare/refresh", async (c) => {
  cfApi.bustCaches();
  return c.json({ ok: true });
});


// ---- Resend (optional email provider) -----------------------------------------------------

function resendFailure(c: Parameters<typeof err>[0], e: unknown) {
  if (e instanceof resend.ResendError) {
    if (e.status === 401 || e.status === 403 || e.resendName === "validation_error" && /api key/i.test(e.message)) return err(c, 400, "key_rejected", "Resend didn't accept this key. Copy it again in full, or create a new one.", "key");
    return err(c, 502, "resend_api", e.message);
  }
  return err(c, 500, "internal", e instanceof Error ? e.message : "Unexpected error");
}

/** Checks a key with Resend and, when asked, saves it (encrypted). The server re-validates on save. */
async function handleResendKey(c: Context<{ Bindings: Env }>, save: boolean) {
  if (save && (await resendStatus(c.env)).source === "env") {
    return err(c, 409, "key_from_secret", "A RESEND_API_KEY secret is set on this Worker and takes precedence. Remove it first to manage the key here.");
  }
  const body = (await c.req.json().catch(() => null)) as { key?: unknown } | null;
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  if (key.length < 20 || key.length > 200 || /\s/.test(key) || !key.startsWith("re_")) return err(c, 400, "invalid_key", "That doesn't look like a Resend API key (they start with re_). Copy it again.", "key");
  try {
    const found = await resend.inspectResendKey(c.env, key);
    if (save) await resend.saveResendKey(c.env, key);
    return c.json({ ok: true, ...found });
  } catch (e) {
    return resendFailure(c, e);
  }
}
admin.post("/resend/key/check", (c) => handleResendKey(c, false));
admin.put("/resend/key", (c) => handleResendKey(c, true));
admin.delete("/resend/key", async (c) => {
  if ((await resendStatus(c.env)).source === "env") return err(c, 409, "key_from_secret", "The key comes from a Worker secret; remove it with `wrangler secret delete RESEND_API_KEY`.");
  await resend.clearResendKey(c.env);
  return c.json({ ok: true });
});
admin.get("/resend/domains", async (c) => {
  try {
    return c.json({ ok: true, ...(await resend.listResendDomains(c.env)) });
  } catch (e) {
    return resendFailure(c, e);
  }
});

// ---- forwarding rules ----------------------------------------------------------------------

async function checkForwarding(c: Context<{ Bindings: Env }>, input: InboxInput, existing?: InternalInbox): Promise<Response | null> {
  try {
    const p = await forwardingProblem(c.env, input, existing);
    if (!p) return null;
    return c.json({ ok: false, error: { code: p.code, message: p.message, field: p.field }, missing: p.missing }, 400);
  } catch (e) {
    return cfError(c, e);
  }
}

// ---- inboxes -------------------------------------------------------------------------------

admin.get("/inboxes", async (c) => {
  return c.json({ ok: true, inboxes: await listInboxesWithStats(c.env) });
});

admin.post("/inboxes", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  let input;
  try {
    input = parseInboxInput(body);
  } catch (e) {
    if (e instanceof ValidationError) return err(c, 400, "validation", e.message, e.field);
    throw e;
  }
  if (c.env.TENANT !== undefined && c.env.EXTENSION) {
    const plan = await c.env.EXTENSION.limits(c.env, c.env.TENANT);
    const mine = ownedBy(c.env);
    const have = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM mappings WHERE ${mine.sql}`).bind(...mine.args).first<{ n: number }>();
    if ((have?.n ?? 0) >= plan.inboxes) return err(c, 403, "plan_limit", `Your plan allows ${plan.inboxes} inboxes. Delete one you don't use to make another.`);
  }
  const blocked = await checkForwarding(c, input);
  if (blocked) return blocked;
  const id = uuid();
  const now = Date.now();
  // receiver_email / sender_domain / verified_at are legacy NOT NULL columns of the `mappings` table; see schema.ts.
  await c.env.DB.prepare(
    `INSERT INTO mappings (id, slug, name, description, status, mode, kind, sender_email, sender_name, sender_domain, receiver_email, subject_template,
       reply_to_field, forward_rules, forward_match, forward_enabled, forward_provider, forward_to, allowed_origins, honeypot_field, turnstile_secret, filters, rate_limit_max, rate_limit_window,
       daily_limit, retention_days, verified_at, created_at, updated_at, user_id, drop_response)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
  )
    .bind(
      id, input.slug, input.name, input.description, input.status, input.mode, input.kind, input.sender_email, input.sender_name,
      input.sender_email.split("@")[1] ?? "", input.subject_template, input.reply_to_field, JSON.stringify(input.forward_rules), input.forward_match, input.forward_enabled ? 1 : 0,
      input.forward_provider, JSON.stringify(input.forward_to), JSON.stringify(input.allowed_origins), input.honeypot_field, input.turnstile_secret ?? "",
      JSON.stringify(input.filters), input.rate_limit_max, input.rate_limit_window, input.daily_limit, input.retention_days, now, now,
      c.env.TENANT ?? "", input.drop_response,
    )
    .run();
  if (input.honeypot_field) await setSpamTrap(c.env, id, input.honeypot_field);
  await saveFilterRules(c.env.DB, [{ id, mode: input.mode, replyToField: input.reply_to_field, filters: input.filters }]);
  let api_key: string | null = null;
  if (input.mode === "server") api_key = await createKey(c.env, id, "Default key");
  const inbox = (await getInboxById(c.env, id))!;
  return c.json({ ok: true, inbox: publicInbox(inbox), api_key }, 201);
});

admin.get("/inboxes/:id", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  if (!m) return err(c, 404, "not_found", "Inbox not found");
  const keys = (await c.env.DB.prepare("SELECT * FROM api_keys WHERE mapping_id = ? ORDER BY created_at DESC").bind(m.id).all()).results.map(rowToKey);
  const destinations = (await destinationRows(c.env, m.id)).map(rowToDestination);
  return c.json({ ok: true, inbox: publicInbox(m), keys, destinations });
});

admin.patch("/inboxes/:id", async (c) => {
  const existing = await getInboxById(c.env, c.req.param("id"));
  if (!existing) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  let input;
  try {
    input = parseInboxInput(body, existing);
  } catch (e) {
    if (e instanceof ValidationError) return err(c, 400, "validation", e.message, e.field);
    throw e;
  }
  const blocked = await checkForwarding(c, input, existing);
  if (blocked) return blocked;
  await c.env.DB.prepare(
    `UPDATE mappings SET name=?, description=?, status=?, mode=?, kind=?, sender_email=?, sender_name=?, sender_domain=?, subject_template=?,
       reply_to_field=?, forward_rules=?, forward_match=?, forward_enabled=?, forward_provider=?, forward_to=?, allowed_origins=?, honeypot_field=?, turnstile_secret=?, rate_limit_max=?,
       rate_limit_window=?, daily_limit=?, retention_days=?, drop_response=?, updated_at=? WHERE id=?`,
  )
    .bind(
      input.name, input.description, input.status, input.mode, input.kind, input.sender_email, input.sender_name, input.sender_email.split("@")[1] ?? "",
      input.subject_template, input.reply_to_field, JSON.stringify(input.forward_rules), input.forward_match, input.forward_enabled ? 1 : 0, input.forward_provider, JSON.stringify(input.forward_to),
      JSON.stringify(input.allowed_origins), input.honeypot_field, input.turnstile_secret ?? existing._turnstile_secret,
      input.rate_limit_max, input.rate_limit_window, input.daily_limit, input.retention_days, input.drop_response,
      Date.now(), existing.id,
    )
    .run();
  if (input.honeypot_field !== existing.honeypot_field) await setSpamTrap(c.env, existing.id, input.honeypot_field);
  // An address taken off the list is no longer a relay any rule can name.
  for (const gone of existing.forward_to.filter((a) => !input.forward_to.includes(a))) await forgetTarget(c.env, existing.id, emailTargetId(gone));
  return c.json({ ok: true, inbox: publicInbox((await getInboxById(c.env, existing.id))!) });
});

admin.delete("/inboxes/:id", async (c) => {
  const id = c.req.param("id");
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM messages WHERE mapping_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM api_keys WHERE mapping_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM destinations WHERE mapping_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM inbox_rules WHERE inbox_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM mappings WHERE id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

/** Puts a sample message in the inbox and, if the inbox forwards, emails it too (the answer says how that went). */
admin.post("/inboxes/:id/send-test", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  if (!m) return err(c, 404, "not_found", "Inbox not found");
  const fields: [string, string][] = [
    ["name", "Test Visitor"],
    [m.reply_to_field || "email", "visitor@example.com"],
    ["message", "This is a test message sent from the dashboard. If you can read this, the inbox works end to end."],
  ];
  const origin = new URL(c.req.url).origin;
  // One try at everything, conditions ignored: this is how people check a new setup, and they're watching.
  const accepted = await acceptMessage(c.env, m, jsonRequest(fields), {
    visitorHash: null, country: null, origin, userAgent: "MailLess dashboard", authVia: "dashboard", isTest: true, startedAt: Date.now(),
  }, origin, { once: true, ignoreRules: true });
  const results = await accepted.relay();
  const email = results.find((r) => r.type === "email");
  if (email && !email.success) {
    return c.json({ ok: false, record_id: accepted.id, error: { code: email.error_code ?? "relay_failed", message: email.error ?? "The message was stored but couldn't be relayed." } }, 502);
  }
  const others = results.filter((r) => r.type !== "email");
  return c.json({ ok: true, record_id: accepted.id, forwarded: !!email?.success, destinations: { attempted: others.length, failed: others.filter((r) => !r.success).length } });
});

// ---- destinations (chat and push) -------------------------------------------------------------

admin.post("/inboxes/:id/destinations", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  if (!m) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as { type?: unknown; name?: unknown; config?: unknown; rules?: unknown; mode?: unknown } | null;
  if (typeof body?.type !== "string" || !(DESTINATION_TYPES as string[]).includes(body.type)) return err(c, 400, "validation", "Choose Discord, Slack, Telegram, ntfy or Webhook.", "type");
  const parsed = parseDestinationConfig(body.type, body.config);
  if (!parsed.ok) return err(c, 400, "validation", parsed.message, parsed.field);
  const refused = await notIncluded(c, `relay:${body.type as DestinationType}`);
  if (refused) return refused;
  if (body.type === "webhook" && new URL((parsed.config as { url: string }).url).host === new URL(c.req.url).host) {
    return err(c, 400, "validation", "A webhook can't point back at this MailLess: it would send messages to itself.", "url");
  }
  const rules = parseRules(body.rules);
  if (!rules.ok) return err(c, 400, "validation", rules.message, "rules");
  if ((await destinationRows(c.env, m.id)).length >= MAX_DESTINATIONS_PER_INBOX) return err(c, 400, "too_many_destinations", `At most ${MAX_DESTINATIONS_PER_INBOX} destinations per inbox.`);
  const id = uuid();
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : parsed.defaultName;
  await c.env.DB.prepare("INSERT INTO destinations (id, mapping_id, type, name, summary, config, enabled, rules, routing_mode, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)")
    .bind(id, m.id, body.type, name, parsed.summary, await sealConfig(c.env, id, parsed.config), JSON.stringify(rules.rules), body.mode === "rule_only" ? "rule_only" : "all", Date.now())
    .run();
  const row = await c.env.DB.prepare("SELECT * FROM destinations WHERE id = ?").bind(id).first<DestinationRow>();
  return c.json({ ok: true, destination: rowToDestination(row!) }, 201);
});

/** Name, on/off and rules can change. The credentials can't: to use different ones, remove the destination and add it again. */
admin.patch("/inboxes/:id/destinations/:did", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM destinations WHERE id = ? AND mapping_id = ?").bind(c.req.param("did"), c.req.param("id")).first<DestinationRow>();
  if (!row) return err(c, 404, "not_found", "Destination not found");
  const body = (await c.req.json().catch(() => null)) as { name?: unknown; enabled?: unknown; rules?: unknown; mode?: unknown } | null;
  const mode = body?.mode === "all" || body?.mode === "rule_only" ? body.mode : row.routing_mode;
  const rules = body?.rules === undefined ? null : parseRules(body.rules);
  if (rules && !rules.ok) return err(c, 400, "validation", rules.message, "rules");
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : row.name;
  const enabled = typeof body?.enabled === "boolean" ? (body.enabled ? 1 : 0) : row.enabled;
  await c.env.DB.prepare("UPDATE destinations SET name = ?, enabled = ?, rules = ?, routing_mode = ? WHERE id = ?")
    .bind(name, enabled, rules?.ok ? JSON.stringify(rules.rules) : row.rules, mode, row.id)
    .run();
  return c.json({ ok: true, destination: rowToDestination((await c.env.DB.prepare("SELECT * FROM destinations WHERE id = ?").bind(row.id).first<DestinationRow>())!) });
});

admin.delete("/inboxes/:id/destinations/:did", async (c) => {
  const gone = await c.env.DB.prepare("DELETE FROM destinations WHERE id = ? AND mapping_id = ?").bind(c.req.param("did"), c.req.param("id")).run();
  if (gone.meta.changes) await forgetTarget(c.env, c.req.param("id"), c.req.param("did"));
  return c.json({ ok: true });
});

/** Sends a sample notification to this one destination now (even if it is switched off or its rules wouldn't match). */
admin.post("/inboxes/:id/destinations/:did/test", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  const row = m && (await c.env.DB.prepare("SELECT * FROM destinations WHERE id = ? AND mapping_id = ?").bind(c.req.param("did"), m.id).first<DestinationRow>());
  if (!m || !row) return err(c, 404, "not_found", "Destination not found");
  const fields: [string, string][] = [["title", "Test notification"], ["message", "If you can read this, this destination works."], ["status", "ok"], ["source", "MailLess"]];
  const { outcome } = await deliverRow(c.env, row, noticeFrom({ inboxName: m.name, kind: m.kind, subject: "Test notification", fields, url: `${new URL(c.req.url).origin}/mail/inbox/${m.id}`, at: Date.now() }));
  if (!outcome.ok) return err(c, 502, "delivery_failed", outcome.error);
  return c.json({ ok: true });
});

// ---- email addresses as relay targets ----------------------------------------------------------
// Each address on the email relay is routed and switched on or off on its own. (The address goes in the body, not the
// path.) The sender they share is set with PATCH /inboxes/:id.

type AddressBody = { address?: unknown; mode?: unknown; enabled?: unknown; sender_email?: unknown; sender_name?: unknown; forward_provider?: unknown } | null;

/**
 * Saves the list of addresses and how each is set up. While forwarding was off every address counted as off, so turning
 * it on again keeps the others that way.
 */
async function saveAddresses(env: Env, inbox: InternalInbox, input: InboxInput, modes: InternalInbox["forward_modes"]) {
  await env.DB.prepare("UPDATE mappings SET forward_to = ?, forward_enabled = ?, forward_modes = ?, forward_provider = ?, sender_email = ?, sender_name = ?, sender_domain = ?, updated_at = ? WHERE id = ?")
    .bind(JSON.stringify(input.forward_to), input.forward_enabled ? 1 : 0, JSON.stringify(modes), input.forward_provider, input.sender_email, input.sender_name, input.sender_email.split("@")[1] ?? "", Date.now(), inbox.id)
    .run();
}

const switchedOff = (inbox: InternalInbox): InternalInbox["forward_modes"] =>
  inbox.forward_enabled ? { ...inbox.forward_modes } : Object.fromEntries(inbox.forward_to.map((a) => [a, { ...inbox.forward_modes[a], off: true }]));

const withMode = (set: { mode?: "rule_only"; off?: boolean } | undefined, mode: unknown, enabled: unknown) => ({
  ...(mode === "rule_only" || (mode === undefined && set?.mode) ? { mode: "rule_only" as const } : {}),
  ...(enabled === false || (enabled === undefined && set?.off) ? { off: true } : {}),
});

async function putAddress(c: Context<{ Bindings: Env }>, adding: boolean) {
  const inbox = await getInboxById(c.env, c.req.param("id") ?? "");
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as AddressBody;
  const address = typeof body?.address === "string" ? body.address.trim().toLowerCase() : "";
  const known = inbox.forward_to.includes(address);
  if (!adding && !known) return err(c, 404, "not_found", "That address isn't on this inbox.", "address");
  if (adding && !isEmail(address)) return err(c, 400, "validation", "Enter a valid email address.", "address");
  if (adding && known) return err(c, 400, "validation", "That address is already a relay here.", "address");

  const modes = switchedOff(inbox);
  modes[address] = withMode(modes[address], body?.mode === "all" || body?.mode === "rule_only" ? body.mode : undefined, adding ? true : body?.enabled);
  if (body?.mode === "all") delete modes[address].mode;
  const to = adding ? [...inbox.forward_to, address] : inbox.forward_to;
  const turningOn = adding || body?.enabled === true;
  let input: InboxInput;
  try {
    input = parseInboxInput({
      forward_to: to, forward_enabled: turningOn || inbox.forward_enabled,
      sender_email: body?.sender_email ?? inbox.sender_email, sender_name: body?.sender_name ?? inbox.sender_name, forward_provider: body?.forward_provider ?? inbox.forward_provider,
    }, inbox);
  } catch (e) {
    if (e instanceof ValidationError) return err(c, 400, "validation", e.message, e.field);
    throw e;
  }
  // Only this address has to be one that can be sent to; the others are as they were.
  if (turningOn) {
    const blocked = await checkForwarding(c, { ...input, forward_to: [address] }, { ...inbox, forward_to: inbox.forward_to.filter((a) => a !== address) });
    if (blocked) return blocked;
  }
  for (const [a, set] of Object.entries(modes)) if (!to.includes(a) || !Object.keys(set).length) delete modes[a];
  await saveAddresses(c.env, inbox, input, modes);
  return c.json({ ok: true, inbox: publicInbox((await getInboxById(c.env, inbox.id))!) }, adding ? 201 : 200);
}

admin.post("/inboxes/:id/addresses", (c) => putAddress(c, true));
admin.patch("/inboxes/:id/addresses", (c) => putAddress(c, false));

admin.delete("/inboxes/:id/addresses", async (c) => {
  const inbox = await getInboxById(c.env, c.req.param("id"));
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as AddressBody;
  const address = typeof body?.address === "string" ? body.address.trim().toLowerCase() : "";
  if (!inbox.forward_to.includes(address)) return err(c, 404, "not_found", "That address isn't on this inbox.", "address");
  const forward_to = inbox.forward_to.filter((a) => a !== address);
  const modes = { ...inbox.forward_modes };
  delete modes[address];
  await saveAddresses(c.env, inbox, { ...inbox, forward_to, forward_enabled: inbox.forward_enabled && forward_to.length > 0 }, modes);
  await forgetTarget(c.env, inbox.id, emailTargetId(address));
  return c.json({ ok: true });
});

/** Sends a sample email to this one address now, whether or not it is switched on. */
admin.post("/inboxes/:id/addresses/test", async (c) => {
  const inbox = await getInboxById(c.env, c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as AddressBody;
  const address = typeof body?.address === "string" ? body.address.trim().toLowerCase() : "";
  if (!inbox || !inbox.forward_to.includes(address)) return err(c, 404, "not_found", "That address isn't on this inbox.");
  if (!inbox.sender_email) return err(c, 400, "validation", "Choose the address emails are sent from first.", "sender_email");
  const fields: [string, string][] = [["message", "If you can read this, this relay works."]];
  const composed = composeSubmission(inbox, fields, { recordId: "test", origin: new URL(c.req.url).origin, country: null, at: Date.now(), isTest: true, event: null });
  try {
    await sendMail(c.env, { provider: inbox.forward_provider, from: inbox.sender_email, fromName: inbox.sender_name || inbox.name, to: [address], composed });
  } catch (e) {
    return err(c, 502, "delivery_failed", describeError(e).message);
  }
  return c.json({ ok: true });
});

// ---- rules ---------------------------------------------------------------------------------

/** The ids a relay rule may name on this inbox. */
async function targetIds(env: Env, inbox: InternalInbox): Promise<Set<string>> {
  return new Set([...emailTargets(inbox).map((t) => t.id), ...(await destinationRows(env, inbox.id)).map((r) => r.id)]);
}

function ruleError(c: Parameters<typeof err>[0], e: unknown) {
  if (e instanceof ValidationError) return err(c, 400, "validation", e.message, e.field);
  throw e;
}

admin.get("/inboxes/:id/rules", async (c) => {
  const inbox = await getInboxById(c.env, c.req.param("id"));
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  return c.json({ ok: true, rules: await listRules(c.env, inbox.id) });
});

admin.post("/inboxes/:id/rules", async (c) => {
  const inbox = await getInboxById(c.env, c.req.param("id"));
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  const body = await c.req.json().catch(() => null);
  try {
    const input = parseRuleInput(body, await targetIds(c.env, inbox));
    if (ofStage(await listRules(c.env, inbox.id), input.stage).length >= MAX_RULES_PER_STAGE) {
      return err(c, 400, "too_many_rules", `At most ${MAX_RULES_PER_STAGE} rules in a stage.`);
    }
    return c.json({ ok: true, rule: await createRule(c.env, inbox.id, input) }, 201);
  } catch (e) {
    return ruleError(c, e);
  }
});

/** Runs a draft over the latest stored messages, without saving anything. Also lists the fields they have. */
admin.post("/inboxes/:id/rules/test", async (c) => {
  const inbox = await getInboxById(c.env, c.req.param("id"));
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as { match_type?: unknown; conditions?: unknown } | null;
  const given = Array.isArray(body?.conditions) ? (body.conditions as Condition[]).slice(0, MAX_CONDITIONS) : [];
  const complete = given.every((x) => typeof x?.field === "string" && typeof x.value === "string" && !conditionProblem(x));
  return c.json({ ok: true, ...(await testRule(c.env, inbox, { match_type: body?.match_type === "any" ? "any" : "all", conditions: complete ? given : [] })) });
});

/** The order drop and spam / archive rules are checked in: `ids` lists a stage's rules, first one first. */
admin.put("/inboxes/:id/rules/order", async (c) => {
  const inbox = await getInboxById(c.env, c.req.param("id"));
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as { stage?: unknown; ids?: unknown } | null;
  const stage = RULE_STAGES.find((s) => s === body?.stage);
  const ids = Array.isArray(body?.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
  const mine = stage ? ofStage(await listRules(c.env, inbox.id), stage).map((r) => r.id) : [];
  if (!stage || ids.length !== mine.length || !mine.every((id) => ids.includes(id))) {
    return err(c, 400, "validation", "The rules have changed. Reload and try again.", "ids");
  }
  if (ids.length) await c.env.DB.batch(ids.map((id, i) => c.env.DB.prepare("UPDATE inbox_rules SET priority = ? WHERE id = ? AND inbox_id = ?").bind(i + 1, id, inbox.id)));
  return c.json({ ok: true });
});

admin.patch("/inboxes/:id/rules/:ruleId", async (c) => {
  const inbox = await getInboxById(c.env, c.req.param("id"));
  const rule = inbox && (await listRules(c.env, inbox.id)).find((r) => r.id === c.req.param("ruleId"));
  if (!inbox || !rule) return err(c, 404, "not_found", "Rule not found");
  const body = await c.req.json().catch(() => null);
  try {
    const next = parseRuleInput(body, await targetIds(c.env, inbox), rule);
    await c.env.DB.prepare("UPDATE inbox_rules SET name = ?, enabled = ?, match_type = ?, conditions_json = ?, action_json = ? WHERE id = ? AND inbox_id = ?")
      .bind(next.name, next.enabled ? 1 : 0, next.match_type, JSON.stringify(next.conditions), JSON.stringify(next.action), rule.id, inbox.id)
      .run();
    // The setting follows the spam trap rule, so the form's sample code and the message view name the same field.
    if (rule.id === trapRuleId(inbox.id) && trapFieldOf(next.conditions) !== inbox.honeypot_field) {
      await c.env.DB.prepare("UPDATE mappings SET honeypot_field = ?, updated_at = ? WHERE id = ?").bind(trapFieldOf(next.conditions), Date.now(), inbox.id).run();
    }
    return c.json({ ok: true });
  } catch (e) {
    return ruleError(c, e);
  }
});

admin.delete("/inboxes/:id/rules/:ruleId", async (c) => {
  const id = c.req.param("id");
  const ruleId = c.req.param("ruleId");
  const gone = await c.env.DB.prepare("DELETE FROM inbox_rules WHERE id = ? AND inbox_id = ?").bind(ruleId, id).run();
  // The spam trap rule and the setting that made it go together, so a form's sample code stops asking for the field.
  if (gone.meta.changes && ruleId === trapRuleId(id)) await c.env.DB.prepare("UPDATE mappings SET honeypot_field = '', updated_at = ? WHERE id = ?").bind(Date.now(), id).run();
  return c.json({ ok: true });
});

// ---- API keys ------------------------------------------------------------------------------

async function createKey(env: Env, inboxId: string, name: string, scope: KeyScope = "send"): Promise<string> {
  const key = `cmfr_${randomToken(32)}`;
  await env.DB.prepare("INSERT INTO api_keys (id, mapping_id, name, scope, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(uuid(), inboxId, name.slice(0, 60), scope, key.slice(0, 11), await sha256Hex(key), Date.now())
    .run();
  return key;
}

admin.post("/inboxes/:id/keys", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  if (!m) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as { name?: unknown; scope?: unknown } | null;
  const scope: KeyScope = body?.scope === "read" ? "read" : body?.scope === "hook" ? "hook" : "send";
  // A website form is posted to straight from visitors' browsers; only read keys make sense for it.
  if (scope !== "read" && m.mode === "browser") return err(c, 400, "validation", "Website inboxes are posted to from the browser and don't use send keys. Create a read key instead.", "scope");
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim() : scope === "read" ? "Read key" : scope === "hook" ? "URL key" : "API key";
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE mapping_id = ? AND revoked_at IS NULL").bind(m.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= 10) return err(c, 400, "too_many_keys", "Revoke an unused key first (max 10 active keys per inbox).");
  const key = await createKey(c.env, m.id, name, scope);
  return c.json({ ok: true, api_key: key }, 201);
});

/** Signed webhooks. Set (paste) or generate a secret; a generated one is returned once, never again. */
admin.put("/inboxes/:id/signing", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  if (!m) return err(c, 404, "not_found", "Inbox not found");
  if (m.mode !== "server") return err(c, 400, "validation", "Signed webhooks are for inboxes that use secret keys.", "scheme");
  const body = (await c.req.json().catch(() => null)) as { scheme?: unknown; secret?: unknown } | null;
  const scheme = body?.scheme;
  const known = SIGNING_SCHEMES.find((s) => s === scheme);
  if (!known) return err(c, 400, "validation", `scheme must be one of ${SIGNING_SCHEMES.join(", ")}.`, "scheme");
  const refused = await notIncluded(c, "signing");
  if (refused) return refused;
  const pasted = typeof body?.secret === "string" ? body.secret.trim() : "";
  // Stripe makes its own secret: there is nothing to generate on this side.
  if (!pasted && known === "stripe") return err(c, 400, "validation", "Paste the signing secret Stripe shows for the endpoint (whsec_…).", "secret");
  if (pasted && !validSecret(known, pasted)) return err(c, 400, "validation", known === "standard" ? "That isn't a valid signing secret. It should look like whsec_ followed by base64." : known === "stripe" ? "That isn't a Stripe signing secret. It starts with whsec_." : "That secret isn't usable.", "secret");
  const secret = pasted || generateSigningSecret(known);
  await c.env.DB.prepare("UPDATE mappings SET signing_scheme = ?, signing_secret = ?, updated_at = ? WHERE id = ?")
    .bind(known, await seal(c.env, secret, `signing:${m.id}`), Date.now(), m.id)
    .run();
  return c.json({ ok: true, ...(pasted ? {} : { secret }) });
});

admin.delete("/inboxes/:id/signing", async (c) => {
  await c.env.DB.prepare("UPDATE mappings SET signing_scheme = '', signing_secret = '', updated_at = ? WHERE id = ?").bind(Date.now(), c.req.param("id")).run();
  return c.json({ ok: true });
});

admin.delete("/inboxes/:id/keys/:keyId", async (c) => {
  await c.env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND mapping_id = ? AND revoked_at IS NULL")
    .bind(Date.now(), c.req.param("keyId"), c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

// ---- messages ------------------------------------------------------------------------------

type MessageRow = SourceRow & {
  id: string; inbox_id: string; read_at: number | null; starred: number; archived_at: number | null;
  error_message: string | null; forward_status: MessageRecord["forward_status"]; forward_to: string; forward_error_code: string | null; forward_error_message: string | null;
  forward_held: number; deliveries: string;
  email_id: string | null; visitor_hash: string | null; country: string | null; origin: string | null; user_agent: string | null;
  duration_ms: number | null; created_at: number; inbox_name?: string; inbox_slug?: string; inbox_kind?: MessageRecord["inbox_kind"];
};

const MESSAGE_COLUMNS =
  "m.id, m.mapping_id AS inbox_id, m.status, m.is_test, m.read_at, m.starred, m.archived_at, m.error_code, m.error_message, m.subject, m.reply_to, m.payload, " +
  "m.headers, m.body, m.body_gz, m.body_key, m.body_size, m.forward_status, m.forward_to, m.forward_error_code, m.forward_error_message, m.forward_held, m.deliveries, m.email_id, m.visitor_hash, m.country, m.origin, m.user_agent, " +
  "m.auth_via, m.content_type, m.event, m.duration_ms, m.created_at, mp.name AS inbox_name, mp.slug AS inbox_slug, mp.kind AS inbox_kind";
const MESSAGE_FROM = "FROM messages m JOIN mappings mp ON mp.id = m.mapping_id";

/** Every inbox by id, for reading messages (which needs each one's own settings). */
async function allInboxes(env: Env): Promise<Map<string, InternalInbox>> {
  const mine = ownedBy(env);
  const rows = (await env.DB.prepare(`SELECT * FROM mappings WHERE ${mine.sql}`).bind(...mine.args).all<InboxRow>()).results;
  return new Map(rows.map((r) => [r.id, rowToInbox(r)]));
}

/** Stored rows as the messages the API shows. `preview` shortens long fields (lists). */
async function toRecords(env: Env, rows: MessageRow[], opts: { preview?: boolean; headers?: boolean } = {}): Promise<MessageRecord[]> {
  if (!rows.length) return [];
  const parse = <T>(s: string, fallback: T): T => { try { return JSON.parse(s) as T; } catch { return fallback; } };
  const [inboxes, jobs] = await Promise.all([allInboxes(env), jobsFor(env, rows.map((r) => r.id))]);
  return Promise.all(rows.map(async (r) => {
    const { read_at, archived_at, headers, body: _body, body_gz: _gz, body_key: _key, body_size: _size, payload_gz: _packed, ...rest } = r;
    void _body; void _gz; void _key; void _size; void _packed;
    const view = (opts.preview ? storedPreview(r) : null) ?? (await viewRow(env, r, inboxes.get(r.inbox_id)!));
    return {
      ...rest,
      ...(opts.headers ? { headers: parseHeaders(headers) } : {}),
      subject: view.subject, reply_to: view.reply_to, content_type: view.content_type, event: view.event,
      payload: opts.preview ? previewOf(view.fields) : view.fields,
      archived: archived_at !== null, is_test: !!r.is_test, read: read_at !== null, starred: !!r.starred,
      ...withJobs({ forward_status: r.forward_status, forward_to: parse<string[]>(r.forward_to, []), forward_held: !!r.forward_held, forward_error_code: r.forward_error_code, forward_error_message: r.forward_error_message, deliveries: parse<MessageRecord["deliveries"]>(r.deliveries, []) }, jobs.get(r.id)),
    };
  }));
}

/**
 * Search looks through the stored requests (compressed ones, over 16 KB, aren't searchable). A body holds the text as it
 * was sent, so the term is also looked for the way JSON and form encoding would have written it.
 */
function searchClause(term: string): { sql: string; args: string[] } {
  const forms = [...new Set([term, JSON.stringify(term).slice(1, -1), new URLSearchParams({ q: term }).toString().slice(2)])];
  const has = (column: string) => `instr(lower(${column}), lower(?)) > 0`;
  return {
    sql: `(${has("m.payload")} OR ${has("m.subject")} OR (m.body_gz = 0 AND typeof(m.body) = 'text' AND (${forms.map(() => has("m.body")).join(" OR ")})))`,
    args: [term, term, ...forms],
  };
}

/** Folders: `inbox` (accepted and not archived, default), `archived`, `all` (both), `starred`, `spam` (filtered + honeypot), `failed` (a relay is failing). Optionally limited to one inbox. */
admin.get("/messages", async (c) => {
  const q = c.req.query();
  const mine = ownedBy(c.env, "mp.user_id");
  const where: string[] = [mine.sql];
  const args: unknown[] = [...mine.args];
  const folder = q.folder ?? "inbox";
  if (folder === "spam") where.push("m.status <> 'received'");
  else {
    where.push("m.status = 'received'");
    if (folder === "starred") where.push("m.starred = 1");
    else if (folder === "archived") where.push("m.archived_at IS NOT NULL");
    else if (folder === "failed") where.push(relayFailedSql("m"));
    else if (folder !== "all") where.push("m.archived_at IS NULL");
  }
  if (q.inbox) { where.push("m.mapping_id = ?"); args.push(q.inbox); }
  if (q.unread === "1") where.push("m.read_at IS NULL");
  if (q.search) {
    const search = searchClause(q.search);
    where.push(search.sql);
    args.push(...search.args);
  }
  if (q.before) { where.push("m.created_at < ?"); args.push(Number(q.before)); }
  const limit = Math.min(100, Math.max(1, Number(q.limit ?? 25) || 25));
  const sql = `SELECT ${MESSAGE_COLUMNS} ${MESSAGE_FROM} WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC LIMIT ?`;
  const rows = (await c.env.DB.prepare(sql).bind(...args, limit + 1).all<MessageRow>()).results;
  // A row with a preview is listed from it, so its body in the bucket costs this page nothing.
  const kept = rows.slice(0, Math.min(limit, pageThatFits(rows.map((r) => (storedPreview(r) ? { body: r.payload, body_gz: 0 } : r)))));
  const page = await toRecords(c.env, kept, { preview: true });
  return c.json({ ok: true, messages: page, next_before: rows.length > page.length ? page[page.length - 1].created_at : null });
});

admin.get("/messages/:id", async (c) => {
  const mine = ownedBy(c.env, "mp.user_id");
  const r = await c.env.DB.prepare(`SELECT ${MESSAGE_COLUMNS}, m.payload_gz ${MESSAGE_FROM} WHERE m.id = ? AND ${mine.sql}`).bind(c.req.param("id"), ...mine.args).first<MessageRow>();
  if (!r) return err(c, 404, "not_found", "Message not found");
  const [message] = await toRecords(c.env, [r], { headers: true });
  return c.json({ ok: true, message, delivery_log: await deliveryLogs(c.env, r.id) });
});

/** Mark read/unread, star/unstar, archive, or move into and out of Spam. */
admin.patch("/messages/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as { read?: unknown; starred?: unknown; spam?: unknown; archived?: unknown } | null;
  const sets: string[] = [];
  const args: unknown[] = [];
  if (body?.read !== undefined) {
    if (typeof body.read !== "boolean") return err(c, 400, "validation", "read must be true or false", "read");
    sets.push(body.read ? "read_at = COALESCE(read_at, ?)" : "read_at = NULL");
    if (body.read) args.push(Date.now());
  }
  if (body?.starred !== undefined) {
    if (typeof body.starred !== "boolean") return err(c, 400, "validation", "starred must be true or false", "starred");
    sets.push("starred = ?");
    args.push(body.starred ? 1 : 0);
  }
  if (body?.archived !== undefined) {
    if (typeof body.archived !== "boolean") return err(c, 400, "validation", "archived must be true or false", "archived");
    sets.push(body.archived ? "archived_at = COALESCE(archived_at, ?)" : "archived_at = NULL");
    if (body.archived) args.push(Date.now());
  }
  if (body?.spam !== undefined && typeof body.spam !== "boolean") return err(c, 400, "validation", "spam must be true or false", "spam");
  if (sets.length === 0 && body?.spam === undefined) return err(c, 400, "nothing_to_save", "Nothing to change.");
  const row = await c.env.DB.prepare("SELECT status, error_code FROM messages WHERE id = ?").bind(id).first<{ status: string; error_code: string | null }>();
  if (!row) return err(c, 404, "not_found", "Message not found");
  if (body?.spam === false && row.error_code === "invalid_signature") {
    return err(c, 400, "not_rescuable", "This request failed its signature check, so its content can't be trusted. It stays in Spam.", "spam");
  }
  if (sets.length) await c.env.DB.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`).bind(...args, id).run();
  if (body?.spam === true) await markSpam(c.env, [id]);
  if (body?.spam === false) await releaseSpam(c.env, [id]);
  return c.json({ ok: true });
});

/** Bulk actions on a selection from the list. At most 200 at a time; spam rows can only be deleted or released. */
admin.post("/messages/bulk", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown; action?: unknown } | null;
  const asked = Array.isArray(body?.ids) ? [...new Set(body.ids.filter((x): x is string => typeof x === "string"))] : [];
  if (asked.length === 0 || asked.length > 200) return err(c, 400, "validation", "Select between 1 and 200 messages.", "ids");
  const ids = await ownMessageIds(c.env, asked);
  const now = Date.now();
  /** `UPDATE … WHERE … id IN (these)`, a slice at a time. */
  const each = async (sql: (marks: string) => string, ...first: unknown[]) => {
    for (const part of slices(ids)) await c.env.DB.prepare(sql(part.map(() => "?").join(","))).bind(...first, ...part).run();
  };
  switch (body?.action) {
    case "read": await each((m) => `UPDATE messages SET read_at = COALESCE(read_at, ?) WHERE status = 'received' AND id IN (${m})`, now); break;
    case "unread": await each((m) => `UPDATE messages SET read_at = NULL WHERE status = 'received' AND id IN (${m})`); break;
    case "star": await each((m) => `UPDATE messages SET starred = 1 WHERE status = 'received' AND id IN (${m})`); break;
    case "archive": await each((m) => `UPDATE messages SET archived_at = COALESCE(archived_at, ?) WHERE status = 'received' AND id IN (${m})`, now); break;
    case "unarchive": await each((m) => `UPDATE messages SET archived_at = NULL WHERE id IN (${m})`); break;
    case "delete": await each((m) => `DELETE FROM messages WHERE id IN (${m})`); break;
    // These answer with how many actually moved: failed signature checks can't be released.
    case "spam": return c.json({ ok: true, count: await markSpam(c.env, ids) });
    case "not_spam": return c.json({ ok: true, count: await releaseSpam(c.env, ids) });
    default: return err(c, 400, "validation", "action must be read, unread, star, archive, unarchive, delete, spam or not_spam.", "action");
  }
  return c.json({ ok: true, count: ids.length });
});

/**
 * Raw pages for exporting. The Worker only pages through rows; the dashboard turns them into CSV or JSON in the browser, so
 * a big export costs no CPU here (Workers Free allows 10 ms) and the column list (every field name ever seen) falls out of the
 * data. `before` is the opaque cursor from the previous page.
 */
admin.get("/export", async (c) => {
  const refused = await notIncluded(c, "export");
  if (refused) return refused;
  const q = c.req.query();
  const mine = ownedMessages(c.env, "m.mapping_id");
  const where: string[] = [mine.sql];
  const args: unknown[] = [...mine.args];
  const folder = q.folder ?? "inbox";
  if (folder === "inbox") where.push("m.status = 'received'");
  else if (folder === "spam") where.push("m.status <> 'received'");
  else if (folder !== "all") return err(c, 400, "validation", "folder must be inbox, spam or all.", "folder");
  if (q.inbox) { where.push("m.mapping_id = ?"); args.push(q.inbox); }
  let total: number | undefined;
  if (!q.before) {
    total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE ${where.join(" AND ")}`).bind(...args).first<{ n: number }>())?.n ?? 0;
  } else {
    const [at, id] = q.before.split(":");
    if (!/^\d+$/.test(at ?? "") || !id) return err(c, 400, "validation", "Bad cursor.", "before");
    where.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    args.push(Number(at), Number(at), id);
  }
  const limit = Math.min(1000, Math.max(1, Number(q.limit ?? 500) || 500));
  type ExportSource = SourceRow & { id: string; inbox_id: string; inbox_name: string; read_at: number | null; starred: number; forward_status: string | null; country: string | null; origin: string | null; created_at: number };
  const rows = (await c.env.DB.prepare(
    `SELECT m.id, m.mapping_id AS inbox_id, mp.name AS inbox_name, m.read_at, m.starred, ${emailStateSql("m")} AS forward_status, m.country, m.origin, m.created_at,
       ${SOURCE_COLUMNS.map((col) => `m.${col}`).join(", ")}
     FROM messages m JOIN mappings mp ON mp.id = m.mapping_id WHERE ${where.join(" AND ")}
     ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
  ).bind(...args, limit + 1).all<ExportSource>()).results;
  // Old long messages are handed over still compressed, so only stored requests count against the page's size.
  const page = rows.slice(0, Math.min(limit, pageThatFits(rows.map((r) => ({ body: r.body, body_gz: r.body_gz, body_key: r.body_key, body_size: r.body_size })), 1024 * 1024, 40)));
  const inboxes = await allInboxes(c.env);
  const out = await Promise.all(page.map(async (r) => {
    const view = r.body === null && !r.body_key ? null : await viewRow(c.env, r, inboxes.get(r.inbox_id)!);
    return {
      id: r.id, inbox_name: r.inbox_name, status: r.status, read_at: r.read_at, starred: r.starred,
      subject: view?.subject ?? r.subject, reply_to: view ? view.reply_to : r.reply_to,
      payload: view ? JSON.stringify(view.fields) : r.payload, payload_gz: view ? null : (r.payload_gz ?? null),
      forward_status: r.forward_status, country: r.country, origin: r.origin, created_at: r.created_at,
    };
  }));
  const last = page[page.length - 1];
  return c.json({ ok: true, total, rows: out, next_before: rows.length > page.length && last ? `${last.created_at}:${last.id}` : null });
});

/** "Mark all as read", for everything or for one inbox. */
admin.post("/messages/read-all", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { inbox?: unknown } | null;
  const inbox = typeof body?.inbox === "string" && body.inbox ? body.inbox : null;
  const mine = ownedMessages(c.env);
  await c.env.DB.prepare(`UPDATE messages SET read_at = ? WHERE read_at IS NULL AND status = 'received' AND ${mine.sql}${inbox ? " AND mapping_id = ?" : ""}`)
    .bind(...[Date.now(), ...mine.args, ...(inbox ? [inbox] : [])])
    .run();
  return c.json({ ok: true });
});

admin.delete("/messages/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

/** Who a message's email didn't reach, if it is failing: sending it again goes to them. */
async function failedEmail(env: Env, messageId: string): Promise<string | undefined> {
  const job = await env.DB.prepare("SELECT name FROM relay_jobs WHERE message_id = ? AND relay_id = 'email' AND state = 'failed'").bind(messageId).first<{ name: string }>();
  return job?.name;
}

/** Sends a stored message by email (again, or for the first time). Ends any automatic retries still scheduled. */
admin.post("/messages/:id/forward", async (c) => {
  const m = await loadForRelay(c.env, c.req.param("id")).catch((e: Error) => e);
  if (m instanceof Error) return err(c, 502, "body_unavailable", m instanceof MissingBodyError ? m.message : "The message couldn't be fetched from R2. Try again.");
  if (!m) return err(c, 404, "not_found", "Message not found");
  if (m.status !== "received") return err(c, 400, "not_forwardable", "Only messages in the inbox can be relayed, not spam.");
  if (!canForward(m.inbox)) return err(c, 400, "forwarding_off", "The email relay isn't set up for this inbox. Turn it on in the inbox's Relay tab.");
  const email = (await availableRelays(c.env, m.inbox, await failedEmail(c.env, m.id))).filter((p) => p.relay_id === EMAIL_RELAY);
  const [out] = await retryByHand(c.env, m, email, new URL(c.req.url).origin);
  if (!out.success) return c.json({ ok: false, error: { code: out.error_code ?? "relay_failed", message: out.error ?? "Couldn't send the message." } }, 502);
  return c.json({ ok: true, forward_to: email[0].to });
});

/**
 * Retries a stored message by hand, whatever the relays' conditions say. With `target_id`, to that one relay (`email`,
 * or a destination, even if switched off); without, to every enabled webhook. Answers with what each one said.
 */
admin.post("/messages/:id/replay", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { target_id?: unknown } | null;
  const target = typeof body?.target_id === "string" ? body.target_id : "";
  const m = await loadForRelay(c.env, c.req.param("id")).catch((e: Error) => e);
  if (m instanceof Error) return err(c, 502, "body_unavailable", m instanceof MissingBodyError ? m.message : "The message couldn't be fetched from R2. Try again.");
  if (!m) return err(c, 404, "not_found", "Message not found");
  if (m.status !== "received") return err(c, 400, "not_forwardable", "Only messages in the inbox can be relayed, not spam.");
  const relays = (await availableRelays(c.env, m.inbox, await failedEmail(c.env, m.id))).filter((p) => (target ? p.relay_id === target : !p.held && p.type === "webhook"));
  if (!relays.length) {
    return target ? err(c, 404, "not_found", "Relay not found") : err(c, 400, "no_targets", "This inbox has no webhook relay switched on. Add one in the inbox's Relay tab.");
  }
  const refused = relays.some((p) => p.type === "webhook") ? await notIncluded(c, "replay") : null;
  if (refused) return refused;
  const results = await retryByHand(c.env, m, relays, new URL(c.req.url).origin);
  return c.json({
    ok: true,
    rebuilt: originalFor(m).rebuilt,
    results: results.map((r) => ({ target_id: r.relay_id, type: r.type, name: r.name, success: r.success, status_code: r.status_code, response_snippet: r.response_snippet, error: r.error })),
  });
});

// ---- analytics -----------------------------------------------------------------------------

admin.get("/analytics", async (c) => {
  const range = c.req.query("range") ?? "7d";
  const inboxId = c.req.query("inbox") || null;
  const spans: Record<string, number> = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };
  const days = spans[range] ?? 7;
  const granularity: "hour" | "day" = days === 1 ? "hour" : "day";
  const since = Date.now() - days * DAY;
  const theirs = ownedMessages(c.env);
  const mine = ownedBy(c.env, "mp.user_id");
  const mw = ` AND ${theirs.sql}${inboxId ? " AND mapping_id = ?" : ""}`;
  const mArgs = [...theirs.args, ...(inboxId ? [inboxId] : [])];

  const fmt = granularity === "hour" ? "%Y-%m-%dT%H:00" : "%Y-%m-%d";
  const [seriesRows, byInbox, origins, countries, errors] = await Promise.all([
    c.env.DB.prepare(`SELECT strftime('${fmt}', created_at/1000, 'unixepoch') AS bucket, status, COUNT(*) AS n,
         SUM(${emailStateSql("messages")} = 'sent') AS forwarded, SUM(${emailStateSql("messages")} = 'failed') AS forward_failed
       FROM messages WHERE created_at >= ?${mw} GROUP BY bucket, status`)
      .bind(since, ...mArgs).all<{ bucket: string; status: MessageRecord["status"]; n: number; forwarded: number | null; forward_failed: number | null }>(),
    c.env.DB.prepare(
      `SELECT mp.id AS inbox_id, mp.name, mp.slug,
         SUM(m.status='received') AS received, SUM(m.status='filtered') AS filtered, SUM(m.status='honeypot') AS honeypot
       FROM mappings mp LEFT JOIN messages m ON m.mapping_id = mp.id AND m.created_at >= ?
       WHERE ${mine.sql}${inboxId ? " AND mp.id = ?" : ""} GROUP BY mp.id ORDER BY (COUNT(m.id)) DESC LIMIT 50`,
    ).bind(since, ...mine.args, ...(inboxId ? [inboxId] : [])).all<Analytics["by_inbox"][number]>(),
    c.env.DB.prepare(`SELECT origin, COUNT(*) AS count FROM messages WHERE created_at >= ? AND origin IS NOT NULL${mw} GROUP BY origin ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ origin: string; count: number }>(),
    c.env.DB.prepare(`SELECT country, COUNT(*) AS count FROM messages WHERE created_at >= ? AND country IS NOT NULL${mw} GROUP BY country ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ country: string; count: number }>(),
    c.env.DB.prepare(`SELECT code, COUNT(*) AS count FROM (
        SELECT COALESCE(error_code, forward_error_code, (SELECT error_code FROM relay_jobs j WHERE j.message_id = messages.id AND j.relay_id = 'email' AND j.state = 'failed')) AS code
        FROM messages WHERE created_at >= ?${mw}
      ) WHERE code IS NOT NULL GROUP BY code ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ code: string; count: number }>(),
  ]);

  // Fill gaps so charts have a continuous axis.
  const map = new Map<string, AnalyticsPoint>();
  const step = granularity === "hour" ? 3600_000 : DAY;
  const buckets = granularity === "hour" ? 24 : days;
  const end = new Date();
  for (let i = buckets; i >= 0; i--) {
    const d = new Date(end.getTime() - i * step);
    const key = granularity === "hour" ? d.toISOString().slice(0, 13) + ":00" : d.toISOString().slice(0, 10);
    map.set(key, { bucket: key, received: 0, filtered: 0, honeypot: 0, forwarded: 0 });
  }
  const totals: Analytics["totals"] = { total: 0, received: 0, filtered: 0, honeypot: 0, forwarded: 0, forward_failed: 0 };
  for (const r of seriesRows.results) {
    const p = map.get(r.bucket) ?? { bucket: r.bucket, received: 0, filtered: 0, honeypot: 0, forwarded: 0 };
    p[r.status] = r.n;
    p.forwarded += r.forwarded ?? 0;
    map.set(r.bucket, p);
    totals.total += r.n;
    totals[r.status] += r.n;
    totals.forwarded += r.forwarded ?? 0;
    totals.forward_failed += r.forward_failed ?? 0;
  }
  const out: Analytics = {
    range,
    granularity,
    totals,
    series: [...map.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
    by_inbox: byInbox.results.map((r) => ({ ...r, received: r.received ?? 0, filtered: r.filtered ?? 0, honeypot: r.honeypot ?? 0 })),
    top_origins: origins.results,
    top_countries: countries.results,
    errors: errors.results,
  };
  return c.json({ ok: true, analytics: out });
});
