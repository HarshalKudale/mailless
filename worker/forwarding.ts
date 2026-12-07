import type { Env } from "./env";
import type { InboxInput, InternalInbox } from "./inboxes";
import * as cfApi from "./cf-api";
import { forwardingPlan } from "./plan";
import { resendConfigured } from "./resend-api";

export interface ForwardingProblem {
  code: "forwarding_needs_cloudflare" | "forwarding_needs_resend" | "unverified_recipient";
  field: "forward_to";
  message: string;
  /** The addresses that still need verifying, so the dashboard can offer to send them the link. */
  missing?: string[];
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * The rule behind "email copies are optional, and what they need depends on who sends them".
 *
 * - Forwarding off: nothing to check.
 * - Nothing about forwarding changed (same service, addresses and sender): nothing to check, so an unrelated edit to an
 *   inbox that already forwards is never blocked. Switching service re-checks everything.
 * - Resend: needs its API key. It sends to any address from a domain verified in Resend, so nothing is verified per address.
 * - Cloudflare must be connected: the sender domain comes from the account, and Email Service sends through it.
 *   - Workers Paid: Cloudflare sends to any address, so there's nothing to verify.
 *   - Workers Free: Cloudflare only sends to verified destination addresses. Each *new* address must already be one.
 *
 * Throws what `cf-api` throws when Cloudflare can't be reached.
 */
export async function forwardingProblem(env: Env, input: InboxInput, existing?: InternalInbox): Promise<ForwardingProblem | null> {
  if (!input.forward_enabled) return null;
  const sameProvider = existing?.forward_provider === input.forward_provider;
  if (existing?.forward_enabled && sameProvider && sameSet(existing.forward_to, input.forward_to) && existing.sender_email === input.sender_email) return null;

  if (input.forward_provider === "resend") {
    if (await resendConfigured(env)) return null;
    return {
      code: "forwarding_needs_resend",
      field: "forward_to",
      message: "Email copies through Resend need your Resend API key. Connect it in Account settings first.",
    };
  }

  if (!(await cfApi.tokenConfigured(env))) {
    return {
      code: "forwarding_needs_cloudflare",
      field: "forward_to",
      message: "Email copies need Cloudflare. Connect your account in Account settings first: it provides the domain the copies are sent from.",
    };
  }
  const { plan } = await forwardingPlan(env);
  if (plan === "paid") return null;
  const alreadyChecked = existing?.forward_enabled && sameProvider ? existing.forward_to : [];
  const toCheck = input.forward_to.filter((e) => !alreadyChecked.includes(e));
  if (toCheck.length === 0) return null;
  const verified = new Set((await cfApi.listDestinations(env)).filter((a) => a.verified).map((a) => a.email));
  const missing = toCheck.filter((e) => !verified.has(e));
  if (missing.length === 0) return null;
  return {
    code: "unverified_recipient",
    field: "forward_to",
    missing,
    message: `${missing.join(", ")} ${missing.length === 1 ? "isn't a verified address" : "aren't verified addresses"} yet. Cloudflare only sends to verified addresses on the Free plan. Add ${missing.length === 1 ? "it" : "them"} to be sent a verification link.`,
  };
}
