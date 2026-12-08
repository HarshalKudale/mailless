import type { Env } from "./env";
import type { DestinationAddress, OnboardedDomain, SendingDnsRecord, SendingDomain, WorkersPlan } from "../shared/types";
import { seal, unseal } from "./secret-box";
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

// ---- token: optional CF_API_TOKEN secret, else the one connected from the dashboard (D1) ----

const TOKEN_KEY = "cf_api_token";
const ACCOUNT_KEY = "cf_account_id";

/** True for a real-looking secret value ("none"/blank placeholders from the deploy form don't count). */
function usableToken(t: string | undefined): t is string {
  return !!t && t.trim().length > 8;
}

interface Caches {
  token?: { at: number; token: string | null; oauth: boolean; unreadable: boolean };
  zones?: { at: number; zones: Zone[] };
  account?: { id: string; name: string | null };
  domains?: { at: number; domains: SendingDomain[] };
  plan?: { at: number; plan: WorkersPlan | null };
}

/** Per user: one tenant's token, domains or account must never answer for another. */
const caches = new Map<string, Caches>();
function cacheOf(env: Env): Caches {
  const who = env.TENANT === undefined ? "instance" : `u:${env.TENANT}`;
  let c = caches.get(who);
  if (!c) caches.set(who, (c = {}));
  return c;
}

export type TokenSource = "env" | "dashboard" | "oauth" | null;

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

/** `token` is null for an OAuth connection: it is fetched (and renewed) only when a call is actually made. */
async function resolveToken(env: Env): Promise<{ token: string | null; source: TokenSource; unreadable: boolean }> {
  if (usableToken(env.CF_API_TOKEN)) return { token: env.CF_API_TOKEN.trim(), source: "env", unreadable: false };
  // Very short TTL: another isolate may have connected/disconnected since we last looked.
  const cache = cacheOf(env);
  if (!cache.token || Date.now() - cache.token.at > 5_000) {
    const link = env.TENANT === undefined ? undefined : env.EXTENSION?.cloudflare;
    const grant = link ? await link.state(env) : "none";
    const name = settingKey(env, TOKEN_KEY);
    const stored = grant === "connected" ? null : await getSetting(env, name);
    const token = stored ? await unseal(env, stored, name) : null;
    // Unreadable also covers a grant Cloudflare has withdrawn: either way, connect again.
    cache.token = { at: Date.now(), token, oauth: grant === "connected", unreadable: !token && (grant === "dead" || !!stored) };
  }
  const c = cache.token;
  if (c.oauth) return { token: null, source: "oauth", unreadable: false };
  return c.token ? { token: c.token, source: "dashboard", unreadable: false } : { token: null, source: null, unreadable: c.unreadable };
}

export async function tokenSource(env: Env): Promise<TokenSource> {
  return (await resolveToken(env)).source;
}

export async function tokenConfigured(env: Env): Promise<boolean> {
  return (await tokenSource(env)) !== null;
}

/** A token is saved but can't be opened (the admin password changed since it was connected). */
export async function tokenUnreadable(env: Env): Promise<boolean> {
  return (await resolveToken(env)).unreadable;
}

/** Stored encrypted (see secret-box.ts); the account is remembered so a token that spans several accounts stays pinned to one. */
export async function saveToken(env: Env, token: string, accountId?: string | null): Promise<void> {
  await putSetting(env, settingKey(env, TOKEN_KEY), await seal(env, token, settingKey(env, TOKEN_KEY)));
  if (accountId) await putSetting(env, settingKey(env, ACCOUNT_KEY), accountId);
  else await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, ACCOUNT_KEY)).run();
  bustCaches();
}

export async function clearToken(env: Env): Promise<void> {
  if (env.TENANT !== undefined) await env.EXTENSION?.cloudflare?.disconnect(env);
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, TOKEN_KEY)).run();
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(settingKey(env, ACCOUNT_KEY)).run();
  bustCaches();
}

/** Which required permission a candidate token is missing. */
export type TokenProblem = "token" | "zone" | "routing" | "account";

export class TokenCheckError extends Error {
  constructor(
    public problem: TokenProblem,
    message: string,
    public accounts?: { id: string; name: string | null }[],
  ) {
    super(message);
  }
}

export interface TokenInspection {
  account: { id: string; name: string | null };
  domains: number;
  addresses: number;
  verified: number;
  /** Whether the token can also read Email Sending status (nice to have: marks domains "ready to send"). */
  sending_readable: boolean;
}

/** Cloudflare answers 403 for both "no such token" and "token lacks permission"; only the code/message tells them apart. */
const isInvalidToken = (e: unknown) =>
  e instanceof CfApiError && ([1000, 6003, 6111].includes(e.code ?? 0) || /invalid (access|api) token|invalid request headers|invalid format/i.test(e.message));

const isAuthError = (e: unknown) => e instanceof CfApiError && (e.status === 400 || e.status === 401 || e.status === 403);

/**
 * Check a candidate token before saving it, and say exactly which permission is missing:
 * Zone › Zone › Read (needed to list domains) and Account › Email Routing Addresses › Edit (list/add inboxes).
 */
export async function inspectToken(env: Env, token: string, accountId?: string): Promise<TokenInspection> {
  const probe = { ...env, CF_API_TOKEN: token, CF_ACCOUNT_ID: accountId ?? env.CF_ACCOUNT_ID } as Env;
  try {
    let zones: Zone[];
    try {
      zones = await listZones(probe);
    } catch (e) {
      if (isInvalidToken(e)) throw new TokenCheckError("token", "Cloudflare didn't accept this token. Copy it again in full.");
      if (isAuthError(e)) throw new TokenCheckError("zone", "This token can't read your domains.");
      throw e;
    }
    if (zones.length === 0) throw new TokenCheckError("zone", "This token doesn't cover any of your domains.");
    // A token can span several accounts; Email Routing inboxes belong to exactly one, so make the user pick.
    const seen = new Map<string, { id: string; name: string | null }>();
    for (const z of zones) seen.set(z.account.id, { id: z.account.id, name: z.account.name });
    const accounts = [...seen.values()];
    if (accountId && !seen.has(accountId) && !env.CF_ACCOUNT_ID) throw new TokenCheckError("account", "That account isn't covered by this token.", accounts);
    if (!probe.CF_ACCOUNT_ID && accounts.length > 1) throw new TokenCheckError("account", "Which Cloudflare account does this site run on?", accounts);
    const account = probe.CF_ACCOUNT_ID ? (seen.get(probe.CF_ACCOUNT_ID) ?? (await resolveAccount(probe))) : accounts[0];
    let addresses: Omit<DestinationAddress, "used_by">[];
    try {
      addresses = await listDestinations(probe);
    } catch (e) {
      if (isAuthError(e)) throw new TokenCheckError("routing", "This token can't manage verified addresses.");
      throw e;
    }
    let sending_readable = false;
    try {
      await cf(probe, `/zones/${zones[0].id}/email/sending/subdomains`);
      sending_readable = true;
    } catch {
      /* optional */
    }
    return { account, domains: zones.length, addresses: addresses.length, verified: addresses.filter((a) => a.verified).length, sending_readable };
  } finally {
    bustCaches(); // the probe filled the caches with the candidate token's view
  }
}

async function cf<T>(env: Env, path: string, init?: RequestInit): Promise<CfEnvelope<T>> {
  const found = await resolveToken(env);
  const token = found.source === "oauth" ? ((await env.EXTENSION?.cloudflare?.token(env)) ?? null) : found.token;
  if (!token) throw new CfApiError("Cloudflare isn't connected. Connect your account in Settings.", found.source === "oauth" ? 401 : 400);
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
  if (env.CF_ACCOUNT_ID?.trim()) return { id: env.CF_ACCOUNT_ID.trim(), name: null };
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
  if (r.result.length === 0) throw new CfApiError("The API token cannot see any account. Set the CF_ACCOUNT_ID variable.", 400);
  throw new CfApiError("The API token can see several accounts. Set the CF_ACCOUNT_ID variable.", 400);
}

interface RawAddress {
  id?: string;
  tag?: string;
  email?: string;
  created?: string;
  verified?: string | null;
}

function mapAddress(a: RawAddress): Omit<DestinationAddress, "used_by"> {
  return {
    id: a.id ?? a.tag ?? a.email ?? "",
    email: (a.email ?? "").toLowerCase(),
    verified: !!a.verified,
    created: a.created ?? null,
    verified_at: a.verified ?? null,
  };
}

export async function listDestinations(env: Env): Promise<Omit<DestinationAddress, "used_by">[]> {
  const account = await resolveAccount(env);
  const out: Omit<DestinationAddress, "used_by">[] = [];
  for (let page = 1; page <= 4; page++) {
    const r = await cf<RawAddress[]>(env, `/accounts/${account.id}/email/routing/addresses?per_page=50&page=${page}`);
    out.push(...r.result.map(mapAddress));
    if (!r.result_info || page >= r.result_info.total_pages) break;
  }
  return out;
}

export async function addDestination(env: Env, email: string): Promise<Omit<DestinationAddress, "used_by">> {
  const account = await resolveAccount(env);
  const r = await cf<RawAddress>(env, `/accounts/${account.id}/email/routing/addresses`, {
    method: "POST",
    body: JSON.stringify({ email }),
  });
  return mapAddress(r.result);
}

export async function deleteDestination(env: Env, id: string): Promise<void> {
  const account = await resolveAccount(env);
  await cf(env, `/accounts/${account.id}/email/routing/addresses/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Sending-enabled domains across the zones this token can see. */
export async function listSendingDomains(env: Env): Promise<SendingDomain[]> {
  const cache = cacheOf(env);
  if (cache.domains && Date.now() - cache.domains.at < 60_000) return cache.domains.domains;
  const zones = (await listZones(env)).slice(0, 40); // stay well under the 50-subrequest Free-plan cap
  const results = await Promise.allSettled(
    zones.map((z) =>
      cf<{ name: string; enabled: boolean }[]>(env, `/zones/${z.id}/email/sending/subdomains`).then((r) =>
        r.result.map((s) => ({ name: s.name.replace(/^\*\./, ""), zone: z.name, enabled: s.enabled })),
      ),
    ),
  );
  const domains: SendingDomain[] = [];
  for (const r of results) if (r.status === "fulfilled") domains.push(...r.value);
  domains.sort((a, b) => a.name.localeCompare(b.name));
  cache.domains = { at: Date.now(), domains };
  return domains;
}

/** The domain isn't one of the zones this token can see, so Cloudflare can't onboard it. */
export class DomainNotInAccountError extends Error {}

/**
 * Turn on Email Sending for a domain (the same as Onboard Domain in the dashboard). The domain can be a zone itself
 * or a subdomain of one; the longest matching zone is used. Needs a token with Account › Email Sending › Edit.
 * Creating is idempotent: Cloudflare re-enables a domain that already exists.
 */
export async function onboardSendingDomain(env: Env, domain: string): Promise<OnboardedDomain> {
  const name = domain.trim().toLowerCase();
  const zone = (await listZones(env))
    .filter((z) => name === z.name || name.endsWith("." + z.name))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (!zone) throw new DomainNotInAccountError(name);
  const created = await cf<{ name: string; enabled: boolean; tag?: string }>(env, `/zones/${zone.id}/email/sending/subdomains`, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  cacheOf(env).domains = undefined;
  let records: SendingDnsRecord[] = [];
  if (created.result.tag) {
    try {
      const dns = await cf<{ type: string; name: string; content: string; priority?: number }[]>(
        env,
        `/zones/${zone.id}/email/sending/subdomains/${encodeURIComponent(created.result.tag)}/dns`,
      );
      records = dns.result.map((r) => ({ type: r.type, name: r.name, content: r.content, ...(r.priority !== undefined ? { priority: r.priority } : {}) }));
    } catch {
      /* the records are informational; onboarding itself succeeded */
    }
  }
  return { name: created.result.name?.replace(/^\*\./, "") || name, zone: zone.name, enabled: created.result.enabled, records };
}

interface RawSubscription {
  state?: string;
  rate_plan?: { id?: string; public_name?: string; externally_managed?: boolean };
  product?: { name?: string };
}

/**
 * Reads the account's subscription list and says whether it includes a paid Workers plan. Cloudflare doesn't document a
 * "which Workers plan am I on" call, so this is a best-effort reading of `GET /accounts/:id/subscriptions`: it
 * looks for an active subscription whose plan or product is a paid Workers one. `null` means "can't tell"
 * (token without permission, unexpected shape); nothing here is ever required to send mail, since the dashboard
 * setting overrides it.
 */
export function readWorkersPlan(subscriptions: unknown): WorkersPlan | null {
  if (!Array.isArray(subscriptions)) return null;
  for (const raw of subscriptions as RawSubscription[]) {
    const label = `${raw?.rate_plan?.id ?? ""} ${raw?.rate_plan?.public_name ?? ""} ${raw?.product?.name ?? ""}`;
    const active = /^(paid|provisioned|trial)$/i.test(raw?.state ?? "");
    if (active && /workers/i.test(label) && /paid|standard|bundled|unbound/i.test(label) && !/free/i.test(label)) return "paid";
  }
  return "free";
}

/** What Cloudflare says about the connected account's Workers plan, or `null` when there's no token or it can't tell. Cached for 10 minutes. */
export async function detectWorkersPlan(env: Env): Promise<WorkersPlan | null> {
  const cache = cacheOf(env);
  if (cache.plan && Date.now() - cache.plan.at < 600_000) return cache.plan.plan;
  let plan: WorkersPlan | null = null;
  try {
    if (await tokenConfigured(env)) {
      const account = await resolveAccount(env);
      const r = await cf<unknown>(env, `/accounts/${account.id}/subscriptions`);
      plan = readWorkersPlan(r.result);
    }
  } catch {
    plan = null; // typically a token without billing access: fall back to the manual setting
  }
  cache.plan = { at: Date.now(), plan };
  return plan;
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
    if (e.code === 10208) throw fail("E_RECIPIENT_PLAN_RESTRICTED", e.message);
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
