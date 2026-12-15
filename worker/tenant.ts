// Several accounts on one deployment (only with an extension, see extension.ts), each with their own inboxes, relays and
// connections.
//
// Isolation rests on one thing: everything done for an account runs with `scopedEnv`. It carries the account's id
// (queries filter on it, settings are keyed by it) and none of the operator's own credentials, so an account's email
// can only ever go out through the extension's relay (extension.ts), which sendMail (mail.ts) hands it to.

import type { Env, SendEmailBinding } from "./env";

export function scopedEnv(env: Env, accountId: string): Env {
  const scoped: Env = {
    ...env,
    TENANT: accountId,
    RESEND_API_KEY: undefined,
    RESEND_API_URL: undefined,
    DEFAULT_RETENTION_DAYS: undefined,
  };
  // The Worker's own binding is the operator's: an account never gets to send through it.
  const email: SendEmailBinding = { send: async () => { throw Object.assign(new Error("Email goes out through the relay, not the Worker."), { code: "E_EMAIL_UNAVAILABLE" }); } };
  scoped.EMAIL = email;
  return scoped;
}

/** The env to work with on behalf of whoever owns an inbox. */
export const envFor = (env: Env, ownerId: string): Env => (env.EXTENSION ? scopedEnv(env, ownerId) : env);
