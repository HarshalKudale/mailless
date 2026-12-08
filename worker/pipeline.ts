import type { Env } from "./env";
import type { MessageStatus } from "../shared/types";
import type { InternalInbox } from "./inboxes";
import { uuid } from "./crypto";
import { packBody, type Received } from "./stored";
import { placeBody } from "./bodies";
import { viewOf, type View } from "./view";
import { dispatch, planRelays, jobStatements, type RelayResult } from "./relays";

/** What is recorded about a receipt, beside the request itself. */
export interface SubmissionMeta {
  visitorHash: string | null;
  country: string | null;
  origin: string | null;
  userAgent: string | null;
  authVia: "api_key" | "url_key" | "signature" | "origin" | "dashboard";
  isTest?: boolean;
  /** Large bodies may go to the R2 bucket (see bodies.ts). */
  toR2?: boolean;
  startedAt: number;
}

export interface RecordInput {
  id?: string;
  inbox: InternalInbox;
  status: MessageStatus;
  received: Received;
  meta: SubmissionMeta;
  /** Why a message was rejected as spam. */
  error?: { code: string; message: string } | null;
}

/** The row for one message: the request as it arrived, and the facts of its receipt. Nothing derived from the body. */
async function insertMessage(env: Env, id: string, r: RecordInput, at: number): Promise<{ statement: D1PreparedStatement; key: string | null }> {
  const stored = await placeBody(env, !!r.meta.toR2, r.inbox.id, id, await packBody(r.received.bytes));
  const statement = env.DB.prepare(
    `INSERT INTO messages (id, mapping_id, status, is_test, error_code, error_message, subject, payload, headers, body, body_gz,
       body_key, body_size, visitor_hash, country, origin, user_agent, auth_via, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, '', '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    r.inbox.id,
    r.status,
    r.meta.isTest ? 1 : 0,
    r.error?.code ?? null,
    r.error?.message ?? null,
    JSON.stringify(r.received.headers),
    stored.body,
    stored.body_gz,
    stored.body_key,
    r.received.bytes.length,
    r.meta.visitorHash,
    r.meta.country,
    r.meta.origin?.slice(0, 200) ?? null,
    r.meta.userAgent?.slice(0, 300) ?? null,
    r.meta.authVia,
    at - r.meta.startedAt,
    at,
  );
  return { statement, key: stored.body_key };
}

/** Writes the row (and whatever goes with it). If that fails, the object just put in the bucket is taken out again. */
async function commit(env: Env, key: string | null, statements: D1PreparedStatement[]): Promise<void> {
  try {
    await env.DB.batch(statements);
  } catch (e) {
    if (key) await env.BUCKET?.delete(key).catch(() => {});
    throw e;
  }
}

/** Stores one message that goes nowhere else. The Spam folder gets `filtered` / `honeypot`. */
export async function recordMessage(env: Env, r: RecordInput): Promise<string> {
  const id = r.id ?? uuid();
  const { statement, key } = await insertMessage(env, id, r, Date.now());
  await commit(env, key, [statement]);
  return id;
}

export interface Accepted {
  id: string;
  view: View;
  /** Makes the first attempts. Run it after answering the sender; `once` (tests) schedules no retries. */
  relay(): Promise<RelayResult[]>;
}

/**
 * Puts an accepted message in the inbox together with a job for every relay it has to go to, in one write, so a message
 * is never stored without its relays being on the list. `baseUrl` is where the dashboard is, for links in notifications.
 */
export async function acceptMessage(env: Env, inbox: InternalInbox, received: Received, meta: SubmissionMeta, baseUrl: string, opts: { once?: boolean; ignoreRules?: boolean } = {}): Promise<Accepted> {
  const id = uuid();
  const at = Date.now();
  const view = await viewOf(received, inbox, { status: "received", is_test: !!meta.isTest, error_code: null, auth_via: meta.authVia });
  const jobs = await planRelays(env, inbox, view.fields, opts);
  const insert = await insertMessage(env, id, { inbox, status: "received", received, meta }, at);
  await commit(env, insert.key, [insert.statement, ...jobStatements(env, id, jobs, baseUrl, opts.once)]);
  const message = { id, inbox, view, received, at, isTest: !!meta.isTest, origin: meta.origin, country: meta.country };
  return { id, view, relay: () => dispatch(env, message, jobs, baseUrl, opts.once) };
}
