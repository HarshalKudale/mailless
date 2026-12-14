// Where a message's one stored copy lives: in its row or, when it is large and R2 is in use, in the bucket. Never both.
// With accounts, the extension may say what counts as large (`BucketRule`).
//
// R2 is in use when a bucket is bound and it is switched on in Account settings or, with accounts (extension.ts), the
// owner's limits include large messages. A database trigger lists the object of every deleted message in `r2_trash`
// (cascades and clean-ups included), and `emptyTrash` removes them.

import type { Env } from "./env";
import { MAX_BODY_BYTES } from "./payload";
import { SIGNED_MAX_BODY_BYTES } from "./signing";
import { getUseR2 } from "./settings";
import type { PackedBody } from "./stored";
import type { AccountLimits } from "./extension";

export interface SizeLimits {
  /** Largest request accepted with a key, and signed. */
  maxBytes: number;
  signedBytes: number;
  /** Whether large bodies go to the bucket. */
  r2: boolean;
}

/** What R2 allows when the switch is on. (With accounts, each one's limits carry their own figure.) */
export const LARGE_BYTES = 1024 * 1024;
/** A body that is still bigger than this once compressed goes to the bucket. */
export const R2_OVER = 16 * 1024;

/** `account` is the account's limits when the caller already has them (with accounts), so they're read once a request. */
export async function limitsFor(env: Env, account?: AccountLimits | null): Promise<SizeLimits> {
  const shared = env.TENANT !== undefined;
  // What fits comfortably in a database row. Accounts share one database, so signed requests get half.
  const inRow: SizeLimits = { maxBytes: MAX_BODY_BYTES, signedBytes: shared ? SIGNED_MAX_BODY_BYTES / 2 : SIGNED_MAX_BODY_BYTES, r2: false };
  if (!env.BUCKET) return inRow;
  const large = shared ? (env.TENANT && env.EXTENSION ? (account ?? (await env.EXTENSION.limits(env, env.TENANT))).messageBytes : 0) : (await getUseR2(env)) ? LARGE_BYTES : 0;
  return large > MAX_BODY_BYTES ? { maxBytes: large, signedBytes: large, r2: true } : inRow;
}

export interface PlacedBody { body: string | Uint8Array | null; body_gz: 0 | 1; body_key: string | null }

/** `size` is the body as it arrived, before any compression. */
export async function placeBody(env: Env, toR2: boolean, inboxId: string, messageId: string, packed: PackedBody, size: number): Promise<PlacedBody> {
  if (toR2 && env.BUCKET) {
    const rule = env.TENANT === undefined ? undefined : env.EXTENSION?.bucket;
    const bytes = typeof packed.body === "string" ? new TextEncoder().encode(packed.body) : packed.body;
    if (rule ? size >= rule.from : bytes.length > R2_OVER) {
      const key = rule ? rule.key(env.TENANT!, inboxId, messageId) : `messages/${inboxId}/${messageId}`;
      await env.BUCKET.put(key, bytes);
      return { body: null, body_gz: packed.body_gz, body_key: key };
    }
  }
  return { ...packed, body_key: null };
}

/** The body can't be had, and trying again won't change that. */
export class MissingBodyError extends Error {}

export async function bodyFromBucket(env: Env, key: string): Promise<Uint8Array> {
  if (!env.BUCKET) throw new MissingBodyError("This message is stored in R2, and no R2 bucket is connected to this Worker.");
  const object = await env.BUCKET.get(key);
  if (!object) throw new MissingBodyError("This message's stored body is missing from R2.");
  return new Uint8Array(await object.arrayBuffer());
}

/** Deletes the objects of deleted messages, up to R2's 1,000 per call. */
export async function emptyTrash(env: Env): Promise<number> {
  if (!env.BUCKET) return 0;
  const keys = (await env.DB.prepare("SELECT key FROM r2_trash LIMIT 1000").all<{ key: string }>()).results.map((r) => r.key);
  if (!keys.length) return 0;
  await env.BUCKET.delete(keys);
  await env.DB.prepare("DELETE FROM r2_trash WHERE key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(keys)).run();
  return keys.length;
}
