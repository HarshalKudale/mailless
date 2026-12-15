// The domains email is sent from, and the addresses it is sent to, written down under Account settings (Email providers and
// Email destinations).
//
// On its own, PostSink has two ways to send, and each is the owner's own:
// - Cloudflare, through the Worker's `send_email` binding. No token is involved, so nothing can be read from Cloudflare: you
//   write down your domains, we look at a domain's DNS (the same check OrangePost makes), and Cloudflare itself refuses a send
//   that isn't allowed, whether the domain isn't yours or an address isn't approved on the Free plan.
// - Resend, with an API key. Its domains are listed when the key may list them, and written down when it may not.
// Addresses are one list for both.
//
// What makes a domain or an address usable is a test: a real email, sent from a domain to an address, that the provider
// accepted. A domain's test is with its own provider, and an address is tested per provider (it may work with Resend and not
// with Cloudflare on Workers Free). Until then it is pending and an inbox can't pick it. A failed test says what to do.
//
// With accounts none of this applies: email goes out through the extension's own relay (extension.ts).

import type { Env } from "./env";
import type { DestinationAddress, DnsCheck, DnsRecordCheck, ForwardProvider, SendingDomain, TestFailure, TestState } from "../shared/types";
import { describeError, sendMail } from "./mail";
import { isEmail } from "./filters";
import { settingKey, getSetting, setSetting } from "./settings";
import { listResendDomains, resendConfigured } from "./resend-api";

const DOMAINS_KEY = "sender_domains";
const EMAILS_KEY = "sender_emails";
export const MAX_DOMAINS = 25;
export const MAX_EMAILS = 200;

export const PROVIDERS: ForwardProvider[] = ["cloudflare", "resend"];
export const PROVIDER_NAME: Record<ForwardProvider, string> = { cloudflare: "Cloudflare", resend: "Resend" };

export const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Cloudflare Email Sending asks for these on a sending domain. */
const SPF_INCLUDE = "include:_spf.mx.cloudflare.net";
const DKIM_SELECTOR = "cf2024-1._domainkey";

interface StoredDomain { name: string; provider?: ForwardProvider; added_at: number; dns?: DnsCheck }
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
const providerOf = (d: StoredDomain): ForwardProvider => (d.provider === "resend" ? "resend" : "cloudflare");
/** How a domain or an address is told apart per provider, in the test results. */
const at = (provider: ForwardProvider, name: string) => `${provider}/${name}`;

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

// ---- tests ---------------------------------------------------------------------------------------------

type Outcome = { ok: true; at: number } | { ok: false; at: number; failure: TestFailure };
interface Tests { d: Record<string, Outcome>; e: Record<string, Outcome> }
const TESTS_KEY = "sender_tests";

/** Results are kept per provider ("cloudflare/example.com"). A result written before that belongs to Cloudflare. */
const prefixed = (m: Record<string, Outcome> | undefined) => Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k.includes("/") ? k : at("cloudflare", k), v]));

async function readTests(env: Env): Promise<Tests> {
  try {
    const t = JSON.parse((await getSetting(env, settingKey(env, TESTS_KEY))) ?? "{}") as Partial<Tests>;
    return { d: prefixed(t.d), e: prefixed(t.e) };
  } catch {
    return { d: {}, e: {} };
  }
}
const writeTests = (env: Env, t: Tests) => setSetting(env, settingKey(env, TESTS_KEY), JSON.stringify(t));

const stateOf = (o: Outcome | undefined): TestState =>
  !o ? { status: "pending", at: null } : o.ok ? { status: "tested", at: o.at } : { status: "pending", at: null, failure: o.failure };

// ---- domains -----------------------------------------------------------------------------------------

const asDomain = (s: StoredDomain, tests: Tests): SendingDomain => ({
  name: s.name, provider: providerOf(s), source: "added", enabled: providerOf(s) === "cloudflare" ? s.dns?.state === "ready" : true, ...(s.dns ? { dns: s.dns } : {}), test: stateOf(tests.d[at(providerOf(s), s.name)]),
});

export interface DomainList {
  domains: SendingDomain[];
  /** Resend: whether a key is saved, and whether it may list domains (a sending-only key may not, so they are typed in). */
  resend: { configured: boolean; domains_readable: boolean };
}

/** Every domain mail may be sent from: the ones written down, and Resend's own when its key can list them. */
export async function listDomains(env: Env): Promise<DomainList> {
  const tests = await readTests(env);
  const mine = (await read<StoredDomain>(env, DOMAINS_KEY)).map((d) => asDomain(d, tests));
  const resend = { configured: await resendConfigured(env), domains_readable: false };
  if (resend.configured) {
    try {
      const found = await listResendDomains(env);
      resend.domains_readable = found.domains_readable;
      const listed = found.domains.filter((d) => !mine.some((m) => m.provider === "resend" && m.name === d.name))
        .map((d): SendingDomain => ({ name: d.name, provider: "resend", source: "listed", enabled: d.verified, test: stateOf(tests.d[at("resend", d.name)]) }));
      mine.push(...listed);
    } catch {
      /* the key is saved, but Resend can't be asked now; the typed domains still show */
    }
  }
  return { domains: mine.sort((a, b) => a.name.localeCompare(b.name)), resend };
}

export class SetupError extends Error {
  constructor(public code: string, message: string, public status = 400, public field?: string) {
    super(message);
  }
}

export async function addDomain(env: Env, input: string, provider: ForwardProvider = "cloudflare"): Promise<SendingDomain> {
  const name = input.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  if (!DOMAIN_RE.test(name)) throw new SetupError("invalid_domain", "Enter a domain like example.com.", 400, "domain");
  if (provider === "resend" && !(await resendConfigured(env))) throw new SetupError("resend_not_connected", "Connect Resend first.", 409, "domain");
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  if (list.some((d) => d.name === name && providerOf(d) === provider)) throw new SetupError("domain_exists", `${name} is already in the list.`, 409, "domain");
  if (list.length >= MAX_DOMAINS) throw new SetupError("too_many_domains", `${MAX_DOMAINS} domains is the most. Remove one first.`, 400, "domain");
  const added: StoredDomain = { name, provider, added_at: Date.now(), ...(provider === "cloudflare" ? { dns: await checkDns(name) } : {}) };
  await write(env, DOMAINS_KEY, [...list, added]);
  return asDomain(added, await readTests(env));
}

export async function recheckDomain(env: Env, name: string): Promise<SendingDomain> {
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  const found = list.find((d) => d.name === name.toLowerCase() && providerOf(d) === "cloudflare");
  if (!found) throw new SetupError("not_found", "That domain isn't in the list.", 404);
  found.dns = await checkDns(found.name);
  await write(env, DOMAINS_KEY, list);
  return asDomain(found, await readTests(env));
}

export async function removeDomain(env: Env, provider: ForwardProvider, name: string): Promise<void> {
  const list = await read<StoredDomain>(env, DOMAINS_KEY);
  await write(env, DOMAINS_KEY, list.filter((d) => !(d.name === name.toLowerCase() && providerOf(d) === provider)));
  await forgetTest(env, "d", at(provider, name.toLowerCase()));
}

async function forgetTest(env: Env, kind: "d" | "e", key: string): Promise<void> {
  const tests = await readTests(env);
  if (!(key in tests[kind])) return;
  delete tests[kind][key];
  await writeTests(env, tests);
}

// ---- addresses ---------------------------------------------------------------------------------------

type Address = DestinationAddress;

/** Tested if any provider has delivered to it, otherwise the first thing that went wrong, otherwise pending. */
const overall = (tests: Partial<Record<ForwardProvider, TestState>>): TestState => {
  const all = Object.values(tests);
  return all.find((s) => s.status === "tested") ?? all.find((s) => s.failure) ?? { status: "pending", at: null };
};

const asAddress = (e: StoredEmail, tests: Tests): Address => {
  const per: Address["tests"] = {};
  for (const p of PROVIDERS) if (tests.e[at(p, e.email)]) per[p] = stateOf(tests.e[at(p, e.email)]);
  return { id: e.email, email: e.email, created: new Date(e.added_at).toISOString(), test: overall(per), tests: per };
};

export async function listAddresses(env: Env): Promise<Address[]> {
  const tests = await readTests(env);
  return (await read<StoredEmail>(env, EMAILS_KEY)).map((e) => asAddress(e, tests));
}

export async function addAddress(env: Env, email: string): Promise<Address> {
  const list = await read<StoredEmail>(env, EMAILS_KEY);
  const existing = list.find((e) => e.email === email);
  const entry = existing ?? { email, added_at: Date.now() };
  if (!existing) {
    if (list.length >= MAX_EMAILS) throw new SetupError("too_many_addresses", `${MAX_EMAILS} addresses is the most. Remove one first.`, 400, "email");
    await write(env, EMAILS_KEY, [...list, entry]);
  }
  return asAddress(entry, await readTests(env));
}

export async function removeAddress(env: Env, email: string): Promise<void> {
  const list = await read<StoredEmail>(env, EMAILS_KEY);
  await write(env, EMAILS_KEY, list.filter((e) => e.email !== email.toLowerCase()));
  const tests = await readTests(env);
  for (const p of PROVIDERS) delete tests.e[at(p, email.toLowerCase())];
  await writeTests(env, tests);
}

/** Is there anything to send from yet? Cloudflare: a domain written down. Resend: a key. */
export async function providerConfigured(env: Env, provider: ForwardProvider): Promise<boolean> {
  if (provider === "resend") return resendConfigured(env);
  return (await read<StoredDomain>(env, DOMAINS_KEY)).some((d) => providerOf(d) === "cloudflare");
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
    const host = labels.slice(i).join(".");
    try {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=NS`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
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
 * Turns what the provider said into what to do. Cloudflare's Worker binding gives one code for "not onboarded" and "belongs to
 * another account", so the domain's name servers decide which of the two to tell: not Cloudflare's, and it isn't anyone's
 * Cloudflare domain.
 */
export async function classifyFailure(provider: ForwardProvider, code: string, message: string, domain: string, to: string): Promise<TestFailure> {
  const when = Date.now();
  const fail = (kind: TestFailure["kind"], text: string, link: TestFailure["link"] = null): TestFailure => ({ kind, message: text, link, at: when });
  if (provider === "resend") {
    if (code === "E_RESEND_DOMAIN_NOT_VERIFIED") return fail("domain_unverified", `${domain} isn't verified in Resend. Add the DNS records Resend shows for it, wait until it says verified, then test again.`, "resend_domains");
    if (code === "E_RESEND_TEST_DOMAIN") return fail("domain_unverified", `${domain} is Resend's test domain, which only sends to the address of your own Resend account. Use a domain you have verified in Resend.`, "resend_domains");
    if (code === "E_RESEND_BAD_KEY") return fail("refused", "Resend didn't accept the API key. Create a new one and connect it again under Email providers.");
    if (code === "E_RESEND_RATE_LIMIT" || code === "E_RESEND_QUOTA") return fail("limit", message || "Resend's sending limit was reached. Try again later.");
    return fail("other", message || "The test email couldn't be sent.");
  }
  if (code === "E_RECIPIENT_PLAN_RESTRICTED") {
    return fail("email_unverified", `${to} isn't an approved address in Cloudflare. On the Workers Free plan Cloudflare only sends to approved addresses. Approve it in Cloudflare, or test it from a Resend domain, then try again.`, "verify_email");
  }
  if (code === "E_EMAIL_SENDING_NOT_READY") return fail("not_ready", `Cloudflare is still setting up Email Sending for ${domain}. Wait a few minutes, then test again.`, "onboard");
  if (DOMAIN_CODES.has(code)) {
    if ((await usesCloudflareDns(domain)) === false) {
      return fail("not_owned", `${domain} isn't on Cloudflare: its name servers aren't Cloudflare's, so it can't be one of your domains here. Add the domain to your Cloudflare account first, or use one that already is.`);
    }
    return fail("not_onboarded", `${domain} isn't set up for Email Sending in the Cloudflare account this Worker runs in. Onboard it, then test again. If the domain is in a different Cloudflare account, it can't be used from this one.`, "onboard");
  }
  if (code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED") return fail("limit", "Cloudflare's sending limit was reached. Try again later.");
  return fail("other", message || "The test email couldn't be sent.");
}

const testMail = (provider: ForwardProvider, domain: string, to: string) => ({
  provider,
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

export interface TestResult { tested: boolean; failure?: TestFailure }

/**
 * Sends one test from a domain to an address, with the domain's provider, and records what happened. A failure marks whichever
 * it is about (the domain, or the address), so a test that fails for the address leaves the domain tested.
 */
export async function sendTest(env: Env, provider: ForwardProvider, domainName: string, to: string): Promise<TestResult> {
  const domain = domainName.toLowerCase();
  const address = to.trim().toLowerCase();
  if (!(await listDomains(env)).domains.some((d) => d.provider === provider && d.name === domain)) throw new SetupError("not_found", "That domain isn't in the list.", 404);
  if (!isEmail(address)) throw new SetupError("invalid_email", "Enter the address to send the test to.", 400, "email");
  if (!(await listAddresses(env)).some((a) => a.email === address)) await addAddress(env, address);
  let outcome: Outcome;
  try {
    await sendMail(env, testMail(provider, domain, address));
    outcome = { ok: true, at: Date.now() };
  } catch (e) {
    const { code, message } = describeError(e);
    outcome = { ok: false, at: Date.now(), failure: await classifyFailure(provider, code, message, domain, address) };
  }
  const tests = await readTests(env);
  if (outcome.ok) {
    tests.d[at(provider, domain)] = outcome;
    tests.e[at(provider, address)] = outcome;
  } else {
    const kind = outcome.failure.kind;
    const aboutAddress = kind === "email_unverified";
    const aboutDomain = kind === "not_owned" || kind === "not_onboarded" || kind === "not_ready" || kind === "domain_unverified";
    // A failure that isn't about either one is marked on both: it is something about the pair.
    if (aboutAddress || !aboutDomain) tests.e[at(provider, address)] = outcome;
    if (aboutDomain || !aboutAddress) tests.d[at(provider, domain)] = outcome;
    // The half that did arrive still counts: a domain whose send got as far as the address being refused works.
    if (aboutAddress) tests.d[at(provider, domain)] = { ok: true, at: outcome.at };
  }
  await writeTests(env, tests);
  return outcome.ok ? { tested: true } : { tested: false, failure: outcome.failure };
}

// ---- what an inbox may use -------------------------------------------------------------------------------

/** Domains that have had a test delivered, with this provider. */
export async function testedDomains(env: Env, provider: ForwardProvider): Promise<string[]> {
  return (await listDomains(env)).domains.filter((d) => d.provider === provider && d.test.status === "tested").map((d) => d.name);
}

/** The addresses among these that haven't had a test delivered with this provider. */
export async function untestedAddresses(env: Env, provider: ForwardProvider, wanted: string[]): Promise<string[]> {
  if (!wanted.length) return [];
  const tests = await readTests(env);
  return wanted.filter((a) => tests.e[at(provider, a.toLowerCase())]?.ok !== true);
}
