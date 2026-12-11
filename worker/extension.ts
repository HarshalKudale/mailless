// How another project builds on this one: many accounts instead of one owner. Nothing here is switched on by a setting.
// MailLess on its own has no extension, and is a dashboard for one person.
//
// An extension supplies who is signed in and what each account may do. Core keeps the isolation: inboxes carry their
// owner, and everything done for an account runs with `scopedEnv` (tenant.ts).

import type { Context, Hono } from "hono";
import type { Env } from "./env";
import type { DestinationType, PlanUsage } from "../shared/types";

export interface Account { id: string; email: string; name: string }

export interface AccountLimits {
  inboxes: number;
  /** Largest message. Above 64 KB needs the R2 bucket. */
  messageBytes: number;
  /** Shown on the account's settings page. `retention_limit_days` is also enforced on its retention setting. */
  usage: PlanUsage;
}

/** What a plan may leave out: setting up signature checks, exporting, replaying a webhook, adding a kind of relay. */
export type Feature = "signing" | "export" | "replay" | `relay:${DestinationType}`;

/** Where accounts' bodies go when there is a bucket, in place of the rule for one owner (bodies.ts). */
export interface BucketRule {
  /** A body of this many bytes or more, as it arrived, is kept in the bucket. Its row keeps a preview for lists. */
  from: number;
  key(accountId: string, inboxId: string, messageId: string): string;
}

/** A way of connecting an account's Cloudflare besides pasting an API token. */
export interface CloudflareLink {
  available(env: Env): boolean;
  /** `dead`: it was connected, and has to be connected again. */
  state(env: Env): Promise<"none" | "connected" | "dead">;
  /** A token that works now, or null. */
  token(env: Env): Promise<string | null>;
  disconnect(env: Env): Promise<void>;
}

/** Something an account's owner may want to hear about at once. Test messages are never one. */
export type Happened = { inbox: { id: string; name: string }; messageId: string; subject: string } & (
  | { kind: "message"; fields: [string, string][] }
  /** A relay has failed and nothing will try it again by itself. */
  | { kind: "relay_failed"; relay: string }
);

export interface Extension {
  /** Who this request is signed in as. Signing in is the extension's job, with its own routes. */
  account(c: Context<{ Bindings: Env }>): Promise<Account | null>;
  /** Removes whatever `account` reads. */
  signOut(c: Context<{ Bindings: Env }>): void;
  /** Ends every session of this account on every device, then signs this request in again. Without it, the dashboard doesn't offer it. */
  signOutEverywhere?(c: Context<{ Bindings: Env }>, accountId: string): Promise<void>;
  /** Extra facts for the signed-out pages, sent with `/api/admin/session`. */
  sessionInfo?(env: Env): Record<string, unknown>;

  limits(env: Env, accountId: string): Promise<AccountLimits>;
  /** Counts one message against the account's allowance; false once it is used up. */
  allowance(env: Env, accountId: string, kind: "message" | "spam"): Promise<boolean>;
  /** Deletes the messages each account's retention no longer covers. True if it stopped with more still to delete. */
  purge(env: Env): Promise<boolean | void>;
  /** Why the account's plan doesn't include a feature, or null if it does. Without this, every account has them all. */
  refusal?(env: Env, accountId: string, feature: Feature): Promise<string | null>;
  bucket?: BucketRule;

  cloudflare?: CloudflareLink;
  /** Routes of its own. Anything under `/api/admin/` is behind the same sign-in check as the dashboard's routes. */
  routes?(app: Hono<{ Bindings: Env }>): void;
  /** Tables of its own, versioned apart from core's. */
  migrations?: { version: number; run: (db: D1Database) => Promise<void> }[];
  /** Answers a request for a page or file instead of the built dashboard. */
  page?(request: Request, env: Env): Promise<Response>;
  /** How many due retries one cron run may take. */
  retriesPerRun?: number;
  /** Tells the account (`env.TENANT`) about something, for example on a phone. Runs after the sender is answered. */
  notify?(env: Env, happened: Happened): Promise<void>;
}
