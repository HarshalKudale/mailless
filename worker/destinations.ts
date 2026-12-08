import type { Env } from "./env";
import type { Delivery, Destination, DestinationType, MatchRule } from "../shared/types";
import type { Tone } from "../shared/severity";
import { severityFromFields } from "../shared/severity";
import { matchesRules, storedRules } from "./match";
import { seal, unseal } from "./secret-box";
import { hmac, toHex } from "./crypto";
import { logDelivery } from "./delivery-log";
import type { Original } from "./capture";

/**
 * Pushing a copy of each new message to chat and push services (Discord, Slack, Telegram, ntfy), or on to any HTTPS
 * endpoint as a webhook.
 *
 * The Worker is asked to call addresses a person typed in, so every one is checked hard before it is ever stored or used:
 * https only, no credentials, port, query or fragment in it, and the host must be exactly one of the service's own hosts (or,
 * for a self-hosted ntfy or a webhook, an ordinary hostname that is not an IP address or a local name). Requests never
 * follow redirects.
 * Everything that identifies the destination (a webhook URL, a bot token, a topic) is a credential, so the whole config is
 * stored sealed and only a masked summary ever reaches the dashboard.
 */

export const DESTINATION_TYPES: DestinationType[] = ["discord", "slack", "telegram", "ntfy", "webhook"];
export const MAX_DESTINATIONS_PER_INBOX = 5;
const SEND_TIMEOUT_MS = 5000;
/** A message that has already passed through this many forwards is going round in circles. */
export const MAX_HOPS = 3;

// ---- config validation ------------------------------------------------------------------------

export type DestinationConfig =
  | { url: string } // discord, slack
  | { token: string; chat_id: string } // telegram
  | { server: string; topic: string; token?: string } // ntfy
  | { url: string; secret?: string }; // webhook

export type ParsedConfig = { ok: true; config: DestinationConfig; summary: string; defaultName: string } | { ok: false; message: string; field: string };
const bad = (field: string, message: string): ParsedConfig => ({ ok: false, field, message });

/** `https://host/path` with nothing else in it, or null. The hostname is lowercased by the URL parser; "host." and "host:443@evil" don't survive. */
function plainHttps(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 400) return null;
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash) return null;
  return u;
}

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);
const DISCORD_PATH = /^\/api(\/v\d+)?\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,120}$/;
const SLACK_HOSTS = new Set(["hooks.slack.com", "hooks.slack-gov.com"]);
const SLACK_PATH = /^\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+$/;
const TELEGRAM_TOKEN = /^\d{5,16}:[A-Za-z0-9_-]{30,50}$/;
const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;
const NTFY_TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const NTFY_TOKEN = /^tk_[A-Za-z0-9]{8,64}$/;
export const DEFAULT_NTFY_SERVER = "https://ntfy.sh";

/** An ordinary public-looking hostname: no IP literals, no local names. */
function publicHost(h: string): boolean {
  if (!h.includes(".") || h.endsWith(".") || h.includes(":") || /^[\d.]+$/.test(h)) return false;
  return !(h === "localhost" || /\.(local|localhost|internal|lan|home|corp|test)$/.test(h));
}

/** Anywhere on the public web over https. A query string is allowed: many receivers put their token there. */
function webhookUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 2000) return null;
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  return u.protocol === "https:" && !u.username && !u.password && !u.hash && publicHost(u.hostname) ? u : null;
}

/** A self-hosted ntfy: an ordinary public-looking hostname, at the root. */
function ntfyServer(raw: unknown): string | null {
  const u = plainHttps(raw);
  if (!u || u.pathname !== "/") return null;
  return publicHost(u.hostname) ? u.origin : null;
}

export function parseDestinationConfig(type: unknown, raw: unknown): ParsedConfig {
  const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  switch (type) {
    case "discord": {
      const u = plainHttps(c.url);
      if (!u || !DISCORD_HOSTS.has(u.hostname) || !DISCORD_PATH.test(u.pathname)) return bad("url", "That doesn't look like a Discord webhook address. It starts with https://discord.com/api/webhooks/.");
      return { ok: true, config: { url: u.origin + u.pathname }, summary: `Discord · …${u.pathname.slice(-4)}`, defaultName: "Discord" };
    }
    case "slack": {
      const u = plainHttps(c.url);
      if (!u || !SLACK_HOSTS.has(u.hostname) || !SLACK_PATH.test(u.pathname)) return bad("url", "That doesn't look like a Slack incoming-webhook address. It starts with https://hooks.slack.com/services/.");
      return { ok: true, config: { url: u.origin + u.pathname }, summary: `Slack · …${u.pathname.slice(-4)}`, defaultName: "Slack" };
    }
    case "telegram": {
      const token = typeof c.token === "string" ? c.token.trim() : "";
      const chat = typeof c.chat_id === "string" ? c.chat_id.trim() : typeof c.chat_id === "number" ? String(c.chat_id) : "";
      if (!TELEGRAM_TOKEN.test(token)) return bad("token", "That doesn't look like a Telegram bot token (it looks like 123456:ABC…, from @BotFather).");
      if (!TELEGRAM_CHAT.test(chat)) return bad("chat_id", "The chat ID is a number (negative for groups) or an @channelname.");
      return { ok: true, config: { token, chat_id: chat }, summary: `Telegram · chat ${chat}`, defaultName: "Telegram" };
    }
    case "ntfy": {
      const server = c.server === undefined || c.server === "" ? DEFAULT_NTFY_SERVER : ntfyServer(c.server);
      if (!server) return bad("server", "A self-hosted ntfy server must be an https:// address with an ordinary hostname (no port, path or IP address).");
      const topic = typeof c.topic === "string" ? c.topic.trim() : "";
      if (!NTFY_TOPIC.test(topic)) return bad("topic", "A topic is 1–64 letters, numbers, - or _.");
      const token = typeof c.token === "string" ? c.token.trim() : "";
      if (token && !NTFY_TOKEN.test(token)) return bad("token", "An ntfy access token starts with tk_.");
      return { ok: true, config: { server, topic, ...(token ? { token } : {}) }, summary: `ntfy · ${new URL(server).hostname}/${topic.slice(0, 3)}…`, defaultName: "ntfy" };
    }
    case "webhook": {
      const u = webhookUrl(c.url);
      if (!u) return bad("url", "Use an https:// address with an ordinary hostname (no IP address, local name or password in it).");
      const secret = typeof c.secret === "string" ? c.secret.trim() : "";
      if (secret.length > 200) return bad("secret", "The signing secret is too long (max 200).");
      return { ok: true, config: { url: u.toString(), ...(secret ? { secret } : {}) }, summary: `Webhook · ${u.host}${secret ? " · signed" : ""}`, defaultName: "Webhook" };
    }
    default:
      return bad("type", "Choose Discord, Slack, Telegram, ntfy or Webhook.");
  }
}

// ---- what is sent -----------------------------------------------------------------------------

/** One message, boiled down to what a chat or push notification can show. */
export interface Notice {
  title: string;
  body: string;
  fields: [string, string][];
  tone: Tone | null;
  inbox: string;
  /** Opens the message in the dashboard. */
  url: string;
  at: number;
  /** The message itself, for webhook destinations. Missing for a test. */
  original?: Original;
}

const BODY_FIELDS = /^(message|body|text|report|summary|comments?|details|question|feedback|description|content)$/i;
const TITLE_FIELDS = /^(title|subject)$/i;

export function noticeFrom(o: { inboxName: string; kind: string; subject: string; fields: [string, string][]; url: string; at: number }): Notice {
  const find = (re: RegExp) => o.fields.find(([k, v]) => re.test(k) && v.trim());
  const titleField = find(TITLE_FIELDS);
  const bodyField = find(BODY_FIELDS);
  const rest = o.fields.filter((f) => f !== titleField && f !== bodyField && f[1].trim());
  return {
    title: (titleField?.[1].trim() || o.subject || "New message").replace(/\s+/g, " "),
    body: bodyField?.[1].trim() ?? "",
    fields: rest,
    tone: o.kind === "form" ? null : (severityFromFields(o.fields)?.tone ?? null),
    inbox: o.inboxName,
    url: o.url,
    at: o.at,
  };
}

/** Cuts to `max` UTF-16 units without splitting a surrogate pair, adding an ellipsis. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 1;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--; // don't leave half an emoji
  return s.slice(0, Math.max(0, end)) + "…";
}

const enc = new TextEncoder();
const dec = new TextDecoder();
/** Cuts to `max` UTF-8 bytes on a character boundary (ntfy limits bytes, not characters). */
export function clipBytes(s: string, max: number): string {
  const b = enc.encode(s);
  if (b.length <= max) return s;
  let end = max - 3; // room for the ellipsis
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return dec.decode(b.slice(0, end)) + "…";
}

const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const EMOJI: Record<Tone, string> = { danger: "🔴", warn: "🟠", success: "🟢", info: "🔵" };
const COLOR: Record<Tone | "none", number> = { danger: 0xdc2626, warn: 0xf59e0b, success: 0x16a34a, info: 0x3b82f6, none: 0x64748b };

export interface OutboundRequest { url: string; init: { method: "POST"; headers: Record<string, string>; body: string } }
const json = (extra: Record<string, string> = {}) => ({ "content-type": "application/json", ...extra });

/** Headers from the sender that say what happened. Its signature headers are deliberately not among them. */
const PASS_ON = ["x-github-event", "x-github-delivery", "x-gitlab-event", "x-razorpay-event-id"];

export function buildRequest(type: DestinationType, cfg: DestinationConfig, n: Notice): OutboundRequest {
  switch (type) {
    case "webhook": {
      const o = n.original;
      const headers: Record<string, string> = { "content-type": o?.contentType ?? "application/json", "user-agent": "MailLess-Webhook" };
      if (o) {
        for (const name of PASS_ON) if (o.headers[name]) headers[name] = o.headers[name];
        headers["x-mailless-message-id"] = o.messageId;
        headers["x-mailless-hops"] = String(hopsOf(o) + 1);
        if (o.rebuilt) headers["x-mailless-rebuilt"] = "true";
      }
      const body = o?.body ?? JSON.stringify({ title: n.title, message: n.body, ...Object.fromEntries(n.fields) });
      return { url: (cfg as { url: string }).url, init: { method: "POST", headers, body } };
    }
    case "discord": {
      // 25 fields / 6000 characters in total is Discord's ceiling; staying far under it means a long message is shortened, never refused.
      const fields = n.fields.slice(0, 8).map(([k, v]) => ({ name: clip(k, 64), value: clip(v, 256), inline: v.length < 40 }));
      return {
        url: (cfg as { url: string }).url,
        init: {
          method: "POST", headers: json(),
          body: JSON.stringify({
            // A stranger's text must never ping @everyone or a role.
            allowed_mentions: { parse: [] },
            embeds: [{
              title: clip(n.title, 256), url: n.url, description: n.body ? clip(n.body, 3000) : undefined, color: COLOR[n.tone ?? "none"],
              fields, footer: { text: clip(n.inbox, 100) }, timestamp: new Date(n.at).toISOString(),
            }],
          }),
        },
      };
    }
    case "slack": {
      const head = `${n.tone ? EMOJI[n.tone] + " " : ""}*${slackEscape(clip(n.title, 200))}*${n.body ? "\n" + slackEscape(clip(n.body, 2500)) : ""}`;
      const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: head } }];
      const fields = n.fields.slice(0, 8).map(([k, v]) => ({ type: "mrkdwn", text: clip(`*${slackEscape(clip(k, 40))}*\n${slackEscape(clip(v, 200))}`, 300) }));
      if (fields.length) blocks.push({ type: "section", fields });
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `${slackEscape(clip(n.inbox, 80))} · <${n.url}|Open in MailLess>` }] });
      // `text` is what notifications and screen readers show, so it carries the content too.
      return { url: (cfg as { url: string }).url, init: { method: "POST", headers: json(), body: JSON.stringify({ text: slackEscape(clip(`${n.title}${n.body ? " — " + n.body : ""}`, 300)), blocks }) } };
    }
    case "telegram": {
      const c = cfg as { token: string; chat_id: string };
      const lines = [`${n.tone ? EMOJI[n.tone] + " " : ""}${n.title}`, n.body, ...n.fields.slice(0, 8).map(([k, v]) => `${k}: ${clip(v, 200)}`), `${n.inbox} · ${n.url}`].filter(Boolean);
      // No parse_mode, so nothing a stranger typed is read as formatting.
      return { url: `https://api.telegram.org/bot${c.token}/sendMessage`, init: { method: "POST", headers: json(), body: JSON.stringify({ chat_id: c.chat_id, text: clip(lines.join("\n\n"), 4000), disable_web_page_preview: true }) } };
    }
    case "ntfy": {
      const c = cfg as { server: string; topic: string; token?: string };
      const tags = n.tone === "danger" ? ["rotating_light"] : n.tone === "warn" ? ["warning"] : n.tone === "success" ? ["white_check_mark"] : [];
      const text = [n.body, ...n.fields.slice(0, 6).map(([k, v]) => `${k}: ${clip(v, 120)}`)].filter(Boolean).join("\n") || n.inbox;
      // Published as JSON to the server root, so a non-ASCII title is fine (headers aren't).
      return {
        url: `${c.server}/`,
        init: {
          method: "POST", headers: json(c.token ? { authorization: `Bearer ${c.token}` } : {}),
          body: JSON.stringify({ topic: c.topic, title: clip(n.title, 200), message: clipBytes(text, 3900), priority: n.tone === "danger" ? 4 : 3, tags, click: n.url }),
        },
      };
    }
  }
}

// ---- delivery ---------------------------------------------------------------------------------

export type Outcome = { ok: true } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error: error.replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, 200) });

/** An outcome plus what actually came back, for the delivery history. */
export interface Attempt { outcome: Outcome; status_code: number | null; snippet: string | null }

function interpret(type: Exclude<DestinationType, "webhook">, status: number, text: string): Outcome {
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* plain text */ }
  const name = { discord: "Discord", slack: "Slack", telegram: "Telegram", ntfy: "ntfy" }[type];
  if (status === 429) return fail(`${name} is rate limiting this destination (429). Try again in a minute.`);
  switch (type) {
    case "discord": return status === 204 || status === 200 ? { ok: true } : fail(`Discord refused it (${status}): ${typeof body.message === "string" ? body.message : text.slice(0, 80)}`);
    case "slack": return status === 200 && text.trim() === "ok" ? { ok: true } : fail(`Slack refused it (${status}): ${text.slice(0, 80)}`);
    case "telegram": {
      if (body.ok === true) return { ok: true };
      const wait = (body.parameters as { retry_after?: number } | undefined)?.retry_after;
      return fail(`Telegram refused it (${status}): ${typeof body.description === "string" ? body.description : "unknown error"}${wait ? ` Try again in ${wait}s.` : ""}`);
    }
    case "ntfy": return status === 200 ? { ok: true } : fail(`ntfy refused it (${status}): ${typeof body.error === "string" ? body.error : text.slice(0, 80)}`);
  }
}

function hopsOf(o: Original | undefined): number {
  return Math.max(0, Math.floor(Number(o?.headers["x-mailless-hops"]) || 0));
}

/** The first 500 characters of a response, without reading the rest of however much an endpoint sends. */
async function snippetOf(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    while (out.length < 500) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  } catch { /* what arrived is enough */ }
  void reader.cancel().catch(() => {});
  return out.slice(0, 500);
}

/**
 * Sends one notice. Redirects are never followed (an allowed host must not be able to bounce the request elsewhere), a slow
 * service gives up after five seconds, and for chat and push a network error or 5xx is tried once more. A webhook is sent
 * exactly once: the receiver may have acted on it, and Replay is there for the rest. Error text never contains the config.
 */
export async function attempt(env: Env, type: DestinationType, cfg: DestinationConfig, notice: Notice): Promise<Attempt> {
  const none = (error: string): Attempt => ({ outcome: fail(error), status_code: null, snippet: null });
  if (type === "webhook" && hopsOf(notice.original) >= MAX_HOPS) return none(`Not sent: this message has already been forwarded ${MAX_HOPS} times (a loop?).`);
  const req = buildRequest(type, cfg, notice);
  const secret = type === "webhook" ? (cfg as { secret?: string }).secret : undefined;
  if (secret) req.init.headers["x-mailless-signature"] = `sha256=${toHex(await hmac(secret, req.init.body))}`;
  // Only for local development and tests: swap the origin *after* the address passed validation, so the validators stay under test.
  const to = new URL(req.url);
  const target = env.NOTIFY_API_BASE ? new URL(to.pathname + to.search, env.NOTIFY_API_BASE).toString() : req.url;
  let last = none("Couldn't reach the service.");
  for (let i = 0; i < (type === "webhook" ? 1 : 2); i++) {
    try {
      const res = await fetch(target, { ...req.init, redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (res.status >= 300 && res.status < 400) return { outcome: fail("The service answered with a redirect, which isn't followed."), status_code: res.status, snippet: null };
      const snippet = await snippetOf(res);
      const outcome: Outcome = type === "webhook"
        ? res.status >= 200 && res.status < 300 ? { ok: true } : fail(`The endpoint answered ${res.status}${snippet ? `: ${snippet.slice(0, 80)}` : "."}`)
        : interpret(type, res.status, snippet);
      last = { outcome, status_code: res.status, snippet: snippet || null };
      if (outcome.ok || res.status < 500) return last;
    } catch (e) {
      last = none((e as Error)?.name === "TimeoutError" ? "Timed out after 5 seconds." : "Couldn't reach the service.");
    }
  }
  return last;
}

export async function deliver(env: Env, type: DestinationType, cfg: DestinationConfig, notice: Notice): Promise<Outcome> {
  return (await attempt(env, type, cfg, notice)).outcome;
}

// ---- stored destinations ----------------------------------------------------------------------

export interface DestinationRow {
  id: string; mapping_id: string; type: string; name: string; summary: string; config: string; enabled: number; rules: string;
  last_status: string | null; last_error: string | null; last_at: number | null; created_at: number;
}

export function rowToDestination(r: DestinationRow): Destination {
  return {
    id: r.id, inbox_id: r.mapping_id, type: r.type as DestinationType, name: r.name, summary: r.summary, enabled: !!r.enabled, rules: storedRules(r.rules),
    last_status: r.last_status === "ok" || r.last_status === "failed" ? r.last_status : null, last_error: r.last_error, last_at: r.last_at, created_at: r.created_at,
  };
}

export async function sealConfig(env: Env, id: string, cfg: DestinationConfig): Promise<string> {
  return seal(env, JSON.stringify(cfg), `dest:${id}`);
}

/**
 * Sends to one stored destination and records how it went: on the destination (only when it changed, to spare D1 writes)
 * and, given a message, in that message's delivery history.
 */
export async function deliverRow(env: Env, r: DestinationRow, notice: Notice, history?: { messageId: string; attempt: "auto" | "replay" }): Promise<Attempt> {
  let result: Attempt;
  const opened = await unseal(env, r.config, `dest:${r.id}`);
  let cfg: DestinationConfig | null = null;
  try { cfg = opened ? (JSON.parse(opened) as DestinationConfig) : null; } catch { cfg = null; }
  if (!cfg) result = { outcome: fail("The saved settings can't be read. Remove this destination and add it again."), status_code: null, snippet: null };
  else result = await attempt(env, r.type as DestinationType, cfg, notice);
  const { outcome } = result;
  if (history) {
    await logDelivery(env, {
      message_id: history.messageId, target_id: r.id, type: r.type as DestinationType, name: r.name, status_code: result.status_code,
      success: outcome.ok, response_snippet: result.snippet ?? (outcome.ok ? null : outcome.error), attempt_type: history.attempt,
    });
  }
  const status = outcome.ok ? "ok" : "failed";
  if (r.last_status !== status || !outcome.ok) {
    await env.DB.prepare("UPDATE destinations SET last_status = ?, last_error = ?, last_at = ? WHERE id = ?")
      .bind(status, outcome.ok ? null : outcome.error, Date.now(), r.id).run().catch((e) => console.error("couldn't record a delivery result", e));
  }
  return result;
}

/**
 * Pushes a new message to every enabled destination whose rules match. Never throws and never affects the sender or the email copy:
 * a failure is only recorded on the destination and, given a `messageId`, on the message (both shown in the dashboard).
 */
export async function notifyDestinations(env: Env, inboxId: string, notice: Notice, fields: [string, string][], opts: { ignoreRules?: boolean; messageId?: string } = {}): Promise<{ attempted: number; failed: number }> {
  let rows: DestinationRow[] = [];
  try {
    rows = (await env.DB.prepare("SELECT * FROM destinations WHERE mapping_id = ? AND enabled = 1 ORDER BY created_at").bind(inboxId).all<DestinationRow>()).results;
  } catch (e) {
    console.error("couldn't load destinations", e);
    return { attempted: 0, failed: 0 };
  }
  const due = rows.filter((r) => opts.ignoreRules || matchesRules(storedRules(r.rules) as MatchRule[], fields));
  const history = opts.messageId ? { messageId: opts.messageId, attempt: "auto" as const } : undefined;
  const results = await Promise.allSettled(due.map((r) => deliverRow(env, r, notice, history)));
  if (opts.messageId && rows.length) {
    // One write with the whole list: a write per destination would have them overwriting each other.
    const record: Delivery[] = rows.map((r) => {
      const base = { type: r.type as DestinationType, name: r.name };
      const res = results[due.indexOf(r)];
      if (!res) return { ...base, status: "held" };
      if (res.status === "fulfilled" && res.value.outcome.ok) return { ...base, status: "sent" };
      return { ...base, status: "failed", error: res.status === "fulfilled" && !res.value.outcome.ok ? res.value.outcome.error : "Couldn't deliver." };
    });
    await env.DB.prepare("UPDATE messages SET deliveries = ? WHERE id = ?").bind(JSON.stringify(record), opts.messageId)
      .run().catch((e) => console.error("couldn't record where a message went", e));
  }
  return { attempted: due.length, failed: results.filter((x) => x.status === "rejected" || !x.value.outcome.ok).length };
}
