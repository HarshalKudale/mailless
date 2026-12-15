// The domains and addresses email goes out from and to, written down under Account settings → Cloudflare.
//
// On its own, PostSink sends through the Worker's `send_email` binding, which belongs to whoever deployed it. No token is
// involved, so nothing can be read from Cloudflare: you tell us your domains and addresses, we look at a domain's DNS (the
// same check OrangePost makes), and Cloudflare itself refuses a send that isn't allowed, whether the domain isn't yours
// or an address isn't verified on the Free plan. That refusal is shown on the failed copy, with how to fix it.
//
// With accounts, an extension links the account's own Cloudflare (OAuth), and its domains and verified addresses are read
// from there. The addresses written down here are added to that list, and are never checked either.

import type { Env } from "./env";
import type { DestinationAddress, DnsCheck, DnsRecordCheck, SendingDomain } from "../shared/types";
import { settingKey, getSetting, setSetting } from "./settings";
import * as cfApi from "./cf-api";

const DOMAINS_KEY = "sender_domains";
const EMAILS_KEY = "sender_emails";
export const MAX_DOMAINS = 25;
export const MAX_EMAILS = 200;

export const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Cloudflare Email Sending asks for these on a sending domain. */
const SPF_INCLUDE = "include:_spf.mx.cloudflare.net";
const DKIM_SELECTOR = "cf2024-1._domainkey";

/** Whether this is PostSink on its own (the Worker's binding sends) rather than an account's linked Cloudflare. */
export const workerMode = (env: Env): boolean => env.TENANT === undefined;

interface StoredDomain { name: string; added_at: number; dns?: DnsCheck }
interface StoredEmail { email: string; added_at: number }

async function read<T>(env: Env, key: string): Promise<T[]> {
  try {
    const parsed = JSON.parse((await getSetting(env, settingKey(env, key))) ?? "[]");
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}
const write = (env: Env, key: string, list: unknown[]) => setSetting(env, settingKey(env, key), JSON.stringify(list));

// ---- DNS ---------------------------------------------------------------------------------------------

async function txt(name: string): Promise<string[] | null> {
  try {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { Answer?: { type?: number; data?: string }[] };
    return (body.Answer ?? []).filter((a) => a.type === undefined || a.type === 16).map((a) => String(a.data ?? "").replace(/^"|"$/g, "").replace(/"\s*"/g, ""));
  } catch {
    return null;
  }
}

/** Looks for the records Cloudflare Email Sending needs on the domain. Only DNS is asked: who owns the domain is Cloudflare's to say. */
export async function checkDns(name: string): Promise<DnsCheck> {
  const [spf, dkim, dmarc] = await Promise.all([txt(name), txt(`${DKIM_SELECTOR}.${name}`), txt(`_dmarc.${name}`)]);
  const record = (
    kind: DnsRecordCheck["record"], at: string, expected: string, answers: string[] | null, pick: (a: string) => boolean, right: (a: string) => boolean, required: boolean,
  ): DnsRecordCheck => {
    const found = answers?.find(pick) ?? null;
    const status = answers === null ? "unknown" : !found ? "missing" : right(found) ? "ok" : "wrong";
    return { record: kind, type: "TXT", name: at, expected, found, status, required };
  };
  const records = [
    record("SPF", name, `v=spf1 ${SPF_INCLUDE} ~all`, spf, (a) => /^v=spf1/i.test(a), (a) => a.includes(SPF_INCLUDE), true),
    record("DKIM", `${DKIM_SELECTOR}.${name}`, "v=DKIM1; h=sha256; k=rsa; p=… (Cloudflare adds this when the domain is onboarded)", dkim, (a) => /p=/i.test(a), () => true, true),
    record("DMARC", `_dmarc.${name}`, `v=DMARC1; p=none; rua=mailto:dmarc@${name}`, dmarc, (a) => /^v=DMARC1/i.test(a), () => true, false),
  ];
  const needed = records.filter((r) => r.required);
  const state = needed.every((r) => r.status === "unknown") ? "unknown" : needed.every((r) => r.status === "ok") ? "ready" : "pending";
  return { checked_at: Date.now(), state, records };
}

// ---- domains -----------------------------------------------------------------------------------------

const asDomain = (s: StoredDomain): SendingDomain => ({ name: s.name, zone: null, source: "added", enabled: s.dns?.state === "ready", ...(s.dns ? { dns: s.dns } : {}) });

/** Every domain mail may be sent from: the linked account's (read only), or the ones written down. */
export async function listDomains(env: Env): Promise<{ domains: SendingDomain[]; zones: string[] }> {
  if (!workerMode(env)) {
    if (!(await cfApi.tokenConfigured(env))) return { domains: [], zones: [] };
    const [domains, zones] = await Promise.all([cfApi.listSendingDomains(env), cfApi.listZoneNames(env)]);
    return { domains, zones };
  }
  return { domains: (await read<StoredDomain>(env, DOMAINS_KEY)).map(asDomain), zones: [] };
}

export class SetupError extends Error {
  constructor(public code: string, message: string, public status = 400, public field?: string) {
    super(message);
  }
}

export async function addDomain(env: Env, input: string): Promise<SendingDomain> {
  if (!workerMode(env)) throw new SetupError("managed_in_cloudflare", "Your domains come from your Cloudflare account. Add the domain there and it will show up here.", 409);
  const name = input.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  if (!DOMAIN_RE.test(name)) throw new SetupError("invalid_domain", "Enter a domain like example.com.", 400, "domain");
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  if (list.some((d) => d.name === name)) throw new SetupError("domain_exists", `${name} is already in the list.`, 409, "domain");
  if (list.length >= MAX_DOMAINS) throw new SetupError("too_many_domains", `${MAX_DOMAINS} domains is the most. Remove one first.`, 400, "domain");
  const added: StoredDomain = { name, added_at: Date.now(), dns: await checkDns(name) };
  await write(env, DOMAINS_KEY, [...list, added]);
  return asDomain(added);
}

export async function recheckDomain(env: Env, name: string): Promise<SendingDomain> {
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  const found = list.find((d) => d.name === name.toLowerCase());
  if (!found) throw new SetupError("not_found", "That domain isn't in the list.", 404);
  found.dns = await checkDns(found.name);
  await write(env, DOMAINS_KEY, list);
  return asDomain(found);
}

export async function removeDomain(env: Env, name: string): Promise<void> {
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  await write(env, DOMAINS_KEY, list.filter((d) => d.name !== name.toLowerCase()));
}

// ---- addresses ---------------------------------------------------------------------------------------

export async function listAddresses(env: Env): Promise<Pick<DestinationAddress, "id" | "email" | "verified" | "source" | "created" | "verified_at">[]> {
  const mine = (await read<StoredEmail>(env, EMAILS_KEY)).map((e): Pick<DestinationAddress, "id" | "email" | "verified" | "source" | "created" | "verified_at"> => ({
    id: e.email, email: e.email, verified: null, source: "added", created: new Date(e.added_at).toISOString(), verified_at: null,
  }));
  if (workerMode(env) || !(await cfApi.tokenConfigured(env))) return mine;
  const theirs = (await cfApi.listDestinations(env)).map((a): Pick<DestinationAddress, "id" | "email" | "verified" | "source" | "created" | "verified_at"> => ({ ...a, source: "cloudflare" }));
  return [...theirs, ...mine.filter((m) => !theirs.some((t) => t.email === m.email))];
}

export async function addAddress(env: Env, email: string): Promise<Pick<DestinationAddress, "id" | "email" | "verified" | "source" | "created" | "verified_at">> {
  const list = await read<StoredEmail>(env, EMAILS_KEY);
  const existing = list.find((e) => e.email === email);
  const entry = existing ?? { email, added_at: Date.now() };
  if (!existing) {
    if (list.length >= MAX_EMAILS) throw new SetupError("too_many_addresses", `${MAX_EMAILS} addresses is the most. Remove one first.`, 400, "email");
    await write(env, EMAILS_KEY, [...list, entry]);
  }
  return { id: entry.email, email: entry.email, verified: null, source: "added", created: new Date(entry.added_at).toISOString(), verified_at: null };
}

export async function removeAddress(env: Env, email: string): Promise<void> {
  const list = await read<StoredEmail>(env, EMAILS_KEY);
  await write(env, EMAILS_KEY, list.filter((e) => e.email !== email.toLowerCase()));
}

/** Is there anything to send from yet? On its own, a domain written down; with a linked account, the link. */
export async function cloudflareConfigured(env: Env): Promise<boolean> {
  if (!workerMode(env)) return cfApi.tokenConfigured(env);
  return (await read<StoredDomain>(env, DOMAINS_KEY)).length > 0;
}
