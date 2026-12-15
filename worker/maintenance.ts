import type { Env } from "./env";
import { purgeCounters } from "./ratelimit";
import { getDefaultRetention } from "./settings";
import { emptyTrash } from "./bodies";
import { resealStored } from "./secret-box";
import { purgeTrashed } from "./trashed";

let lastCheck = 0;

/** Deletes records past their retention window. Safe to call often: it self-throttles to once per 12 h. */
export async function maybeRunMaintenance(env: Env): Promise<void> {
  const now = Date.now();
  if (now - lastCheck < 10 * 60_000) return;
  lastCheck = now;
  // Moves stored secrets over to MASTER_KEY, and seals Turnstile secrets from before they were encrypted (secret-box.ts).
  // Only rows that need it are read, so this costs a few empty queries once everything is done.
  await resealStored(env).catch((e) => console.error("resealing stored secrets failed", e));
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_maintenance'").first<{ value: string }>();
  if (row && now - Number(row.value) < 12 * 3600_000) return;
  // Claim the slot first so concurrent isolates don't all purge.
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('last_maintenance', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(String(now), now).run();
  // With more still to delete, give the slot back: the next check carries on rather than waiting half a day.
  if (await retentionPurge(env)) await env.DB.prepare("DELETE FROM settings WHERE key = 'last_maintenance'").run();
  await emptyTrash(env); // (the cron does this too; this covers a deployment without one)
}

/** True if there is more still to delete (only an extension's clean-up works in steps). */
export async function retentionPurge(env: Env): Promise<boolean> {
  // What has been in Trash for 30 days goes first, whatever retention says.
  const moreTrash = await purgeTrashed(env);
  if (env.EXTENSION) {
    const more = await env.EXTENSION.purge(env);
    await purgeCounters(env);
    return more === true || moreTrash;
  }
  const def = await getDefaultRetention(env);
  const now = Date.now();
  // Per-inbox overrides first, then the instance default for the rest (retention 0 = keep forever).
  await env.DB.prepare(
    "DELETE FROM messages WHERE mapping_id IN (SELECT id FROM mappings WHERE retention_days IS NOT NULL AND retention_days > 0) " +
      "AND created_at < ? - (SELECT retention_days FROM mappings WHERE id = messages.mapping_id) * 86400000",
  ).bind(now).run();
  if (def > 0) {
    await env.DB.prepare("DELETE FROM messages WHERE created_at < ? AND mapping_id IN (SELECT id FROM mappings WHERE retention_days IS NULL)")
      .bind(now - def * 86400_000).run();
  }
  await purgeCounters(env);
  return moreTrash;
}
