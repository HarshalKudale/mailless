import type { Env } from "./env";
import type { ForwardStatus, MessageStatus } from "../shared/types";
import type { InternalInbox } from "./inboxes";
import type { Fields } from "./payload";
import { composeSubmission, describeError, subjectFor, sendMail, ERROR_HINTS, type Composed, type DeliveryError } from "./mail";
import { uuid } from "./crypto";
import { packPayload } from "./storage";
import { packRaw } from "./capture";
import { logDelivery } from "./delivery-log";

export interface SubmissionMeta {
  visitorHash: string | null;
  country: string | null;
  origin: string | null;
  userAgent: string | null;
  authVia: "api_key" | "url_key" | "signature" | "origin" | "dashboard";
  contentType?: "json" | "form" | "text";
  /** The request headers worth keeping, and (server inboxes) the body as sent. See capture.ts. */
  headers?: Record<string, string>;
  raw?: string | null;
  /** The sender's event header, e.g. "github:issues". */
  event?: string | null;
  isTest?: boolean;
  startedAt: number;
}

export interface RecordInput {
  id?: string;
  inbox: InternalInbox;
  status: MessageStatus;
  fields: Fields;
  meta: SubmissionMeta;
  subject?: string;
  replyTo?: string | null;
  /** Why a message was rejected as spam. */
  error?: { code: string; message: string } | null;
  /** Email forwarding is on, but this message doesn't match the inbox's conditions. */
  forwardHeld?: boolean;
}

/** Stores one message. The Spam folder gets `filtered` / `honeypot`; everything accepted is `received` and starts unread. */
export async function recordMessage(env: Env, r: RecordInput): Promise<string> {
  const id = r.id ?? uuid();
  const stored = await packPayload(r.fields);
  await env.DB.prepare(
    `INSERT INTO messages (id, mapping_id, status, is_test, error_code, error_message, subject, reply_to, payload,
       visitor_hash, country, origin, user_agent, auth_via, duration_ms, created_at, forward_held, payload_gz, content_type, event, headers, raw_gz)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      r.inbox.id,
      r.status,
      r.meta.isTest ? 1 : 0,
      r.error?.code ?? null,
      r.error?.message ?? null,
      (r.subject ?? subjectFor(r.inbox, r.fields, r.meta.event)).slice(0, 300),
      r.replyTo ?? null,
      stored.payload,
      r.meta.visitorHash,
      r.meta.country,
      r.meta.origin?.slice(0, 200) ?? null,
      r.meta.userAgent?.slice(0, 300) ?? null,
      r.meta.authVia,
      Date.now() - r.meta.startedAt,
      Date.now(),
      r.forwardHeld ? 1 : 0,
      stored.payload_gz,
      r.meta.contentType ?? null,
      r.meta.event ?? null,
      r.meta.headers ? JSON.stringify(r.meta.headers) : null,
      await packRaw(r.meta.raw),
    )
    .run();
  return id;
}

export interface StoredSubmission {
  id: string;
  composed: Composed;
}

/** Compose the subject / reply-to and put the message in the inbox. This is the part that must not fail silently. */
export async function storeSubmission(env: Env, inbox: InternalInbox, fields: Fields, meta: SubmissionMeta, opts: { forwardHeld?: boolean } = {}): Promise<StoredSubmission> {
  const id = uuid();
  const composed = composeSubmission(inbox, fields, { recordId: id, origin: meta.origin, country: meta.country, at: Date.now(), isTest: meta.isTest, event: meta.event });
  await recordMessage(env, { id, inbox, status: "received", fields, meta, subject: composed.subject, replyTo: composed.replyTo, forwardHeld: opts.forwardHeld });
  return { id, composed };
}

/** Forwarding is on, there is somewhere to send to, and a sender to send from. */
export function canForward(inbox: InternalInbox): boolean {
  return inbox.forward_enabled && inbox.forward_to.length > 0 && !!inbox.sender_email;
}

export interface ForwardOutcome {
  status: ForwardStatus;
  to: string[];
  error?: DeliveryError;
}

/**
 * Emails a stored message to the inbox's forwarding addresses and records how that went on the message. Never throws.
 * `composed` comes from `storeSubmission`, or from `composeSubmission` when an older message is forwarded again.
 */
export async function forwardSubmission(env: Env, inbox: InternalInbox, messageId: string, composed: Composed, attempt: "auto" | "replay" = "auto"): Promise<ForwardOutcome> {
  const to = [...inbox.forward_to];
  const log = (success: boolean, detail: string | null) =>
    logDelivery(env, { message_id: messageId, target_id: null, type: "email", name: to.join(", "), status_code: null, success, response_snippet: detail, attempt_type: attempt });
  try {
    const res = await sendMail(env, { provider: inbox.forward_provider, from: inbox.sender_email, fromName: inbox.sender_name || inbox.name, to, composed });
    await env.DB.prepare(
      "UPDATE messages SET forward_status = 'sent', forward_from = ?, forward_to = ?, email_id = ?, forward_error_code = NULL, forward_error_message = NULL WHERE id = ?",
    )
      .bind(inbox.sender_email, JSON.stringify(to), res.messageId ?? null, messageId)
      .run();
    await log(true, null);
    return { status: "sent", to };
  } catch (e) {
    const error = describeError(e);
    console.error("forward failed", inbox.slug, error.code, error.message, ERROR_HINTS[error.code] ?? "");
    try {
      await env.DB.prepare(
        "UPDATE messages SET forward_status = 'failed', forward_from = ?, forward_to = ?, forward_error_code = ?, forward_error_message = ? WHERE id = ?",
      )
        .bind(inbox.sender_email, JSON.stringify(to), error.code, error.message, messageId)
        .run();
    } catch (dbErr) {
      console.error("couldn't record the forward failure", dbErr);
    }
    await log(false, error.message);
    return { status: "failed", to, error };
  }
}

export interface DeliveryOutcome {
  recordId: string;
  /** `null` when this inbox doesn't forward by email. */
  forward: ForwardOutcome | null;
}

/** Store, then forward and wait for the result. Used where the answer is shown straight away (test message, manual forward). */
export async function deliverSubmission(env: Env, inbox: InternalInbox, fields: Fields, meta: SubmissionMeta): Promise<DeliveryOutcome> {
  const stored = await storeSubmission(env, inbox, fields, meta);
  const forward = canForward(inbox) ? await forwardSubmission(env, inbox, stored.id, stored.composed) : null;
  return { recordId: stored.id, forward };
}
