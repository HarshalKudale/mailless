// Relaying a stored message on: by email, to a webhook, or to a chat / push service. Each message has one job per relay
// (`relay_jobs`) and every attempt is written to `delivery_logs`.
//
// A failed relay is tried again three times: at once, five minutes later, and thirty minutes after that. Then it waits for
// someone to retry it by hand, and retrying by hand at any point ends the automatic tries.

import type { Env } from "./env";
import type { DestinationType } from "../shared/types";
import type { InternalInbox } from "./inboxes";
import { deliverRow, noticeFrom, type DestinationRow, type Original } from "./destinations";
import { composeSubmission, describeError, sendMail, ERROR_HINTS } from "./mail";
import { matchesRules, storedRules } from "./match";
import { logDelivery } from "./delivery-log";
import { toData } from "../shared/message-view";
import type { Received } from "./stored";
import type { View } from "./view";

export const EMAIL_RELAY = "email";
/** The wait before the next automatic try, by how many have been made. Nothing after the fourth. */
export const RETRY_AFTER_MS: Record<number, number> = { 1: 0, 2: 5 * 60_000, 3: 30 * 60_000 };
/** A job being worked on is left alone this long; after that (the Worker died mid-send) it is picked up again. */
const LEASE_MS = 2 * 60_000;

export interface RelayMessage {
  id: string;
  inbox: InternalInbox;
  view: View;
  /** Null for an old message that kept only its fields. */
  received: Received | null;
  at: number;
  isTest: boolean;
  origin: string | null;
  country: string | null;
}

export interface Planned {
  relay_id: string;
  type: DestinationType | "email";
  name: string;
  held: boolean;
  /** The destination, for everything but email. */
  row?: DestinationRow;
}

export interface RelayResult {
  relay_id: string;
  type: DestinationType | "email";
  name: string;
  success: boolean;
  status_code: number | null;
  response_snippet: string | null;
  error?: string;
  error_code?: string;
  /** When the next automatic try is due, if there is one. */
  retry_at: number | null;
}

/** Forwarding is on, there is somewhere to send to, and a sender to send from. */
export function canForward(inbox: InternalInbox): boolean {
  return inbox.forward_enabled && inbox.forward_to.length > 0 && !!inbox.sender_email;
}

const emailPlan = (inbox: InternalInbox, held: boolean): Planned => ({ relay_id: EMAIL_RELAY, type: "email", name: inbox.forward_to.join(", "), held });

export const destinationRows = async (env: Env, inboxId: string): Promise<DestinationRow[]> =>
  (await env.DB.prepare("SELECT * FROM destinations WHERE mapping_id = ? ORDER BY created_at").bind(inboxId).all<DestinationRow>()).results;

/** Where a new message has to go. A relay whose conditions it doesn't match is listed as held back. */
export async function planRelays(env: Env, inbox: InternalInbox, fields: [string, string][], opts: { ignoreRules?: boolean } = {}): Promise<Planned[]> {
  const plan: Planned[] = [];
  if (canForward(inbox)) plan.push(emailPlan(inbox, !opts.ignoreRules && !matchesRules(inbox.forward_rules, fields, inbox.forward_match)));
  try {
    for (const row of await destinationRows(env, inbox.id)) {
      if (!row.enabled) continue;
      plan.push({ relay_id: row.id, type: row.type as DestinationType, name: row.name, held: !opts.ignoreRules && !matchesRules(storedRules(row.rules), fields), row });
    }
  } catch (e) {
    console.error("couldn't load an inbox's relays", e); // the message is still stored
  }
  return plan;
}

/** The jobs as one insert (D1 counts queries). `once` leaves nothing for the retry sweep to pick up. */
export function jobStatements(env: Env, messageId: string, plan: Planned[], baseUrl: string, once = false): D1PreparedStatement[] {
  if (!plan.length) return [];
  const now = Date.now();
  const values = plan.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
  const args = plan.flatMap((p) => [messageId, p.relay_id, p.type, p.name.slice(0, 2600), p.held ? "held" : "pending", p.held || once ? null : now + LEASE_MS, baseUrl, now]);
  return [env.DB.prepare(`INSERT INTO relay_jobs (message_id, relay_id, type, name, state, next_attempt_at, base_url, updated_at) VALUES ${values}`).bind(...args)];
}

/** The body and headers a webhook gets. An inbox that only lets some fields through must not send the others on. */
export function originalFor(m: RelayMessage): Original {
  const headers = m.received?.headers ?? {};
  if (m.received && m.inbox.filters.allowedFields.length === 0) return { messageId: m.id, body: m.received.bytes, headers, rebuilt: false };
  const { "content-encoding": _encoding, ...rest } = headers;
  void _encoding;
  return { messageId: m.id, body: JSON.stringify(Object.fromEntries(toData(m.view.fields, m.view.content_type))), headers: { ...rest, "content-type": "application/json" }, rebuilt: true };
}

type Send = Omit<RelayResult, "relay_id" | "type" | "name" | "retry_at"> & { retryable: boolean; emailId?: string | null };

async function sendEmail(env: Env, m: RelayMessage): Promise<Send> {
  const { inbox, view } = m;
  const composed = composeSubmission(inbox, view.fields, { recordId: m.id, origin: m.origin, country: m.country, at: m.at, isTest: m.isTest, event: view.event });
  try {
    const res = await sendMail(env, { provider: inbox.forward_provider, from: inbox.sender_email, fromName: inbox.sender_name || inbox.name, to: inbox.forward_to, composed: { ...composed, subject: view.subject || composed.subject, replyTo: view.reply_to } });
    return { success: true, status_code: null, response_snippet: null, retryable: true, emailId: res.messageId ?? null };
  } catch (e) {
    const error = describeError(e);
    console.error("email relay failed", inbox.slug, error.code, error.message, ERROR_HINTS[error.code] ?? "");
    return { success: false, status_code: null, response_snippet: error.message, error: error.message, error_code: error.code, retryable: true };
  }
}

async function sendDestination(env: Env, m: RelayMessage, row: DestinationRow, baseUrl: string): Promise<Send> {
  const notice = noticeFrom({ inboxName: m.inbox.name, kind: m.inbox.kind, subject: m.view.subject, fields: m.view.fields, url: `${baseUrl}/mail/inbox/${m.inbox.id}?m=${m.id}`, at: m.at });
  notice.original = originalFor(m);
  const a = await deliverRow(env, row, notice);
  const error = a.outcome.ok ? undefined : a.outcome.error;
  return { success: a.outcome.ok, status_code: a.status_code, response_snippet: a.snippet ?? error ?? null, error, retryable: a.retryable };
}

/**
 * Makes the tries a job is due for and records them. `auto` follows the retry schedule, `once` and `manual` try exactly
 * once. A result from an automatic try never overwrites what a manual retry has said since, unless it got through.
 */
async function runJob(env: Env, m: RelayMessage, p: Planned, mode: "auto" | "once" | "manual", baseUrl: string, made = 0): Promise<RelayResult> {
  let attempts = made;
  for (;;) {
    let sent: Send;
    try {
      sent = p.type === "email" ? await sendEmail(env, m) : await sendDestination(env, m, p.row!, baseUrl);
    } catch (e) {
      console.error("relay failed", p.relay_id, e);
      sent = { success: false, status_code: null, response_snippet: "Couldn't send it.", error: "Couldn't send it.", retryable: true };
    }
    attempts++;
    await logDelivery(env, {
      message_id: m.id, target_id: p.type === "email" ? null : p.relay_id, type: p.type, name: p.name, status_code: sent.status_code,
      success: sent.success, response_snippet: sent.response_snippet, attempt_type: mode === "manual" ? "replay" : "auto",
    });
    const wait = !sent.success && mode === "auto" && sent.retryable ? RETRY_AFTER_MS[attempts] : undefined;
    if (wait === 0) continue;
    const next = wait ? Date.now() + wait : null;
    const guard = mode === "manual" || sent.success ? "" : " AND manual = 0";
    try {
      const writes = [
        env.DB.prepare(`UPDATE relay_jobs SET state = ?, attempts = ?, next_attempt_at = ?, error_code = ?, error = ?, updated_at = ? WHERE message_id = ? AND relay_id = ?${guard}`)
          .bind(sent.success ? "sent" : "failed", attempts, next, sent.error_code ?? null, sent.error?.slice(0, 500) ?? null, Date.now(), m.id, p.relay_id),
      ];
      if (sent.emailId) writes.push(env.DB.prepare("UPDATE messages SET email_id = ? WHERE id = ?").bind(sent.emailId, m.id));
      await env.DB.batch(writes);
    } catch (e) {
      console.error("couldn't record how a relay went", e);
    }
    return { relay_id: p.relay_id, type: p.type, name: p.name, success: sent.success, status_code: sent.status_code, response_snippet: sent.response_snippet, error: sent.error, error_code: sent.error_code, retry_at: next };
  }
}

/** The first tries for a new message. Never throws. */
export function dispatch(env: Env, m: RelayMessage, plan: Planned[], baseUrl: string, once = false): Promise<RelayResult[]> {
  return Promise.all(plan.filter((p) => !p.held).map((p) => runJob(env, m, p, once ? "once" : "auto", baseUrl)));
}

/**
 * Retry (or send for the first time) by hand, whatever the relay's conditions say. Any automatic tries still scheduled
 * are dropped first.
 */
export async function retryByHand(env: Env, m: RelayMessage, plan: Planned[], baseUrl: string): Promise<RelayResult[]> {
  if (!plan.length) return [];
  const now = Date.now();
  await env.DB.batch(plan.map((p) =>
    env.DB.prepare(
      `INSERT INTO relay_jobs (message_id, relay_id, type, name, state, manual, base_url, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)
       ON CONFLICT(message_id, relay_id) DO UPDATE SET manual = 1, next_attempt_at = NULL, name = excluded.name, updated_at = excluded.updated_at`,
    ).bind(m.id, p.relay_id, p.type, p.name.slice(0, 2600), baseUrl, now),
  ));
  return Promise.all(plan.map((p) => runJob(env, m, p, "manual", baseUrl)));
}

/** The relays a message can be sent to by hand: the email one if it is set up, and the inbox's destinations. */
export async function availableRelays(env: Env, inbox: InternalInbox): Promise<Planned[]> {
  const rows = await destinationRows(env, inbox.id);
  return [
    ...(canForward(inbox) ? [emailPlan(inbox, false)] : []),
    ...rows.map((row): Planned => ({ relay_id: row.id, type: row.type as DestinationType, name: row.name, held: !row.enabled, row })),
  ];
}

export interface DueJob { message_id: string; relay_id: string; type: string; attempts: number; base_url: string }

/**
 * Takes up to `limit` jobs that are due, so that two runs can't both send one. Only messages still in the inbox.
 * It runs every minute: CROSS JOIN keeps SQLite starting from the due jobs, or it would walk every stored message.
 */
export async function claimDue(env: Env, limit: number, now = Date.now()): Promise<DueJob[]> {
  return (await env.DB.prepare(
    `UPDATE relay_jobs SET next_attempt_at = ? WHERE rowid IN (
       SELECT j.rowid FROM relay_jobs j CROSS JOIN messages m ON m.id = j.message_id
       WHERE j.next_attempt_at <= ? AND j.manual = 0 AND m.status = 'received' ORDER BY j.next_attempt_at LIMIT ?
     ) RETURNING message_id, relay_id, type, attempts, base_url`,
  ).bind(now + LEASE_MS, now, limit).all<DueJob>()).results;
}

/** Stops the automatic tries for one job, saying why. */
export async function giveUp(env: Env, job: DueJob, why: string): Promise<void> {
  await env.DB.prepare("UPDATE relay_jobs SET state = 'failed', next_attempt_at = NULL, error = ?, updated_at = ? WHERE message_id = ? AND relay_id = ?")
    .bind(why, Date.now(), job.message_id, job.relay_id).run();
}

/** The tries one claimed job is due for. */
export async function retryDue(env: Env, m: RelayMessage, job: DueJob): Promise<void> {
  const relay = (await availableRelays(env, m.inbox)).find((p) => p.relay_id === job.relay_id);
  if (!relay || relay.held) return giveUp(env, job, "This relay was switched off before it could be retried.");
  await runJob(env, m, { ...relay, held: false }, "auto", job.base_url, job.attempts);
}
