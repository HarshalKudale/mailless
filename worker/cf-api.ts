import type { Env } from "./env";
import type { DestinationAddress, SendingDomain } from "../shared/types";
import { settingKey } from "./settings";
import type { SendEmailBinding } from "./env";

const DEFAULT_API = "https://api.cloudflare.com/client/v4";

export class CfApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: number,
  ) {
    super(message);
  }
}

interface CfEnvelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
  result_info?: { page: number; total_pages: number };
}

// ---- connection: a signed-in account's own Cloudflare, linked by OAuth (an extension provides it) ----
//
// PostSink on its own has no connection to Cloudflare: its mail goes out through the Worker's `send_email` binding, and the
// domains and addresses it may use are the ones written down under Account settings (see sender-setup.ts).

const ACCOUNT_KEY = "cf_account_id";

interface Caches {
  link?: { at: number; state: "none" | "connected" | "dead" };
  zones?: { at: number; zones: Zone[] };
  account?: { id: string; name: string | null };
  domains?: { at: number; domains: CfDomain[] };
}

/** Per user: one tenant's domains or account must never answer for another. */
const caches = new Map<string, Caches>();
function cacheOf(env: Env): Caches {
  const who = env.TENANT === undefined ? "instance" : `u:${env.TENANT}`;
  let c = caches.get(who);
  if (!c) caches.set(who, (c = {}));
  return c;
}

export type TokenSource = "oauth" | null;

async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function putSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(key, value, Date.now())
    .run();
}

/** Very short TTL: another isolate may have connected or disconnected since we last looked. */
async function linkState(env: Env): Promise<"none" | "connected" | "dead"> {
  const link = env.TENANT === undefined ? undefined : env.EXTENSION?.cloudflare;
  if (!link) return "none";
  const cache = cacheOf(env);
  if (!cache.link || Date.now() - cache.link.at > 5_000) cache.link = { at: Date.now(), state: await link.state(env) };
  return cache.link.state;
}

export async function tokenSource(env: Env): Promise<TokenSource> {
  return (await linkState(env)) === "connected" ? "oauth" : null;
}

export async function tokenConfigured(env: Env): Promise<boolean> {
  return (await tokenSource(env)) !== null;
}

/** It was connected, and Cloudflare has withdrawn the grant: connect again. */
export async function tokenUnreadable(env: Env): Promise<boolean> {
  return (await linkState(env)) === "dead";
}

/** Ends the connection and forgets which account was chosen. */
export async function disconnect(env: Env): Promise<void> {
  if (env.TENANT !== undefined) await env.EXTENSION?.cloudflare?.disconnect(env);
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, ACCOUNT_KEY)).run();
  bustCaches();
}

async function cf<T>(env: Env, path: string, init?: RequestInit): Promise<CfEnvelope<T>> {
  const state = await linkState(env);
  const token = state === "connected" ? ((await env.EXTENSION?.cloudflare?.token(env)) ?? null) : null;
  if (!token) throw new CfApiError("Cloudflare isn't connected. Connect your account in Settings.", state === "none" ? 400 : 401);
  const res = await fetch((env.CF_API_BASE?.trim() || DEFAULT_API) + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  let body: CfEnvelope<T> | null = null;
  try {
    body = (await res.json()) as CfEnvelope<T>;
  } catch {
    /* non-JSON error */
  }
  if (!res.ok || !body?.success) {
    const e = body?.errors?.[0];
    throw new CfApiError(e?.message ?? `Cloudflare API error (${res.status})`, res.status, e?.code);
  }
  return body;
}

interface Zone {
  id: string;
  name: string;
  account: { id: string; name: string };
}

async function listZones(env: Env): Promise<Zone[]> {
  const cache = cacheOf(env);
  if (cache.zones && Date.now() - cache.zones.at < 60_000) return cache.zones.zones;
  const zones: Zone[] = [];
  for (let page = 1; page <= 3; page++) {
    const r = await cf<Zone[]>(env, `/zones?per_page=50&page=${page}&status=active`);
    zones.push(...r.result);
    if (!r.result_info || page >= r.result_info.total_pages) break;
  }
  cache.zones = { at: Date.now(), zones };
  return zones;
}

export async function resolveAccount(env: Env): Promise<{ id: string; name: string | null }> {
  const cache = cacheOf(env);
  if (cache.account) return cache.account;
  const pinned = await getSetting(env, settingKey(env, ACCOUNT_KEY));
  // Zones carry their account (and its name), so Zone:Read is enough to discover it.
  try {
    const zones = await listZones(env);
    const accounts = new Map(zones.map((z) => [z.account.id, z.account.name] as const));
    if (pinned) return (cache.account = { id: pinned, name: accounts.get(pinned) ?? null });
    if (accounts.size === 1) {
      const [id, name] = [...accounts][0];
      return (cache.account = { id, name });
    }
    if (accounts.size > 1) throw new CfApiError("The connection covers several Cloudflare accounts. Pick one under Account settings → Cloudflare.", 400);
  } catch (e) {
    if (e instanceof CfApiError && e.status === 400 && /several/.test(e.message)) throw e;
    if (pinned) return (cache.account = { id: pinned, name: null });
  }
  const r = await cf<{ id: string; name: string }[]>(env, "/accounts?per_page=5");
  if (r.result.length === 1) return (cache.account = { id: r.result[0].id, name: r.result[0].name });
  if (r.result.length === 0) throw new CfApiError("The connection cannot see any Cloudflare account.", 400);
  throw new CfApiError("The connection covers several Cloudflare accounts. Pick one under Account settings → Cloudflare.", 400);
}

/** A verified destination address of the linked account. */
export type CfAddress = Omit<DestinationAddress, "used_by" | "source" | "test">;
export type CfDomain = Omit<SendingDomain, "test">;

interface RawAddress {
  id?: string;
  tag?: string;
  email?: string;
  created?: string;
  verified?: string | null;
}

function mapAddress(a: RawAddress): CfAddress {
  return {
    id: a.id ?? a.tag ?? a.email ?? "",
    email: (a.email ?? "").toLowerCase(),
    verified: !!a.verified,
    created: a.created ?? null,
    verified_at: a.verified ?? null,
  };
}

export async function listDestinations(env: Env): Promise<CfAddress[]> {
  const account = await resolveAccount(env);
  const out: CfAddress[] = [];
  for (let page = 1; page <= 4; page++) {
    const r = await cf<RawAddress[]>(env, `/accounts/${account.id}/email/routing/addresses?per_page=50&page=${page}`);
    out.push(...r.result.map(mapAddress));
    if (!r.result_info || page >= r.result_info.total_pages) break;
  }
  return out;
}

/** Sending-enabled domains across the zones this token can see. */
export async function listSendingDomains(env: Env): Promise<CfDomain[]> {
  const cache = cacheOf(env);
  if (cache.domains && Date.now() - cache.domains.at < 60_000) return cache.domains.domains;
  const zones = (await listZones(env)).slice(0, 40); // stay well under the 50-subrequest Free-plan cap
  const results = await Promise.allSettled(
    zones.map((z) =>
      cf<{ name: string; enabled: boolean }[]>(env, `/zones/${z.id}/email/sending/subdomains`).then((r) =>
        r.result.map((s) => ({ name: s.name.replace(/^\*\./, ""), zone: z.name, source: "cloudflare" as const, enabled: s.enabled })),
      ),
    ),
  );
  const domains: CfDomain[] = [];
  for (const r of results) if (r.status === "fulfilled") domains.push(...r.value);
  domains.sort((a, b) => a.name.localeCompare(b.name));
  cache.domains = { at: Date.now(), domains };
  return domains;
}

export async function listZoneNames(env: Env): Promise<string[]> {
  return (await listZones(env)).map((z) => z.name);
}

export function bustCaches(): void {
  caches.clear();
}

interface SendResult { message_id?: string; delivered?: string[]; queued?: string[]; permanent_bounces?: string[] }

/**
 * Email Sending over the REST API, with the connected token. With accounts this is used in place of the Worker's `send_email`
 * binding, which would send from the operator's own account.
 */
export async function sendViaCloudflare(env: Env, m: Parameters<SendEmailBinding["send"]>[0]): Promise<{ messageId: string }> {
  const address = (a: string | { email: string; name: string }) => (typeof a === "string" ? a : { address: a.email, name: a.name });
  const fail = (code: string, message: string) => Object.assign(new Error(message), { code });
  if (!(await tokenConfigured(env))) throw fail("E_CF_NOT_CONNECTED", "Cloudflare isn't connected. Connect it in Account settings → Cloudflare.");
  try {
    const account = await resolveAccount(env);
    const r = await cf<SendResult>(env, `/accounts/${account.id}/email/sending/send`, {
      method: "POST",
      body: JSON.stringify({ to: m.to, from: address(m.from), subject: m.subject, html: m.html, text: m.text, ...(m.replyTo ? { reply_to: address(m.replyTo) } : {}) }),
    });
    const sent = [...(r.result?.delivered ?? []), ...(r.result?.queued ?? [])];
    if (!sent.length && r.result?.permanent_bounces?.length) throw fail("E_RECIPIENT_BOUNCED", `Every address bounced: ${r.result.permanent_bounces.join(", ")}`);
    return { messageId: r.result?.message_id ?? "" };
  } catch (e) {
    if (!(e instanceof CfApiError)) throw e;
    // Cloudflare's own numbers, as the Workers binding names them (developers.cloudflare.com/email-service, REST error codes).
    const named: Record<number, string> = {
      10208: "E_RECIPIENT_PLAN_RESTRICTED", 10204: "E_SENDER_DOMAIN_NOT_CONFIGURED", 10203: "E_SENDER_DOMAIN_NOT_CONFIGURED",
      10206: "E_EMAIL_SENDING_NOT_READY", 10205: "E_RECIPIENT_SUPPRESSED", 10207: "E_ACCOUNT_SUSPENDED",
    };
    if (e.code !== undefined && named[e.code]) throw fail(named[e.code], e.message);
    if (e.status === 429) throw fail("E_RATE_LIMIT_EXCEEDED", e.message);
    if (e.status === 401 || e.status === 403) throw fail("E_CF_REFUSED", e.message);
    throw fail(`E_CF_${e.code ?? e.status}`, e.message);
  }
}

/** The accounts the connection reaches (an OAuth grant, or a token, can cover several). */
export async function listAccounts(env: Env): Promise<{ id: string; name: string | null }[]> {
  const seen = new Map((await listZones(env)).map((z) => [z.account.id, z.account.name]));
  return [...seen].map(([id, name]) => ({ id, name }));
}

/** Picks which of them to send through. False if it isn't one of them. */
export async function chooseAccount(env: Env, id: string): Promise<boolean> {
  if (!(await listAccounts(env)).some((a) => a.id === id)) return false;
  await putSetting(env, settingKey(env, ACCOUNT_KEY), id);
  bustCaches();
  return true;
}
