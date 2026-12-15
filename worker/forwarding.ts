import type { Env } from "./env";
import type { InboxInput, InternalInbox } from "./inboxes";
import { PROVIDER_NAME, providerConfigured, testedDomains, untestedAddresses } from "./sender-setup";
import { managedEmail } from "./relays";

export interface ForwardingProblem {
  code: "email_not_included" | "recipient_unverified" | "forwarding_needs_cloudflare" | "forwarding_needs_resend" | "sender_untested" | "recipient_untested";
  field: "forward_to" | "sender_email";
  /** The addresses that have had no test delivered (or, with accounts, that aren't verified). */
  missing?: string[];
  message: string;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * The rule behind "email copies are optional, and what they need depends on who sends them".
 *
 * - Forwarding off: nothing to check.
 * - Nothing about forwarding changed (same service, addresses and sender): nothing to check, so an unrelated edit to an
 *   inbox that already forwards is never blocked. Switching service re-checks everything.
 * - With accounts: the plan has to include email, and every new address has to be one the extension's relay will send to
 *   (verified). That is checked again at every send; this is only so the dashboard can say so up front.
 * - On its own, with Cloudflare or Resend: the provider has to be set up (a domain written down, or an API key), the sender's
 *   domain has to have had a test email delivered with that provider, and so does every new address (sender-setup.ts). That is
 *   the only check: whether the domain is yours, or an address is approved on Workers Free, is what the test found out.
 */
export async function forwardingProblem(env: Env, input: InboxInput, existing?: InternalInbox): Promise<ForwardingProblem | null> {
  if (!input.forward_enabled) return null;
  const sameProvider = existing?.forward_provider === input.forward_provider;
  if (existing?.forward_enabled && (managedEmail(env) || sameProvider) && sameSet(existing.forward_to, input.forward_to) && (managedEmail(env) || existing.sender_email === input.sender_email)) return null;

  if (managedEmail(env)) {
    const why = env.TENANT === undefined ? "Email isn't available." : await env.EXTENSION?.refusal?.(env, env.TENANT, "email");
    if (why) return { code: "email_not_included", field: "forward_to", message: why };
    const already = existing?.forward_enabled ? existing.forward_to : [];
    const missing = await env.EXTENSION!.email!.refuse(env, input.forward_to.filter((a) => !already.includes(a)));
    if (!missing.length) return null;
    return {
      code: "recipient_unverified", field: "forward_to", missing,
      message: `${missing.join(", ")} ${missing.length === 1 ? "isn't" : "aren't"} verified. Verify ${missing.length === 1 ? "it" : "them"} under Account settings → Email destinations.`,
    };
  }

  const provider = input.forward_provider;
  const name = PROVIDER_NAME[provider];
  if (!(await providerConfigured(env, provider))) {
    return provider === "resend"
      ? { code: "forwarding_needs_resend", field: "forward_to", message: "Email copies through Resend need your Resend API key. Connect it in Account settings → Email providers first." }
      : { code: "forwarding_needs_cloudflare", field: "forward_to", message: "Email copies need a domain to send from. Add one in Account settings → Email providers first." };
  }
  const domain = input.sender_email.split("@")[1]?.toLowerCase() ?? "";
  if (!domain || !(await testedDomains(env, provider)).includes(domain)) {
    return {
      code: "sender_untested", field: "sender_email",
      message: `${domain || "The sender's domain"} hasn't had a test email delivered with ${name} yet. Send one under Account settings → Email providers, then choose it again.`,
    };
  }
  const already = existing?.forward_enabled && sameProvider ? existing.forward_to : [];
  const missing = await untestedAddresses(env, provider, input.forward_to.filter((a) => !already.includes(a)));
  if (!missing.length) return null;
  return {
    code: "recipient_untested", field: "forward_to", missing,
    message: `${missing.join(", ")} ${missing.length === 1 ? "hasn't" : "haven't"} had a test email delivered with ${name} yet. Send one under Account settings → Email destinations.`,
  };
}
