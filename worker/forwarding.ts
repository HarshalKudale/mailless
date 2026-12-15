import type { Env } from "./env";
import type { InboxInput, InternalInbox } from "./inboxes";
import { cloudflareConfigured, workerMode } from "./sender-setup";
import { resendConfigured } from "./resend-api";

export interface ForwardingProblem {
  code: "forwarding_needs_cloudflare" | "forwarding_needs_resend";
  field: "forward_to";
  message: string;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * The rule behind "email copies are optional, and what they need depends on who sends them".
 *
 * - Forwarding off: nothing to check.
 * - Nothing about forwarding changed (same service, addresses and sender): nothing to check, so an unrelated edit to an
 *   inbox that already forwards is never blocked. Switching service re-checks everything.
 * - Resend: needs its API key. It sends to any address from a domain verified in Resend.
 * - Cloudflare: needs a sender domain to send from (one written down in settings, or the linked account's). Addresses are
 *   not checked here: on Workers Free, Cloudflare only sends to verified ones and says so when a send is refused.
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

  if (await cloudflareConfigured(env)) return null;
  return {
    code: "forwarding_needs_cloudflare",
    field: "forward_to",
    message: workerMode(env)
      ? "Email copies need a domain to send from. Add one in Account settings → Cloudflare Worker first."
      : "Email copies need Cloudflare. Connect your account in Account settings first: it provides the domain the copies are sent from.",
  };
}
