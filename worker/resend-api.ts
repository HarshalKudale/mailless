import type { Env } from "./env";
import type { ResendDomain } from "../shared/types";
import { seal, unseal } from "./secret-box";
import { settingKey } from "./settings";

/**
 * Resend as an email provider. It needs one thing: an API key. Mail goes out through `POST /emails` from a domain verified in the
 * Resend account, and unlike Cloudflare's Free plan it sends to any recipient, so there is nothing to verify per address.
 * https://resend.com/docs/api-reference/emails/send-email
 */
const DEFAULT_API = "https://api.resend.com";
const KEY_SETTING = "resend_api_key";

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
const base = (env: Env) => (env.RESEND_API_BASE?.trim() || DEFAULT_API).replace(/\/$/, "");

/** Per user: one tenant's key must never answer for another. */
const keyCache = new Map<string, { at: number; key: string | null; unreadable: boolean }>();
export const bustResendCache = () => keyCache.clear();

async function setting(env: Env, key: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;
}

async function resolveKey(env: Env): Promise<{ key: string | null; source: "env" | "dashboard" | null; unreadable: boolean }> {
  if (usable(env.RESEND_API_KEY)) return { key: env.RESEND_API_KEY.trim(), source: "env", unreadable: false };
  const name = settingKey(env, KEY_SETTING);
  let cached = keyCache.get(name);
  if (!cached || Date.now() - cached.at > 5_000) {
    const stored = await setting(env, name);
    const key = stored ? await unseal(env, stored, name) : null;
    cached = { at: Date.now(), key, unreadable: !!stored && key === null };
    keyCache.set(name, cached);
  }
  return cached.key ? { key: cached.key, source: "dashboard", unreadable: false } : { key: null, source: null, unreadable: cached.unreadable };
}

export async function resendStatus(env: Env): Promise<{ configured: boolean; unreadable: boolean; source: "env" | "dashboard" | null }> {
  const r = await resolveKey(env);
  return { configured: r.source !== null, unreadable: r.unreadable, source: r.source };
}
export const resendConfigured = async (env: Env) => (await resolveKey(env)).source !== null;

export async function saveResendKey(env: Env, key: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).bind(settingKey(env, KEY_SETTING), await seal(env, key, settingKey(env, KEY_SETTING)), Date.now()).run();
  bustResendCache();
}

export async function clearResendKey(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, KEY_SETTING)).run();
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

async function call(env: Env, key: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(base(env) + path, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "MailLess", ...(init?.headers ?? {}) },
  });
}

export interface KeyInspection {
  /** False for a "sending access" key: it can send, but Resend won't let it list domains. */
  domains_readable: boolean;
  domains: ResendDomain[];
}

const toDomain = (d: { name: string; status?: string }): ResendDomain => ({ name: d.name, status: d.status ?? "unknown", verified: d.status === "verified" });

async function listWith(env: Env, key: string): Promise<KeyInspection> {
  const res = await call(env, key, "/domains");
  if (res.ok) {
    const j = (await res.json()) as { data?: { name: string; status?: string }[] };
    return { domains_readable: true, domains: (j.data ?? []).map(toDomain) };
  }
  const e = await failure(res);
  // A sending-only key is a perfectly good key for us: it just can't list domains, so the sender domain is typed instead.
  if (e.resendName === "restricted_api_key" && res.status === 401) return { domains_readable: false, domains: [] };
  throw e;
}

/** Is this a working key, and what can it see? Throws ResendError when Resend refuses it. */
export const inspectResendKey = (env: Env, key: string) => listWith(env, key);

/** Domains of the connected account (empty and `readable: false` for a sending-only key). */
export async function listResendDomains(env: Env): Promise<KeyInspection & { configured: boolean }> {
  const { key } = await resolveKey(env);
  if (!key) return { configured: false, domains_readable: false, domains: [] };
  return { configured: true, ...(await listWith(env, key)) };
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
  const { key } = await resolveKey(env);
  if (!key) throw new ResendError("Resend isn't connected. Add your API key in Account settings → Resend.", 401, "missing_api_key");
  const res = await call(env, key, "/emails", {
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
