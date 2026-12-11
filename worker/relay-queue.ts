// Relay retries on a Cloudflare queue (optional). Without one, the every-minute cron (sweep.ts) makes every retry, a
// handful a run, so one busy outage can hold up everyone's retries. With one, each retry is sent to the queue with a delay
// and comes back when it is due, as many at once as Cloudflare runs consumers.
//
// `relay_jobs` stays the record of what is due. The queue only says when to look: a note that arrives for a job that is no
// longer due (sent, retried by hand, moved to Spam, already taken by the cron) is dropped, and the cron still picks up any
// job whose note never came.

import type { Env } from "./env";
import { claimOne } from "./relays";
import { retryJob } from "./sweep";

export interface RetryNote {
  message_id: string;
  relay_id: string;
}

/** The longest delay a queue takes. */
const MAX_DELAY_S = 24 * 3600;
/** A note that comes back this much early still counts: delays are rounded to whole seconds. */
const EARLY_MS = 5_000;
/** After a consumer error, look again once the job's lease (relays.ts) has run out. */
const AGAIN_S = 150;

/** Puts the next try of one job on the queue, `inMs` from now. Does nothing without a queue; never throws. */
export async function queueRetry(env: Env, messageId: string, relayId: string, inMs: number): Promise<void> {
  if (!env.RELAY_QUEUE) return;
  try {
    const note: RetryNote = { message_id: messageId, relay_id: relayId };
    await env.RELAY_QUEUE.send(note, { delaySeconds: Math.min(MAX_DELAY_S, Math.max(0, Math.ceil(inMs / 1000))) });
  } catch (e) {
    console.error("couldn't queue a retry; the cron will make it", messageId, relayId, e);
  }
}

const isNote = (v: unknown): v is RetryNote =>
  !!v && typeof v === "object" && typeof (v as RetryNote).message_id === "string" && typeof (v as RetryNote).relay_id === "string";

export interface QueuedMessage {
  readonly body: unknown;
  ack(): void;
  retry(opts?: { delaySeconds?: number }): void;
}

/** The queue's consumer: makes the tries that the notes in this batch are for. */
export async function takeRetries(batch: { readonly messages: readonly QueuedMessage[] }, env: Env, now = Date.now()): Promise<void> {
  await Promise.all(batch.messages.map(async (msg) => {
    if (!isNote(msg.body)) return msg.ack();
    try {
      const job = await claimOne(env, msg.body.message_id, msg.body.relay_id, now, EARLY_MS);
      if (job) await retryJob(env, job);
      msg.ack();
    } catch (e) {
      console.error("queued retry failed", e);
      msg.retry({ delaySeconds: AGAIN_S });
    }
  }));
}
