import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../env";
import { hashVisitor, randomToken, sha256Hex } from "../crypto";
import { getInboxBySlug } from "../inboxes";
import { originAllowed, requestOrigin } from "../origins";
import { MAX_BODY_BYTES, PayloadError, cleanLine, fitForStorage, parsePayload, readCapped, type Fields } from "../payload";
import { keptHeaders, originalOf, rawText } from "../capture";
import { unseal } from "../secret-box";
import { matchesRules } from "../match";
import { noticeFrom, notifyDestinations } from "../destinations";
import { SIGNED_MAX_BODY_BYTES, SIGNING_SCHEMES, signatureHeaderPresent, verifySignature } from "../signing";
import { applyFilters } from "../filters";
import { hit } from "../ratelimit";
import { canForward, forwardSubmission, recordMessage, storeSubmission, type SubmissionMeta } from "../pipeline";
import { maybeRunMaintenance } from "../maintenance";

export const ingest = new Hono<{ Bindings: Env }>();

const MAX_RECORDED_SIGNATURE_FAILURES_PER_HOUR = 30;

type Ctx = Context<{ Bindings: Env }>;

function wantsJson(c: Ctx): boolean {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  const accept = (c.req.header("accept") ?? "").toLowerCase();
  return ct.includes("application/json") || accept.includes("application/json") || !accept.includes("text/html");
}

function page(title: string, message: string, ok: boolean): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f6f6;color:#111}
main{background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:32px 36px;max-width:420px;text-align:center}
h1{font-size:20px;margin:0 0 8px;color:${ok ? "#15803d" : "#b91c1c"}}p{margin:0;color:#555}
@media(prefers-color-scheme:dark){body{background:#111;color:#eee}main{background:#1b1b1b;border-color:#333}p{color:#aaa}}</style>
<main><h1>${esc(title)}</h1><p>${esc(message)}</p></main>`;
}

/** What the sender says happened, from its event header: "github:issues", "gitlab:Push Hook". Only used for display. */
function eventOf(headers: Headers): string | null {
  for (const [source, name] of [["github", "x-github-event"], ["gitlab", "x-gitlab-event"]]) {
    const value = cleanLine(headers.get(name) ?? "", 50);
    if (value) return `${source}:${value}`;
  }
  return null;
}

/**
 * Bytes already read, as a fresh request, so the parser sees exactly what was signed (and what is kept). GitHub's default
 * content type wraps its JSON in a single form field called `payload`; that is unwrapped here (after verification), so
 * either choice in GitHub gives the same message.
 */
function requestFrom(req: Request, body: Uint8Array, scheme: string): Request {
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  if (scheme === "github" && (headers.get("content-type") ?? "").toLowerCase().includes("application/x-www-form-urlencoded")) {
    const form = [...new URLSearchParams(new TextDecoder().decode(body))];
    if (form.length === 1 && form[0][0] === "payload" && form[0][1].startsWith("{")) {
      headers.set("content-type", "application/json");
      return new Request(req.url, { method: "POST", headers, body: form[0][1] });
    }
  }
  return new Request(req.url, { method: "POST", headers, body });
}

/**
 * The optional Workers rate-limiting binding: counted at the edge, so a flood is turned away before it costs any D1 writes.
 * Without the binding (or if it fails) everything is allowed and the D1 counters still apply.
 */
async function withinEdgeLimit(env: Env, key: string): Promise<boolean> {
  if (!env.INGEST_LIMITER) return true;
  try {
    return (await env.INGEST_LIMITER.limit({ key })).success;
  } catch {
    return true;
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  return origin
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      }
    : { Vary: "Origin" };
}

interface Reply {
  status: number;
  code?: string;
  message?: string;
  data?: Record<string, unknown>;
  headers?: Record<string, string>;
  redirect?: string | null;
}

function reply(c: Ctx, r: Reply): Response {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(r.headers ?? {}) };
  const ok = r.status < 400;
  if (ok && r.redirect) return new Response(null, { status: 303, headers: { ...headers, Location: r.redirect } });
  if (wantsJson(c)) {
    const body = ok ? { ok: true, ...(r.data ?? {}) } : { ok: false, error: { code: r.code ?? "error", message: r.message ?? "Request failed" } };
    return new Response(JSON.stringify(body), { status: r.status, headers: { ...headers, "Content-Type": "application/json" } });
  }
  return new Response(page(ok ? "Thanks!" : "Something went wrong", ok ? "Your message has been sent." : (r.message ?? "Request failed"), ok), {
    status: r.status,
    headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
  });
}

async function verifyTurnstile(secret: string, token: string, ip: string): Promise<boolean> {
  if (!token) return false;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}), idempotency_key: randomToken(12) }),
    });
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

/** A key in a header is a send key. A key in the URL (`?key=`, for senders that can't set headers) must be a separate "hook" key. */
function extractKey(c: Ctx): { key: string; via: "header" | "url" } | null {
  const auth = c.req.header("Authorization") ?? "";
  const header = /^Bearer\s+(\S+)$/i.exec(auth)?.[1] ?? c.req.header("X-API-Key");
  if (header) return { key: header, via: "header" };
  const url = c.req.query("key");
  return url ? { key: url, via: "url" } : null;
}

/** `/v1/in/:id` is the address; `/v1/send/:id` is the original one, which forms already out there keep using. */
const PATHS = ["/in/:slug", "/send/:slug"] as const;

const preflight = async (c: Ctx) => {
  const inbox = await getInboxBySlug(c.env, c.req.param("slug") ?? "");
  const origin = c.req.header("Origin");
  if (!inbox || inbox.mode !== "browser" || !origin || !originAllowed(origin, inbox.allowed_origins)) {
    return new Response(null, { status: 403, headers: { Vary: "Origin" } });
  }
  return new Response(null, { status: 204, headers: corsHeaders(new URL(origin).origin) });
};

const receive = async (c: Ctx) => {
  const startedAt = Date.now();
  const env = c.env;
  c.executionCtx.waitUntil(maybeRunMaintenance(env).catch((e) => console.error("maintenance failed", e)));
  const inbox = await getInboxBySlug(env, c.req.param("slug") ?? "");
  if (!inbox) return reply(c, { status: 404, code: "not_found", message: "Form not found." });

  const ip = c.req.header("CF-Connecting-IP") ?? "";
  const country = c.req.header("CF-IPCountry") ?? null;

  // 1) Coarse per-IP flood guard (no D1 involved). Website forms only: services such as GitHub and Stripe deliver everyone's
  // webhooks from the same few addresses. Server inboxes are limited per inbox once the request has authenticated.
  const tooMany: Reply = { status: 429, code: "rate_limited", message: "Too many requests", headers: { "Retry-After": "60" } };
  if (inbox.mode === "browser" && !(await withinEdgeLimit(env, `ip:${ip || "unknown"}`))) return reply(c, tooMany);

  // 2) Authenticate the caller according to the inbox's mode.
  let authVia: SubmissionMeta["authVia"];
  let identity: string; // what the per-inbox rate limit is keyed on
  let origin: string | null = null;
  let cors: Record<string, string> = {};
  /** Set when the request was verified by signature: the exact bytes that were signed, parsed afterwards. */
  let signedBody: Uint8Array | null = null;

  if (inbox.mode === "server") {
    const scheme = inbox.signing_scheme;
    if (scheme && signatureHeaderPresent(scheme, c.req.raw.headers)) {
      // A signature header means "check the signature": a failure is final and never falls back to another credential.
      let bytes: Uint8Array;
      try {
        bytes = await readCapped(c.req.raw, SIGNED_MAX_BODY_BYTES);
      } catch (e) {
        if (e instanceof PayloadError) return reply(c, { status: e.status, code: e.code, message: e.message });
        throw e;
      }
      const secret = await unseal(env, inbox._signing_secret, `signing:${inbox.id}`);
      const result = secret ? await verifySignature(scheme, secret, c.req.raw.headers, bytes) : { ok: false as const, reason: "The signing secret on this inbox can't be read. Set it again." };
      if (!result.ok) {
        // Its own bucket: forged requests must not be able to use up the allowance of the real sender.
        if (!(await withinEdgeLimit(env, `sigfail:${inbox.id}`))) return reply(c, tooMany);
        // The sender is told no, and the attempt is kept in Spam with the reason so a misconfigured webhook can be diagnosed from the
        // dashboard. What's kept is unverified, so it's capped (an attacker shouldn't be able to fill the database) and never emailed.
        const failures = await hit(env, `sigfail:${inbox.id}`, 3600);
        if (failures.count <= MAX_RECORDED_SIGNATURE_FAILURES_PER_HOUR) {
          let fields: Fields = [];
          let contentType: SubmissionMeta["contentType"];
          try { ({ fields, contentType } = await parsePayload(requestFrom(c.req.raw, bytes, scheme), SIGNED_MAX_BODY_BYTES)); } catch { /* keep what we can: the reason matters more than the body */ }
          await recordMessage(env, {
            inbox, status: "filtered", fields: fitForStorage(fields), subject: "Signature check failed", error: { code: "invalid_signature", message: result.reason },
            meta: { visitorHash: ip ? await hashVisitor(env, ip) : null, country, origin: c.req.header("Origin") ?? null, userAgent: c.req.header("User-Agent") ?? null, authVia: "signature", contentType, event: eventOf(c.req.raw.headers), headers: keptHeaders(c.req.raw.headers), startedAt },
          });
        }
        return reply(c, { status: 401, code: "invalid_signature", message: result.reason });
      }
      signedBody = bytes;
    }
  }

  if (signedBody) {
    // Verified by signature above. Signed requests share one rate-limit bucket per inbox (the provider's addresses vary).
    authVia = "signature";
    identity = `sig:${inbox.id}`;
    origin = c.req.header("Origin") ?? null;
  } else if (inbox.mode === "server") {
    const found = extractKey(c);
    if (!found) {
      // A signature on a request to an inbox that doesn't check signatures: say so, rather than asking for a header the sender may not be able to set.
      const unchecked = !inbox.signing_scheme && SIGNING_SCHEMES.some((s) => signatureHeaderPresent(s, c.req.raw.headers));
      const message = unchecked
        ? "This request is signed, but signed webhooks are off for this inbox. Turn them on under Connect."
        : inbox.signing_scheme ? "Sign the request, or send your API key as 'Authorization: Bearer <key>'" : "Send your API key as 'Authorization: Bearer <key>'";
      return reply(c, { status: 401, code: "missing_api_key", message });
    }
    const key = found.key;
    const hash = await sha256Hex(key);
    const row = await env.DB.prepare("SELECT id, mapping_id, revoked_at, scope FROM api_keys WHERE key_hash = ?")
      .bind(hash)
      .first<{ id: string; mapping_id: string; revoked_at: number | null; scope: string }>();
    if (!row || row.mapping_id !== inbox.id || row.revoked_at) {
      return reply(c, { status: 401, code: "invalid_api_key", message: "Invalid or revoked API key" });
    }
    // A read key can list messages but never add them, and each kind of key works in one place only: header keys never go in a URL.
    const wanted = found.via === "header" ? "send" : "hook";
    if (row.scope !== wanted) {
      return reply(c, { status: 403, code: "wrong_key_scope", message: row.scope === "read" ? "This is a read key. Use a send key to post messages." : found.via === "header" ? "This key is meant for a URL. Send a send key in the Authorization header." : "Only a URL key can be used in the address. Create one under Connect → Secret keys." });
    }
    c.executionCtx.waitUntil(env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
    authVia = found.via === "url" ? "url_key" : "api_key";
    identity = `key:${row.id}`;
    origin = c.req.header("Origin") ?? null;
  } else {
    origin = requestOrigin(c.req.raw);
    if (!origin || !originAllowed(origin, inbox.allowed_origins)) {
      return reply(c, { status: 403, code: "origin_not_allowed", message: "This website isn't allowed to send messages through this form." });
    }
    cors = corsHeaders(new URL(origin).origin);
    authVia = "origin";
    identity = `ip:${await hashVisitor(env, ip || "unknown")}`;
  }
  const withCors = (r: Reply): Response => reply(c, { ...r, headers: { ...cors, ...(r.headers ?? {}) } });

  // (`mapping_paused` is the public error code from before inboxes were inboxes; sites may already check for it.)
  if (inbox.status === "paused") return withCors({ status: 403, code: "mapping_paused", message: "This form is paused." });

  // 3) Per-inbox rate limits: at the edge first (only requests that got this far count), then the inbox's own setting.
  if (!(await withinEdgeLimit(env, `inbox:${inbox.id}`))) return withCors(tooMany);
  const rl = await hit(env, `rl:${inbox.id}:${identity}`, inbox.rate_limit_window);
  if (rl.count > inbox.rate_limit_max) {
    return withCors({ status: 429, code: "rate_limited", message: "Too many submissions, try again later", headers: { "Retry-After": String(rl.resetIn) } });
  }

  const visitorHash = ip ? await hashVisitor(env, ip) : null;
  const meta: SubmissionMeta = {
    visitorHash,
    country,
    origin: origin ?? null,
    userAgent: c.req.header("User-Agent") ?? null,
    authVia,
    event: authVia === "origin" ? null : eventOf(c.req.raw.headers),
    headers: keptHeaders(c.req.raw.headers),
    startedAt,
  };

  // The forward-loop counter only means something from a backend. A website visitor must not be able to set it.
  if (inbox.mode === "browser") delete meta.headers?.["x-mailless-hops"];

  // 4) Parse + sanitise.
  let fields: Fields;
  let body: Uint8Array;
  try {
    body = signedBody ?? (await readCapped(c.req.raw, MAX_BODY_BYTES));
    // A verified payload is bounded by its total size only: one of GitHub's objects can be far longer than a form field.
    ({ fields, contentType: meta.contentType } = signedBody
      ? await parsePayload(requestFrom(c.req.raw, body, inbox.signing_scheme), SIGNED_MAX_BODY_BYTES, SIGNED_MAX_BODY_BYTES)
      : await parsePayload(requestFrom(c.req.raw, body, "")));
  } catch (e) {
    if (e instanceof PayloadError) return withCors({ status: e.status, code: e.code, message: e.message });
    throw e;
  }

  /** What goes in the database. Only a signed payload can be big enough to need cutting. */
  const fit = (f: Fields): Fields => (signedBody ? fitForStorage(f) : f);

  // Control fields are never stored or forwarded.
  const take = (name: string): string => {
    const i = fields.findIndex(([k]) => k.toLowerCase() === name.toLowerCase());
    if (i < 0) return "";
    const v = fields[i][1];
    fields = fields.filter((_, j) => j !== i);
    return v;
  };
  const turnstileToken = take("cf-turnstile-response");
  const redirectRaw = take("_redirect");
  const honeypotValue = inbox.honeypot_field ? take(inbox.honeypot_field) : "";

  let redirect: string | null = null;
  if (redirectRaw && inbox.mode === "browser") {
    try {
      const u = new URL(redirectRaw);
      if (originAllowed(u.origin, inbox.allowed_origins)) redirect = u.toString();
    } catch {
      /* ignore bad redirect */
    }
  }
  // The original address has always answered 200 and sites may check for exactly that.
  const created = new URL(c.req.url).pathname.startsWith("/v1/in/") ? 201 : 200;
  const success = (data: Record<string, unknown>) => withCors({ status: created, data, redirect });

  // 5) Honeypot: look successful to the bot, keep it in Spam, forward nothing.
  if (honeypotValue) {
    await recordMessage(env, { inbox, status: "honeypot", fields: fit([...fields, [inbox.honeypot_field, honeypotValue.slice(0, 200)]]), meta, error: { code: "honeypot", message: "Honeypot field was filled" } });
    return success({ id: crypto.randomUUID() });
  }

  // 6) Turnstile (browser inboxes with a secret configured).
  if (inbox.mode === "browser" && inbox._turnstile_secret) {
    if (!(await verifyTurnstile(inbox._turnstile_secret, turnstileToken, ip))) {
      return withCors({ status: 403, code: "captcha_failed", message: "Human verification failed" });
    }
  }

  // 7) Filters.
  const filtered = applyFilters(fields, inbox.filters, { ip, replyToField: inbox.reply_to_field, signed: !!signedBody });
  if (!filtered.ok) {
    await recordMessage(env, { inbox, status: "filtered", fields: fit(fields), meta, error: { code: filtered.code, message: filtered.message } });
    return withCors({ status: 422, code: filtered.code, message: filtered.message });
  }

  // The filters saw everything; what is kept (and forwarded) is bounded.
  const kept = fit(filtered.fields);

  // 8) Daily cap keeps floods that slip past the other checks from filling the inbox (and the forwarding addresses).
  if (inbox.daily_limit > 0) {
    const day = await hit(env, `day:${inbox.id}`, 86400);
    if (day.count > inbox.daily_limit) {
      return withCors({ status: 429, code: "daily_limit", message: "Daily submission limit reached", headers: { "Retry-After": String(day.resetIn) } });
    }
  }

  // 9) Store it. That is what the sender is told about: once it's in the inbox, the message is safe.
  // Email only for messages that match its rules (none = all). One that doesn't is marked as held back.
  const emails = canForward(inbox);
  const forwardHeld = emails && !matchesRules(inbox.forward_rules, kept, inbox.forward_match);
  // The body as sent is kept for replays of backend webhooks. Not for website forms (it holds the control fields), and not
  // when the inbox only allows some fields through: the others must not travel on.
  if (inbox.mode === "server" && inbox.filters.allowedFields.length === 0) meta.raw = rawText(body, c.req.header("content-type") ?? "");
  const stored = await storeSubmission(env, inbox, kept, meta, { forwardHeld });

  // 10) Optional forwarding happens after the response. A failure is recorded on the message (and shown in the
  // dashboard), never turned into an error for the visitor who already got through.
  if (emails && !forwardHeld) c.executionCtx.waitUntil(forwardSubmission(env, inbox, stored.id, stored.composed));
  // Chat / push destinations each apply their own rules.
  const notice = noticeFrom({
    inboxName: inbox.name, kind: inbox.kind, subject: stored.composed.subject, fields: kept, at: Date.now(),
    url: `${new URL(c.req.url).origin}/mail/inbox/${inbox.id}?m=${stored.id}`,
  });
  notice.original = originalOf({ messageId: stored.id, fields: kept, contentType: meta.contentType, raw: meta.raw ?? null, headers: meta.headers ?? {} });
  c.executionCtx.waitUntil(notifyDestinations(env, inbox.id, notice, kept, { messageId: stored.id }));
  return success({ id: stored.id });
};

for (const path of PATHS) {
  ingest.options(path, preflight);
  ingest.post(path, receive);
  ingest.all(path, (c) => reply(c, { status: 405, code: "method_not_allowed", message: "Use POST", headers: { Allow: "POST, OPTIONS" } }));
}

