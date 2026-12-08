// Several accounts on one deployment (only with an extension, see extension.ts), each with their own inboxes, relays and
// connections.
//
// Isolation rests on one thing: everything done for an account runs with `scopedEnv`. It carries the account's id
// (queries filter on it, settings are keyed by it) and none of the operator's own credentials, so an account's email
// can only ever go out through a connection that account made.

import type { Env, SendEmailBinding } from "./env";
import { sendViaCloudflare } from "./cf-api";

export function scopedEnv(env: Env, accountId: string): Env {
  const scoped: Env = {
    ...env,
    TENANT: accountId,
    CF_API_TOKEN: undefined,
    CF_ACCOUNT_ID: undefined,
    RESEND_API_KEY: undefined,
    DEFAULT_RETENTION_DAYS: undefined,
  };
  const email: SendEmailBinding = { send: (message) => sendViaCloudflare(scoped, message) };
  scoped.EMAIL = email;
  return scoped;
}

/** The env to work with on behalf of whoever owns an inbox. */
export const envFor = (env: Env, ownerId: string): Env => (env.EXTENSION ? scopedEnv(env, ownerId) : env);
