// Trash: a message the owner deleted from the dashboard waits here for 30 days, or until it is deleted for good. While
// it does it is in no folder, count, export or read-API result, and nothing is relayed. Restoring puts it back where it was.

import type { Env } from "./env";
import { ownedMessages } from "./inboxes";

export const TRASH_DAYS = 30;
const DAY = 86400_000;
const EMPTY_BATCH = 500;
/** D1 allows 100 bound values per query, so a selection is handled in slices. */
const slices = (ids: string[]) => Array.from({ length: Math.ceil(ids.length / 90) }, (_, i) => ids.slice(i * 90, (i + 1) * 90));

/** Moves messages into Trash (or, with `trashed` false, back out). `ids` must already be the caller's own. */
export async function setTrashed(env: Env, ids: string[], trashed: boolean, now = Date.now()): Promise<void> {
  const mine = ownedMessages(env);
  for (const part of slices(ids)) {
    const set = trashed ? "trashed_at = COALESCE(trashed_at, ?)" : "trashed_at = NULL";
    await env.DB.prepare(`UPDATE messages SET ${set} WHERE id IN (${part.map(() => "?").join(",")}) AND ${mine.sql}`)
      .bind(...(trashed ? [now] : []), ...part, ...mine.args).run();
  }
}

/** Deletes everything in the owner's Trash for good (one inbox's, if given). Returns how many. */
export async function emptyOwnTrash(env: Env, inbox?: string): Promise<number> {
  const mine = ownedMessages(env);
  // A batch at a time, so a big Trash isn't one long write that everything else waits behind.
  const sql = `DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE trashed_at IS NOT NULL AND ${mine.sql}${inbox ? " AND mapping_id = ?" : ""} LIMIT ${EMPTY_BATCH})`;
  let total = 0;
  for (;;) {
    const n = (await env.DB.prepare(sql).bind(...mine.args, ...(inbox ? [inbox] : [])).run()).meta.changes;
    total += n;
    if (n < EMPTY_BATCH) return total;
  }
}

/** Deletes what has been in Trash for 30 days, a batch at a time. True if there may be more. */
export async function purgeTrashed(env: Env, now = Date.now(), batch = 500): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE trashed_at IS NOT NULL AND trashed_at < ? LIMIT ?)")
    .bind(now - TRASH_DAYS * DAY, batch).run();
  return res.meta.changes >= batch;
}
