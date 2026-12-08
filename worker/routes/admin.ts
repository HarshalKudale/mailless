import { seal } from "../secret-box";
import { generateSigningSecret, validSecret } from "../signing";
import { parseRules } from "../match";
import { deliveryLogs } from "../delivery-log";
import { originalOf, unpackRaw } from "../capture";
import { SIGNING_SCHEMES } from "../signing";
import type { Delivery, DestinationType } from "../../shared/types";
import { DESTINATION_TYPES, MAX_DESTINATIONS_PER_INBOX, deliverRow, noticeFrom, notifyDestinations, parseDestinationConfig, rowToDestination, sealConfig, type DestinationRow } from "../destinations";
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import type { Analytics, AnalyticsPoint, DestinationAddress, InstanceInfo, KeyScope, MessageRecord, WorkersPlanSetting } from "../../shared/types";
import { VERSION } from "../env";
import {
  authState, changePassword, checkPassword, claimPassword, clearSession, currentSession, issueSession, requireAdmin,
} from "../auth";
import { hashPassword, validateNewPassword } from "../password";
import { hashVisitor, randomToken, sha256Hex, uuid } from "../crypto";
import { hit } from "../ratelimit";
import {
  ValidationError,
  getInboxById,
  listInboxesWithStats,
  parseInboxInput,
  publicInbox,
  rowToKey,
  type InboxInput,
  type InternalInbox,
} from "../inboxes";
import { isEmail } from "../filters";
import { composeSubmission } from "../mail";
import { maybeRunMaintenance } from "../maintenance";
import { getDefaultRetention, setDefaultRetention, setWorkersPlanSetting } from "../settings";
import { forwardingPlan } from "../plan";
import { forwardingProblem } from "../forwarding";
import * as resend from "../resend-api";
import { resendStatus } from "../resend-api";
import * as cfApi from "../cf-api";
import { CfApiError } from "../cf-api";
import { canForward, deliverSubmission, forwardSubmission } from "../pipeline";
import { markSpam, releaseSpam } from "../spam";
import { fullPayload } from "../storage";

export const admin = new Hono<{ Bindings: Env }>();

const DAY = 86400_000;

function err(c: { json: (b: unknown, s: number) => Response }, status: number, code: string, message: string, field?: string) {
  return c.json({ ok: false, error: { code, message, field } }, status);
}

// ---- session -------------------------------------------------------------------------------

admin.get("/session", async (c) => {
  const session = await currentSession(c);
  if (session.authenticated) c.executionCtx.waitUntil(maybeRunMaintenance(c.env).catch(() => {}));
  return c.json(session);
});

/** Throttle password guesses (login and the current password on change): per visitor and instance-wide. */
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
  await issueSession(c, state.hash!);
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
  await issueSession(c, hash);
  return c.json({ ok: true });
});

admin.post("/logout", async (c) => {
  clearSession(c);
  return c.json({ ok: true });
});

// Everything below requires an authenticated admin.
admin.use("*", async (c, next) => {
  const p = new URL(c.req.url).pathname;
  if (p.endsWith("/session") || p.endsWith("/login") || p.endsWith("/setup") || p.endsWith("/logout")) return next();
  return requireAdmin(c, next);
});

admin.post("/password", async (c) => {
  const state = await authState(c.env);
  if (state.mode !== "password") return err(c, 400, "not_password_mode", "This dashboard is protected by Cloudflare Access, not a password.");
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
  await issueSession(c, hash); // the old password's sessions stop working; keep this one signed in
  return c.json({ ok: true });
});

// ---- instance info -------------------------------------------------------------------------

admin.get("/instance", async (c) => {
  const env = c.env;
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM mappings").first<{ n: number }>();
  let account: { id: string; name: string | null } | null = null;
  const source = await cfApi.tokenSource(env);
  if (source || env.CF_ACCOUNT_ID) {
    try {
      account = await cfApi.resolveAccount(env);
    } catch {
      /* surfaced by /cloudflare/status */
    }
  }
  const info: InstanceInfo = {
    auth_mode: (await authState(env)).mode === "access" ? "access" : "password",
    base_url: new URL(c.req.url).origin,
    default_retention_days: await getDefaultRetention(env),
    cloudflare: { token_configured: source !== null, token_unreadable: await cfApi.tokenUnreadable(env), token_source: source, account_id: account?.id ?? null, account_name: account?.name ?? null },
    resend: await resendStatus(env),
    forwarding: await forwardingPlan(env),
    inboxes: count?.n ?? 0,
  };
  return c.json({ ok: true, instance: info, version: VERSION });
});

// ---- instance settings ---------------------------------------------------------------------

admin.put("/settings", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { default_retention_days?: unknown; workers_plan?: unknown } | null;
  if (body?.default_retention_days === undefined && body?.workers_plan === undefined) return err(c, 400, "nothing_to_save", "Nothing to save.");
  if (body.default_retention_days !== undefined) {
    const days = body.default_retention_days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 3650) {
      return err(c, 400, "invalid_retention", "Retention must be a whole number of days between 0 (keep forever) and 3650", "default_retention_days");
    }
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
    const used = (await c.env.DB.prepare("SELECT forward_to, forward_enabled, name FROM mappings").all<{ forward_to: string; forward_enabled: number; name: string }>()).results;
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
  const blocked = await checkForwarding(c, input);
  if (blocked) return blocked;
  const id = uuid();
  const now = Date.now();
  // receiver_email / sender_domain / verified_at are legacy NOT NULL columns of the `mappings` table; see schema.ts.
  await c.env.DB.prepare(
    `INSERT INTO mappings (id, slug, name, description, status, mode, kind, sender_email, sender_name, sender_domain, receiver_email, subject_template,
       reply_to_field, forward_rules, forward_match, forward_enabled, forward_provider, forward_to, allowed_origins, honeypot_field, turnstile_secret, filters, rate_limit_max, rate_limit_window,
       daily_limit, retention_days, verified_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(
      id, input.slug, input.name, input.description, input.status, input.mode, input.kind, input.sender_email, input.sender_name,
      input.sender_email.split("@")[1] ?? "", input.subject_template, input.reply_to_field, JSON.stringify(input.forward_rules), input.forward_match, input.forward_enabled ? 1 : 0,
      input.forward_provider, JSON.stringify(input.forward_to), JSON.stringify(input.allowed_origins), input.honeypot_field, input.turnstile_secret ?? "",
      JSON.stringify(input.filters), input.rate_limit_max, input.rate_limit_window, input.daily_limit, input.retention_days, now, now,
    )
    .run();
  let api_key: string | null = null;
  if (input.mode === "server") api_key = await createKey(c.env, id, "Default key");
  const inbox = (await getInboxById(c.env, id))!;
  return c.json({ ok: true, inbox: publicInbox(inbox), api_key }, 201);
});

admin.get("/inboxes/:id", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  if (!m) return err(c, 404, "not_found", "Inbox not found");
  const keys = (await c.env.DB.prepare("SELECT * FROM api_keys WHERE mapping_id = ? ORDER BY created_at DESC").bind(m.id).all()).results.map(rowToKey);
  const destinations = (await destRows(c.env, m.id)).map(rowToDestination);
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
       reply_to_field=?, forward_rules=?, forward_match=?, forward_enabled=?, forward_provider=?, forward_to=?, allowed_origins=?, honeypot_field=?, turnstile_secret=?, filters=?, rate_limit_max=?,
       rate_limit_window=?, daily_limit=?, retention_days=?, updated_at=? WHERE id=?`,
  )
    .bind(
      input.name, input.description, input.status, input.mode, input.kind, input.sender_email, input.sender_name, input.sender_email.split("@")[1] ?? "",
      input.subject_template, input.reply_to_field, JSON.stringify(input.forward_rules), input.forward_match, input.forward_enabled ? 1 : 0, input.forward_provider, JSON.stringify(input.forward_to),
      JSON.stringify(input.allowed_origins), input.honeypot_field, input.turnstile_secret ?? existing._turnstile_secret,
      JSON.stringify(input.filters), input.rate_limit_max, input.rate_limit_window, input.daily_limit, input.retention_days,
      Date.now(), existing.id,
    )
    .run();
  return c.json({ ok: true, inbox: publicInbox((await getInboxById(c.env, existing.id))!) });
});

admin.delete("/inboxes/:id", async (c) => {
  const id = c.req.param("id");
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM messages WHERE mapping_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM api_keys WHERE mapping_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM destinations WHERE mapping_id = ?").bind(id),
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
  const out = await deliverSubmission(c.env, m, fields, {
    visitorHash: null, country: null, origin: new URL(c.req.url).origin, userAgent: "MailLess dashboard", authVia: "dashboard", isTest: true, startedAt: Date.now(),
  });
  if (out.forward?.status === "failed") {
    return c.json({ ok: false, record_id: out.recordId, error: { code: out.forward.error?.code ?? "forward_failed", message: out.forward.error?.message ?? "The message was stored but couldn't be forwarded." } }, 502);
  }
  // The test also goes to chat / push destinations (ignoring their rules), since this is how people check a new setup.
  const link = `${new URL(c.req.url).origin}/mail/inbox/${m.id}?m=${out.recordId}`;
  const notice = noticeFrom({ inboxName: m.name, kind: m.kind, subject: "Test message", fields, url: link, at: Date.now() });
  notice.original = originalOf({ messageId: out.recordId, fields, raw: null, headers: {} });
  const pushed = await notifyDestinations(c.env, m.id, notice, fields, { ignoreRules: true, messageId: out.recordId });
  return c.json({ ok: true, record_id: out.recordId, forwarded: out.forward?.status === "sent", destinations: pushed });
});

// ---- destinations (chat and push) -------------------------------------------------------------

const destRows = async (env: Env, inboxId: string) =>
  (await env.DB.prepare("SELECT * FROM destinations WHERE mapping_id = ? ORDER BY created_at").bind(inboxId).all<DestinationRow>()).results;

admin.post("/inboxes/:id/destinations", async (c) => {
  const m = await getInboxById(c.env, c.req.param("id"));
  if (!m) return err(c, 404, "not_found", "Inbox not found");
  const body = (await c.req.json().catch(() => null)) as { type?: unknown; name?: unknown; config?: unknown; rules?: unknown } | null;
  if (typeof body?.type !== "string" || !(DESTINATION_TYPES as string[]).includes(body.type)) return err(c, 400, "validation", "Choose Discord, Slack, Telegram, ntfy or Webhook.", "type");
  const parsed = parseDestinationConfig(body.type, body.config);
  if (!parsed.ok) return err(c, 400, "validation", parsed.message, parsed.field);
  if (body.type === "webhook" && new URL((parsed.config as { url: string }).url).host === new URL(c.req.url).host) {
    return err(c, 400, "validation", "A webhook can't point back at this MailLess: it would send messages to itself.", "url");
  }
  const rules = parseRules(body.rules);
  if (!rules.ok) return err(c, 400, "validation", rules.message, "rules");
  if ((await destRows(c.env, m.id)).length >= MAX_DESTINATIONS_PER_INBOX) return err(c, 400, "too_many_destinations", `At most ${MAX_DESTINATIONS_PER_INBOX} destinations per inbox.`);
  const id = uuid();
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : parsed.defaultName;
  await c.env.DB.prepare("INSERT INTO destinations (id, mapping_id, type, name, summary, config, enabled, rules, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)")
    .bind(id, m.id, body.type, name, parsed.summary, await sealConfig(c.env, id, parsed.config), JSON.stringify(rules.rules), Date.now())
    .run();
  const row = await c.env.DB.prepare("SELECT * FROM destinations WHERE id = ?").bind(id).first<DestinationRow>();
  return c.json({ ok: true, destination: rowToDestination(row!) }, 201);
});

/** Name, on/off and rules can change. The credentials can't: to use different ones, remove the destination and add it again. */
admin.patch("/inboxes/:id/destinations/:did", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM destinations WHERE id = ? AND mapping_id = ?").bind(c.req.param("did"), c.req.param("id")).first<DestinationRow>();
  if (!row) return err(c, 404, "not_found", "Destination not found");
  const body = (await c.req.json().catch(() => null)) as { name?: unknown; enabled?: unknown; rules?: unknown } | null;
  const rules = body?.rules === undefined ? null : parseRules(body.rules);
  if (rules && !rules.ok) return err(c, 400, "validation", rules.message, "rules");
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : row.name;
  const enabled = typeof body?.enabled === "boolean" ? (body.enabled ? 1 : 0) : row.enabled;
  await c.env.DB.prepare("UPDATE destinations SET name = ?, enabled = ?, rules = ? WHERE id = ?")
    .bind(name, enabled, rules?.ok ? JSON.stringify(rules.rules) : row.rules, row.id)
    .run();
  return c.json({ ok: true, destination: rowToDestination((await c.env.DB.prepare("SELECT * FROM destinations WHERE id = ?").bind(row.id).first<DestinationRow>())!) });
});

admin.delete("/inboxes/:id/destinations/:did", async (c) => {
  await c.env.DB.prepare("DELETE FROM destinations WHERE id = ? AND mapping_id = ?").bind(c.req.param("did"), c.req.param("id")).run();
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

interface MessageRow {
  id: string; inbox_id: string; status: MessageRecord["status"]; is_test: number; read_at: number | null; starred: number; archived_at: number | null;
  error_code: string | null; error_message: string | null; subject: string; reply_to: string | null; payload: string;
  forward_status: MessageRecord["forward_status"]; forward_to: string; forward_error_code: string | null; forward_error_message: string | null;
  forward_held: number; deliveries: string;
  email_id: string | null; visitor_hash: string | null; country: string | null; origin: string | null; user_agent: string | null;
  auth_via: string | null; content_type: string | null; event: string | null; duration_ms: number | null; created_at: number; inbox_name?: string; inbox_slug?: string; inbox_kind?: MessageRecord["inbox_kind"];
}

const MESSAGE_COLUMNS =
  "m.id, m.mapping_id AS inbox_id, m.status, m.is_test, m.read_at, m.starred, m.archived_at, m.error_code, m.error_message, m.subject, m.reply_to, m.payload, " +
  "m.forward_status, m.forward_to, m.forward_error_code, m.forward_error_message, m.forward_held, m.deliveries, m.email_id, m.visitor_hash, m.country, m.origin, m.user_agent, " +
  "m.auth_via, m.content_type, m.event, m.duration_ms, m.created_at, mp.name AS inbox_name, mp.slug AS inbox_slug, mp.kind AS inbox_kind";
const MESSAGE_FROM = "FROM messages m JOIN mappings mp ON mp.id = m.mapping_id";

function rowToMessage(r: MessageRow): MessageRecord {
  const parse = <T>(s: string, fallback: T): T => { try { return JSON.parse(s) as T; } catch { return fallback; } };
  const { read_at, archived_at, headers, ...rest } = r as MessageRow & { headers?: string | null };
  return { ...rest, ...(headers !== undefined ? { headers: parse<Record<string, string>>(headers ?? "{}", {}) } : {}), archived: archived_at !== null, is_test: !!r.is_test, read: read_at !== null, starred: !!r.starred, payload: parse<[string, string][]>(r.payload, []), forward_to: parse<string[]>(r.forward_to, []), forward_held: !!r.forward_held, deliveries: parse<MessageRecord["deliveries"]>(r.deliveries, []) };
}

/** One message with all of its text. Lists use the short preview in `payload`; anything that shows or sends a message needs this. */
async function fullMessage(env: Env, id: string): Promise<MessageRow | null> {
  const r = await env.DB.prepare(`SELECT ${MESSAGE_COLUMNS}, m.payload_gz, m.headers ${MESSAGE_FROM} WHERE m.id = ?`).bind(id).first<MessageRow & { payload_gz: string | null }>();
  if (!r) return null;
  const { payload_gz, ...row } = r;
  return { ...row, payload: await fullPayload(row.payload, payload_gz) };
}

/** Folders: `inbox` (accepted and not archived, default), `archived`, `all` (both), `starred`, `spam` (filtered + honeypot). Optionally limited to one inbox. */
admin.get("/messages", async (c) => {
  const q = c.req.query();
  const where: string[] = [];
  const args: unknown[] = [];
  const folder = q.folder ?? "inbox";
  if (folder === "spam") where.push("m.status <> 'received'");
  else {
    where.push("m.status = 'received'");
    if (folder === "starred") where.push("m.starred = 1");
    else if (folder === "archived") where.push("m.archived_at IS NOT NULL");
    else if (folder !== "all") where.push("m.archived_at IS NULL");
  }
  if (q.inbox) { where.push("m.mapping_id = ?"); args.push(q.inbox); }
  if (q.unread === "1") where.push("m.read_at IS NULL");
  if (q.search) {
    where.push("(m.payload LIKE ? ESCAPE '\\' OR m.subject LIKE ? ESCAPE '\\')");
    const like = `%${q.search.replace(/[\\%_]/g, (x) => "\\" + x)}%`;
    args.push(like, like);
  }
  if (q.before) { where.push("m.created_at < ?"); args.push(Number(q.before)); }
  const limit = Math.min(100, Math.max(1, Number(q.limit ?? 25) || 25));
  const sql = `SELECT ${MESSAGE_COLUMNS} ${MESSAGE_FROM} WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC LIMIT ?`;
  const rows = (await c.env.DB.prepare(sql).bind(...args, limit + 1).all<MessageRow>()).results;
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).map(rowToMessage);
  return c.json({ ok: true, messages: page, next_before: hasMore ? page[page.length - 1].created_at : null });
});

admin.get("/messages/:id", async (c) => {
  const r = await fullMessage(c.env, c.req.param("id"));
  if (!r) return err(c, 404, "not_found", "Message not found");
  return c.json({ ok: true, message: rowToMessage(r), delivery_log: await deliveryLogs(c.env, r.id) });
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
  const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.filter((x): x is string => typeof x === "string"))] : [];
  if (ids.length === 0 || ids.length > 200) return err(c, 400, "validation", "Select between 1 and 200 messages.", "ids");
  const marks = ids.map(() => "?").join(",");
  switch (body?.action) {
    case "read": await c.env.DB.prepare(`UPDATE messages SET read_at = COALESCE(read_at, ?) WHERE status = 'received' AND id IN (${marks})`).bind(Date.now(), ...ids).run(); break;
    case "unread": await c.env.DB.prepare(`UPDATE messages SET read_at = NULL WHERE status = 'received' AND id IN (${marks})`).bind(...ids).run(); break;
    case "star": await c.env.DB.prepare(`UPDATE messages SET starred = 1 WHERE status = 'received' AND id IN (${marks})`).bind(...ids).run(); break;
    case "archive": await c.env.DB.prepare(`UPDATE messages SET archived_at = COALESCE(archived_at, ?) WHERE status = 'received' AND id IN (${marks})`).bind(Date.now(), ...ids).run(); break;
    case "unarchive": await c.env.DB.prepare(`UPDATE messages SET archived_at = NULL WHERE id IN (${marks})`).bind(...ids).run(); break;
    case "delete": await c.env.DB.prepare(`DELETE FROM messages WHERE id IN (${marks})`).bind(...ids).run(); break;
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
  const q = c.req.query();
  const where: string[] = [];
  const args: unknown[] = [];
  const folder = q.folder ?? "inbox";
  if (folder === "inbox") where.push("m.status = 'received'");
  else if (folder === "spam") where.push("m.status <> 'received'");
  else if (folder !== "all") return err(c, 400, "validation", "folder must be inbox, spam or all.", "folder");
  if (q.inbox) { where.push("m.mapping_id = ?"); args.push(q.inbox); }
  let total: number | undefined;
  if (!q.before) {
    total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM messages m ${where.length ? "WHERE " + where.join(" AND ") : ""}`).bind(...args).first<{ n: number }>())?.n ?? 0;
  } else {
    const [at, id] = q.before.split(":");
    if (!/^\d+$/.test(at ?? "") || !id) return err(c, 400, "validation", "Bad cursor.", "before");
    where.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    args.push(Number(at), Number(at), id);
  }
  const limit = Math.min(1000, Math.max(1, Number(q.limit ?? 500) || 500));
  const rows = (await c.env.DB.prepare(
    `SELECT m.id, mp.name AS inbox_name, m.status, m.read_at, m.starred, m.subject, m.reply_to, m.payload, m.payload_gz, m.forward_status, m.country, m.origin, m.created_at
     FROM messages m JOIN mappings mp ON mp.id = m.mapping_id ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
  ).bind(...args, limit + 1).all<{ id: string; created_at: number }>()).results;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return c.json({ ok: true, total, rows: page, next_before: rows.length > limit && last ? `${last.created_at}:${last.id}` : null });
});

/** "Mark all as read", for everything or for one inbox. */
admin.post("/messages/read-all", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { inbox?: unknown } | null;
  const inbox = typeof body?.inbox === "string" && body.inbox ? body.inbox : null;
  await c.env.DB.prepare(`UPDATE messages SET read_at = ? WHERE read_at IS NULL AND status = 'received'${inbox ? " AND mapping_id = ?" : ""}`)
    .bind(...[Date.now(), ...(inbox ? [inbox] : [])])
    .run();
  return c.json({ ok: true });
});

admin.delete("/messages/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

/** Emails a stored message to the inbox's forwarding addresses (again, or for the first time, e.g. after fixing a failed forward). */
admin.post("/messages/:id/forward", async (c) => {
  const r = await fullMessage(c.env, c.req.param("id"));
  if (!r) return err(c, 404, "not_found", "Message not found");
  if (r.status !== "received") return err(c, 400, "not_forwardable", "Only messages in the inbox can be forwarded, not spam.");
  const inbox = await getInboxById(c.env, r.inbox_id);
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  if (!canForward(inbox)) return err(c, 400, "forwarding_off", "Email copies aren't set up for this inbox. Turn them on in the inbox's Forward tab.");
  const message = rowToMessage(r);
  const fields = message.payload.filter(([k]) => k);
  const composed = composeSubmission(inbox, fields, { recordId: message.id, origin: message.origin, country: message.country, at: message.created_at, isTest: message.is_test, event: message.event });
  const out = await forwardSubmission(c.env, inbox, message.id, composed, "replay");
  if (out.status === "failed") return c.json({ ok: false, error: { code: out.error?.code ?? "forward_failed", message: out.error?.message ?? "Couldn't forward the message." } }, 502);
  return c.json({ ok: true, forward_to: out.to });
});

/**
 * Sends a stored message to its destinations again, whatever their conditions say. With `target_id`, to that one (even if
 * switched off); without, to every enabled webhook. Answers with what each one said, success or not.
 */
admin.post("/messages/:id/replay", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { target_id?: unknown } | null;
  const target = typeof body?.target_id === "string" ? body.target_id : "";
  const r = await fullMessage(c.env, c.req.param("id"));
  if (!r) return err(c, 404, "not_found", "Message not found");
  if (r.status !== "received") return err(c, 400, "not_forwardable", "Only messages in the inbox can be replayed, not spam.");
  const inbox = await getInboxById(c.env, r.inbox_id);
  if (!inbox) return err(c, 404, "not_found", "Inbox not found");
  const rows = (await destRows(c.env, inbox.id)).filter((d) => (target ? d.id === target : !!d.enabled && d.type === "webhook"));
  if (!rows.length) {
    return target ? err(c, 404, "not_found", "Destination not found") : err(c, 400, "no_targets", "This inbox has no webhook destination switched on. Add one in the inbox's Forward tab.");
  }
  const message = rowToMessage(r);
  const fields = message.payload.filter(([k]) => k);
  const notice = noticeFrom({ inboxName: inbox.name, kind: inbox.kind, subject: message.subject, fields, url: `${new URL(c.req.url).origin}/mail/inbox/${inbox.id}?m=${message.id}`, at: message.created_at });
  const raw = await c.env.DB.prepare("SELECT raw_gz FROM messages WHERE id = ?").bind(message.id).first<{ raw_gz: string | null }>();
  notice.original = originalOf({ messageId: message.id, fields, contentType: message.content_type, raw: await unpackRaw(raw?.raw_gz ?? null), headers: message.headers ?? {} });

  const results = await Promise.all(rows.map(async (d) => {
    const a = await deliverRow(c.env, d, notice, { messageId: message.id, attempt: "replay" });
    return { target_id: d.id, type: d.type as DestinationType, name: d.name, success: a.outcome.ok, status_code: a.status_code, response_snippet: a.snippet, error: a.outcome.ok ? undefined : a.outcome.error };
  }));
  // The message's own summary of where it went follows the latest attempt, so a fixed delivery stops showing as failed.
  const record: Delivery[] = [...message.deliveries];
  for (const x of results) {
    const entry: Delivery = { type: x.type, name: x.name, status: x.success ? "sent" : "failed", ...(x.error ? { error: x.error } : {}) };
    const at = record.findIndex((d) => d.type === x.type && d.name === x.name);
    if (at < 0) record.push(entry); else record[at] = entry;
  }
  await c.env.DB.prepare("UPDATE messages SET deliveries = ? WHERE id = ?").bind(JSON.stringify(record), message.id).run();
  return c.json({ ok: true, rebuilt: notice.original.rebuilt, results });
});

// ---- analytics -----------------------------------------------------------------------------

admin.get("/analytics", async (c) => {
  const range = c.req.query("range") ?? "7d";
  const inboxId = c.req.query("inbox") || null;
  const spans: Record<string, number> = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };
  const days = spans[range] ?? 7;
  const granularity: "hour" | "day" = days === 1 ? "hour" : "day";
  const since = Date.now() - days * DAY;
  const mw = inboxId ? " AND mapping_id = ?" : "";
  const mArgs = inboxId ? [inboxId] : [];

  const fmt = granularity === "hour" ? "%Y-%m-%dT%H:00" : "%Y-%m-%d";
  const [seriesRows, byInbox, totals, origins, countries, errors] = await Promise.all([
    c.env.DB.prepare(`SELECT strftime('${fmt}', created_at/1000, 'unixepoch') AS bucket, status, COUNT(*) AS n FROM messages WHERE created_at >= ?${mw} GROUP BY bucket, status`)
      .bind(since, ...mArgs).all<{ bucket: string; status: string; n: number }>(),
    c.env.DB.prepare(
      `SELECT mp.id AS inbox_id, mp.name, mp.slug,
         SUM(m.status='received') AS received, SUM(m.status='filtered') AS filtered, SUM(m.status='honeypot') AS honeypot
       FROM mappings mp LEFT JOIN messages m ON m.mapping_id = mp.id AND m.created_at >= ?
       ${inboxId ? "WHERE mp.id = ?" : ""} GROUP BY mp.id ORDER BY (COUNT(m.id)) DESC LIMIT 50`,
    ).bind(since, ...mArgs).all<Analytics["by_inbox"][number]>(),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(status='received') AS received, SUM(status='filtered') AS filtered, SUM(status='honeypot') AS honeypot,
         SUM(forward_status='sent') AS forwarded, SUM(forward_status='failed') AS forward_failed
       FROM messages WHERE created_at >= ?${mw}`,
    ).bind(since, ...mArgs).first<Analytics["totals"]>(),
    c.env.DB.prepare(`SELECT origin, COUNT(*) AS count FROM messages WHERE created_at >= ? AND origin IS NOT NULL${mw} GROUP BY origin ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ origin: string; count: number }>(),
    c.env.DB.prepare(`SELECT country, COUNT(*) AS count FROM messages WHERE created_at >= ? AND country IS NOT NULL${mw} GROUP BY country ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ country: string; count: number }>(),
    c.env.DB.prepare(`SELECT COALESCE(error_code, forward_error_code) AS code, COUNT(*) AS count FROM messages WHERE created_at >= ? AND COALESCE(error_code, forward_error_code) IS NOT NULL${mw} GROUP BY code ORDER BY count DESC LIMIT 8`)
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
    map.set(key, { bucket: key, received: 0, filtered: 0, honeypot: 0 });
  }
  for (const r of seriesRows.results) {
    const p = map.get(r.bucket) ?? { bucket: r.bucket, received: 0, filtered: 0, honeypot: 0 };
    (p as unknown as Record<string, number>)[r.status] = r.n;
    map.set(r.bucket, p);
  }
  const t = totals ?? { total: 0, received: 0, filtered: 0, honeypot: 0, forwarded: 0, forward_failed: 0 };
  const out: Analytics = {
    range,
    granularity,
    totals: { total: t.total ?? 0, received: t.received ?? 0, filtered: t.filtered ?? 0, honeypot: t.honeypot ?? 0, forwarded: t.forwarded ?? 0, forward_failed: t.forward_failed ?? 0 },
    series: [...map.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
    by_inbox: byInbox.results.map((r) => ({ ...r, received: r.received ?? 0, filtered: r.filtered ?? 0, honeypot: r.honeypot ?? 0 })),
    top_origins: origins.results,
    top_countries: countries.results,
    errors: errors.results,
  };
  return c.json({ ok: true, analytics: out });
});
