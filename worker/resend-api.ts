import type { Env } from "./env";
import type { ResendDomain } from "../shared/types";
import { seal, unseal } from "./secret-box";
import { settingKey } from "./settings";
import { isLocalHost } from "./transport";

/**
 * Resend as an email provider. It needs an API key and, for a server that answers the same way, optionally its address. Mail goes out through `POST /emails` from a domain verified in the
 * Resend account, and unlike Cloudflare's Free plan it sends to any recipient, so there is nothing to verify per address.
 * https://resend.com/docs/api-reference/emails/send-email
 */
const DEFAULT_API = "https://api.resend.com";
const KEY_SETTING = "resend_api_key";
const URL_SETTING = "resend_api_url";

export class ResendError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Resend's error `name`, e.g. "validation_error", "restricted_api_key", "rate_limit_exceeded". */
    public resendName: string,
  ) {
    super(message);
  }
  /** What the dashboard shows and stores on a failed copy. */
  get code(): string {
    if (this.status === 403 && /not verified/i.test(this.message)) return "E_RESEND_DOMAIN_NOT_VERIFIED";
    if (this.status === 403 && /testing emails|own email address/i.test(this.message)) return "E_RESEND_TEST_DOMAIN";
    if (this.status === 401 || this.resendName === "missing_api_key" || this.resendName === "suspended_api_key" || /api key is (invalid|not active)/i.test(this.message)) return "E_RESEND_BAD_KEY";
    if (this.status === 429) return /quota/.test(this.resendName) ? "E_RESEND_QUOTA" : "E_RESEND_RATE_LIMIT";
    return "E_RESEND_" + (this.resendName || "ERROR").toUpperCase();
  }
}

const usable = (k: string | undefined): k is string => !!k && k.trim().length > 8;

/**
 * The address to call, or why it can't be used. Empty means Resend itself. Anything else must be an https address of a public
 * server: with accounts it is called from our Worker on a stranger's say-so, so it may not point at an address or a name that
 * only a private network answers to. On its own, a server on your own network may use plain http.
 */
export function parseResendUrl(env: Env, raw: string): { url: string | null } | { error: string } {
  const text = raw.trim();
  if (!text) return { url: null };
  if (text.length > 200) return { error: "That address is too long." };
  let u: URL;
  try { u = new URL(text); } catch { return { error: "That isn't a web address. Use one like https://mail.example.com." }; }
  const local = isLocalHost(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && env.TENANT === undefined && local)) return { error: "The address has to start with https://." };
  if (u.username || u.password || u.search || u.hash) return { error: "Leave out anything after the host, such as a login or a query. The key has its own field." };
  if (env.TENANT !== undefined && (local || /^[\d.]+$/.test(u.hostname) || u.hostname.includes(":") || !u.hostname.includes("."))) return { error: "Use the public address of the server, by name." };
  const url = (u.origin + u.pathname).replace(/\/+$/, "");
  return { url: url === DEFAULT_API ? null : url };
}

/** Per user: one tenant's key must never answer for another. */
const keyCache = new Map<string, { at: number; key: string | null; url: string | null; unreadable: boolean }>();
export const bustResendCache = () => keyCache.clear();

async function setting(env: Env, key: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;
}

interface Resolved { key: string | null; url: string | null; source: "env" | "dashboard" | null; unreadable: boolean }

/**
 * The key and the address it goes to, as a pair. A key from the Worker's secrets only ever goes to the address from the Worker's
 * own settings, never to one saved from the dashboard: whoever can type an address there must not be able to collect that key.
 */
async function resolveKey(env: Env): Promise<Resolved> {
  if (usable(env.RESEND_API_KEY)) {
    const own = env.RESEND_API_URL ? parseResendUrl(env, env.RESEND_API_URL) : { url: null };
    return { key: env.RESEND_API_KEY.trim(), url: "url" in own ? own.url : null, source: "env", unreadable: false };
  }
  const name = settingKey(env, KEY_SETTING);
  let cached = keyCache.get(name);
  if (!cached || Date.now() - cached.at > 5_000) {
    const stored = await setting(env, name);
    const key = stored ? await unseal(env, stored, name) : null;
    cached = { at: Date.now(), key, url: key ? await setting(env, settingKey(env, URL_SETTING)) : null, unreadable: !!stored && key === null };
    keyCache.set(name, cached);
  }
  return cached.key ? { key: cached.key, url: cached.url, source: "dashboard", unreadable: false } : { key: null, url: null, source: null, unreadable: cached.unreadable };
}

export async function resendStatus(env: Env): Promise<{ configured: boolean; unreadable: boolean; source: "env" | "dashboard" | null; url: string | null }> {
  const r = await resolveKey(env);
  return { configured: r.source !== null, unreadable: r.unreadable, source: r.source, url: r.url };
}
export const resendConfigured = async (env: Env) => (await resolveKey(env)).source !== null;

/** Saves the key with the address it goes to (null for Resend itself), together, so one is never used with the other's old value. */
export async function saveResendKey(env: Env, key: string, url: string | null = null): Promise<void> {
  const upsert = "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at";
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(upsert).bind(settingKey(env, KEY_SETTING), await seal(env, key, settingKey(env, KEY_SETTING)), now),
    url
      ? env.DB.prepare(upsert).bind(settingKey(env, URL_SETTING), url, now)
      : env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, URL_SETTING)),
  ]);
  bustResendCache();
}

export async function clearResendKey(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, KEY_SETTING)),
    env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, URL_SETTING)),
  ]);
  bustResendCache();
}

/** Resend's error body is `{ statusCode, name, message }`; read it defensively since a proxy may put anything there. */
async function failure(res: Response): Promise<ResendError> {
  let name = "", message = `Resend answered ${res.status}`;
  try {
    const j = (await res.json()) as { name?: unknown; message?: unknown; error?: { name?: unknown; message?: unknown } };
    name = String(j.name ?? j.error?.name ?? "");
    message = String(j.message ?? j.error?.message ?? message);
  } catch { /* not JSON */ }
  return new ResendError(message.slice(0, 500), res.status, name);
}

/**
 * One call. A redirect is not followed, so the key is never carried to an address nobody checked; the server has to be called at
 * the address given. (The default is `api.resend.com`.)
 */
async function call(to: { key: string; url: string | null }, path: string, init?: RequestInit): Promise<Response> {
  const key = to.key;
  const target = to.url ?? DEFAULT_API;
  let res: Response;
  try {
    res = await fetch(target + path, {
      ...init,
      redirect: "manual",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "PostSink", ...(init?.headers ?? {}) },
    });
  } catch {
    throw new ResendError(`Couldn't reach ${new URL(target).host}.`, 502, "unreachable");
  }
  if (res.status >= 300 && res.status < 400) {
    throw new ResendError("The server answered with a redirect. Use the address it redirects to.", res.status, "redirect");
  }
  return res;
}

export interface KeyInspection {
  /** False for a "sending access" key: it can send, but Resend won't let it list domains. */
  domains_readable: boolean;
  domains: ResendDomain[];
}

const toDomain = (d: { name: string; status?: string }): ResendDomain => ({ name: d.name, status: d.status ?? "unknown", verified: d.status === "verified" });

async function listWith(to: { key: string; url: string | null }): Promise<KeyInspection> {
  const res = await call(to, "/domains");
  if (res.ok) {
    const j = (await res.json()) as { data?: { name: string; status?: string }[] };
    return { domains_readable: true, domains: (j.data ?? []).map(toDomain) };
  }
  const e = await failure(res);
  // A sending-only key is a perfectly good key for us: it just can't list domains, so the sender domain is typed instead.
  if (e.resendName === "restricted_api_key" && res.status === 401) return { domains_readable: false, domains: [] };
  // A server that answers like Resend may not list domains at all.
  if (res.status === 404 || res.status === 405) return { domains_readable: false, domains: [] };
  throw e;
}

/** Is this a working key, and what can it see? Throws ResendError when Resend refuses it. */
export const inspectResendKey = (key: string, url: string | null = null) => listWith({ key, url });

/** Domains of the connected account (empty and `readable: false` for a sending-only key). */
export async function listResendDomains(env: Env): Promise<KeyInspection & { configured: boolean }> {
  const { key, url } = await resolveKey(env);
  if (!key) return { configured: false, domains_readable: false, domains: [] };
  return { configured: true, ...(await listWith({ key, url })) };
}

export interface ResendMessage {
  from: string;
  fromName: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  replyTo: string | null;
}

/** Sends one email. Resend takes at most 50 recipients per call; an inbox has at most 10. */
export async function sendViaResend(env: Env, m: ResendMessage): Promise<{ messageId: string }> {
  const { key, url } = await resolveKey(env);
  if (!key) throw new ResendError("Resend isn't connected. Add your API key in Account settings → Resend.", 401, "missing_api_key");
  const res = await call({ key, url }, "/emails", {
    method: "POST",
    body: JSON.stringify({
      from: m.fromName ? `${m.fromName} <${m.from}>` : m.from,
      to: m.to,
      subject: m.subject,
      html: m.html,
      text: m.text,
      ...(m.replyTo ? { reply_to: m.replyTo } : {}),
    }),
  });
  if (!res.ok) throw await failure(res);
  const j = (await res.json().catch(() => ({}))) as { id?: string };
  return { messageId: j.id ?? "" };
}
