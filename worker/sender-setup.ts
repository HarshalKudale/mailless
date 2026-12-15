// The domains and addresses email goes out from and to, written down under Account settings → Cloudflare.
//
// On its own, PostSink sends through the Worker's `send_email` binding, which belongs to whoever deployed it. No token is
// involved, so nothing can be read from Cloudflare: you tell us your domains and addresses, we look at a domain's DNS (the
// same check OrangePost makes), and Cloudflare itself refuses a send that isn't allowed, whether the domain isn't yours
// or an address isn't verified on the Free plan. That refusal is shown on the failed copy, with how to fix it.
//
// With accounts, an extension links the account's own Cloudflare (OAuth), and its domains and verified addresses are read
// from there. The addresses written down here are added to that list, and are never checked either.
//
// What makes one usable is a test: a real email, sent from a domain to an address, that Cloudflare accepted. Until a domain
// or an address has had one, it is pending and an inbox can't pick it. A failed test says what to do about it.

import type { Env } from "./env";
import type { DestinationAddress, DnsCheck, DnsRecordCheck, SendingDomain, TestFailure, TestState } from "../shared/types";
import { describeError, sendMail } from "./mail";
import { isEmail } from "./filters";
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

// ---- tests ---------------------------------------------------------------------------------------------

type Outcome = { ok: true; at: number } | { ok: false; at: number; failure: TestFailure };
interface Tests { d: Record<string, Outcome>; e: Record<string, Outcome> }
const TESTS_KEY = "sender_tests";

async function readTests(env: Env): Promise<Tests> {
  try {
    const t = JSON.parse((await getSetting(env, settingKey(env, TESTS_KEY))) ?? "{}") as Partial<Tests>;
    return { d: t.d ?? {}, e: t.e ?? {} };
  } catch {
    return { d: {}, e: {} };
  }
}
const writeTests = (env: Env, t: Tests) => setSetting(env, settingKey(env, TESTS_KEY), JSON.stringify(t));

const stateOf = (o: Outcome | undefined): TestState =>
  !o ? { status: "pending", at: null } : o.ok ? { status: "tested", at: o.at } : { status: "pending", at: null, failure: o.failure };

const asDomain = (s: StoredDomain, tests: Tests): SendingDomain => ({
  name: s.name, zone: null, source: "added", enabled: s.dns?.state === "ready", ...(s.dns ? { dns: s.dns } : {}), test: stateOf(tests.d[s.name]),
});

/** Every domain mail may be sent from: the linked account's (read only), or the ones written down. */
export async function listDomains(env: Env): Promise<{ domains: SendingDomain[]; zones: string[] }> {
  const tests = await readTests(env);
  if (!workerMode(env)) {
    if (!(await cfApi.tokenConfigured(env))) return { domains: [], zones: [] };
    const [onboarded, zones] = await Promise.all([cfApi.listSendingDomains(env), cfApi.listZoneNames(env)]);
    // Every domain in the account, set up for sending or not: one that isn't is listed so its test can say so, and where to fix it.
    const known = new Set(onboarded.map((d) => d.name));
    const rest = zones.filter((z) => !known.has(z)).map((z) => ({ name: z, zone: z, source: "cloudflare" as const, enabled: false }));
    const domains = [...onboarded, ...rest].sort((a, b) => a.name.localeCompare(b.name));
    return { domains: domains.map((d) => ({ ...d, test: stateOf(tests.d[d.name]) })), zones };
  }
  return { domains: (await read<StoredDomain>(env, DOMAINS_KEY)).map((d) => asDomain(d, tests)), zones: [] };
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
  return asDomain(added, await readTests(env));
}

export async function recheckDomain(env: Env, name: string): Promise<SendingDomain> {
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  const found = list.find((d) => d.name === name.toLowerCase());
  if (!found) throw new SetupError("not_found", "That domain isn't in the list.", 404);
  found.dns = await checkDns(found.name);
  await write(env, DOMAINS_KEY, list);
  return asDomain(found, await readTests(env));
}

export async function removeDomain(env: Env, name: string): Promise<void> {
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  await write(env, DOMAINS_KEY, list.filter((d) => d.name !== name.toLowerCase()));
  await forgetTest(env, "d", name.toLowerCase());
}

async function forgetTest(env: Env, kind: "d" | "e", key: string): Promise<void> {
  const tests = await readTests(env);
  if (!(key in tests[kind])) return;
  delete tests[kind][key];
  await writeTests(env, tests);
}

// ---- addresses ---------------------------------------------------------------------------------------

type Address = Omit<DestinationAddress, "used_by">;

export async function listAddresses(env: Env): Promise<Address[]> {
  const tests = await readTests(env);
  const mine = (await read<StoredEmail>(env, EMAILS_KEY)).map((e): Address => ({
    id: e.email, email: e.email, verified: null, source: "added", created: new Date(e.added_at).toISOString(), verified_at: null, test: stateOf(tests.e[e.email]),
  }));
  if (workerMode(env) || !(await cfApi.tokenConfigured(env))) return mine;
  const theirs = (await cfApi.listDestinations(env)).map((a): Address => ({ ...a, source: "cloudflare", test: stateOf(tests.e[a.email]) }));
  return [...theirs, ...mine.filter((m) => !theirs.some((t) => t.email === m.email))];
}

export async function addAddress(env: Env, email: string): Promise<Address> {
  const list = await read<StoredEmail>(env, EMAILS_KEY);
  const existing = list.find((e) => e.email === email);
  const entry = existing ?? { email, added_at: Date.now() };
  if (!existing) {
    if (list.length >= MAX_EMAILS) throw new SetupError("too_many_addresses", `${MAX_EMAILS} addresses is the most. Remove one first.`, 400, "email");
    await write(env, EMAILS_KEY, [...list, entry]);
  }
  return { id: entry.email, email: entry.email, verified: null, source: "added", created: new Date(entry.added_at).toISOString(), verified_at: null, test: stateOf((await readTests(env)).e[entry.email]) };
}

export async function removeAddress(env: Env, email: string): Promise<void> {
  const list = await read<StoredEmail>(env, EMAILS_KEY);
  await write(env, EMAILS_KEY, list.filter((e) => e.email !== email.toLowerCase()));
  await forgetTest(env, "e", email.toLowerCase());
}

/** Is there anything to send from yet? On its own, a domain written down; with a linked account, the link. */
export async function cloudflareConfigured(env: Env): Promise<boolean> {
  if (!workerMode(env)) return cfApi.tokenConfigured(env);
  return (await read<StoredDomain>(env, DOMAINS_KEY)).length > 0;
}

// ---- sending a test --------------------------------------------------------------------------------------

const CLOUDFLARE_NS = /\.ns\.cloudflare\.com\.?$/i;

/**
 * Whether the domain (or the domain it sits under) uses Cloudflare's name servers. A domain that doesn't can't be in any
 * Cloudflare account, so Email Sending can't have been set up for it. `null`: DNS couldn't be asked.
 */
export async function usesCloudflareDns(name: string): Promise<boolean | null> {
  const labels = name.split(".");
  let asked = false;
  for (let i = 0; i <= labels.length - 2; i++) {
    const at = labels.slice(i).join(".");
    try {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(at)}&type=NS`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      asked = true;
      const body = (await res.json()) as { Answer?: { type?: number; data?: string }[] };
      const servers = (body.Answer ?? []).filter((a) => a.type === 2).map((a) => String(a.data ?? ""));
      if (servers.length) return servers.some((n) => CLOUDFLARE_NS.test(n));
    } catch {
      /* try the parent */
    }
  }
  return asked ? false : null;
}

const DOMAIN_CODES = new Set(["E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED", "E_SENDER_NOT_VERIFIED", "E_RECIPIENT_NOT_ALLOWED"]);

/**
 * Turns what Cloudflare said into what to do. The Worker binding gives one code for "not onboarded" and "belongs to another
 * account", so the domain's name servers decide which of the two to tell: not Cloudflare's, and it isn't anyone's Cloudflare
 * domain. With a linked account the domain is already one of the account's, so it can only be not set up.
 */
export async function classifyFailure(env: Env, code: string, message: string, domain: string, to: string): Promise<TestFailure> {
  const at = Date.now();
  const fail = (kind: TestFailure["kind"], text: string, link: TestFailure["link"] = null): TestFailure => ({ kind, message: text, link, at });
  if (code === "E_RECIPIENT_PLAN_RESTRICTED") {
    return fail("email_unverified", `${to} isn't a verified address in Cloudflare. On the Workers Free plan Cloudflare only sends to verified addresses. Verify it in Cloudflare, then test again.`, "verify_email");
  }
  if (code === "E_EMAIL_SENDING_NOT_READY") return fail("not_ready", `Cloudflare is still setting up Email Sending for ${domain}. Wait a few minutes, then test again.`, "onboard");
  if (DOMAIN_CODES.has(code)) {
    if (workerMode(env) && (await usesCloudflareDns(domain)) === false) {
      return fail("not_owned", `${domain} isn't on Cloudflare: its name servers aren't Cloudflare's, so it can't be one of your domains here. Add the domain to your Cloudflare account first, or use one that already is.`);
    }
    return fail("not_onboarded", workerMode(env)
      ? `${domain} isn't set up for Email Sending in the Cloudflare account this Worker runs in. Onboard it, then test again. If the domain is in a different Cloudflare account, it can't be used from this one.`
      : `${domain} isn't set up for Email Sending in your Cloudflare account. Onboard it, then test again.`, "onboard");
  }
  if (code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED") return fail("limit", "Cloudflare's sending limit was reached. Try again later.");
  if (code === "E_CF_REFUSED" || code === "E_CF_NOT_CONNECTED") return fail("refused", "Cloudflare refused the request. Connect Cloudflare again in Account settings.");
  return fail("other", message || "The test email couldn't be sent.");
}

const testMail = (domain: string, to: string) => ({
  provider: "cloudflare" as const,
  from: `postsink@${domain}`,
  fromName: "PostSink",
  to: [to],
  composed: {
    subject: "PostSink test email",
    text: `This is a test from PostSink.\n\nIt was sent from ${domain} to ${to}. If you can read it, both can be used to send email.`,
    html: `<p>This is a test from PostSink.</p><p>It was sent from <b>${domain}</b> to <b>${to}</b>. If you can read it, both can be used to send email.</p>`,
    replyTo: null,
  },
});

/** Sends one test, and records what happened to the domain and the address it went to. */
async function deliver(env: Env, domain: string, to: string, blame: "d" | "e"): Promise<Outcome> {
  let outcome: Outcome;
  try {
    await sendMail(env, testMail(domain, to));
    outcome = { ok: true, at: Date.now() };
  } catch (e) {
    const { code, message } = describeError(e);
    outcome = { ok: false, at: Date.now(), failure: await classifyFailure(env, code, message, domain, to) };
  }
  const tests = await readTests(env);
  if (outcome.ok) {
    tests.d[domain] = outcome;
    tests.e[to] = outcome;
  } else {
    const f = outcome.failure;
    // Whichever the failure is about is the one marked; a test that failed for the other leaves this one as it was.
    const aboutAddress = f.kind === "email_unverified";
    const aboutDomain = f.kind === "not_owned" || f.kind === "not_onboarded" || f.kind === "not_ready";
    if (aboutAddress || (!aboutDomain && blame === "e")) tests.e[to] = outcome;
    if (aboutDomain || (!aboutAddress && blame === "d")) tests.d[domain] = outcome;
  }
  await writeTests(env, tests);
  return outcome;
}

/** Everything the dashboard needs after a test: the item's own state, and the other's if the same send settled it. */
export interface TestResult { tested: boolean; failure?: TestFailure }

const result = (o: Outcome): TestResult => (o.ok ? { tested: true } : { tested: false, failure: o.failure });


/** Sends from this domain to an address. When it arrives, both are tested. */
export async function testDomain(env: Env, domain: string, to: string): Promise<TestResult> {
  const name = domain.toLowerCase();
  if (!(await listDomains(env)).domains.some((d) => d.name === name)) throw new SetupError("not_found", "That domain isn't in the list.", 404);
  const address = to.trim().toLowerCase();
  if (!isEmail(address)) throw new SetupError("invalid_email", "Enter the address to send the test to.", 400, "email");
  if (!(await listAddresses(env)).some((a) => a.email === address)) await addAddress(env, address);
  return result(await deliver(env, name, address, "d"));
}

/** Sends to this address from a domain that already works. */
export async function testAddressDelivery(env: Env, email: string): Promise<TestResult> {
  const address = email.toLowerCase();
  if (!(await listAddresses(env)).some((a) => a.email === address)) throw new SetupError("not_found", "That address isn't in the list.", 404);
  const from = (await listDomains(env)).domains.find((d) => d.test.status === "tested");
  if (!from) throw new SetupError("no_tested_domain", "Test a domain first: the test email is sent from one. Choose Send test on a domain and pick this address to send it to.", 409);
  return result(await deliver(env, from.name, address, "e"));
}

// ---- what an inbox may use -------------------------------------------------------------------------------

/** Domains that have had a test delivered. */
export async function testedDomains(env: Env): Promise<string[]> {
  return (await listDomains(env)).domains.filter((d) => d.test.status === "tested").map((d) => d.name);
}

/** The addresses among these that haven't had a test delivered. */
export async function untestedAddresses(env: Env, wanted: string[]): Promise<string[]> {
  if (!wanted.length) return [];
  const tested = new Set((await listAddresses(env)).filter((a) => a.test.status === "tested").map((a) => a.email));
  return wanted.filter((a) => !tested.has(a.toLowerCase()));
}
