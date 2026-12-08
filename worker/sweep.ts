// The cron run that makes the retries that have come due.

import type { Env } from "./env";
import { claimDue, giveUp, retryDue } from "./relays";
import { loadForRelay } from "./messages";
import { envFor } from "./tenant";
import { MissingBodyError } from "./bodies";

/**
 * Each job costs a few of the queries an invocation is allowed (50 on Workers Free), so a run takes only a handful. An
 * extension with many accounts' retries to get through can ask for more.
 */
const perRun = (env: Env) => env.EXTENSION?.retriesPerRun ?? 5;

export async function sweepRelays(env: Env, now = Date.now()): Promise<number> {
  const jobs = await claimDue(env, perRun(env), now);
  await Promise.all(jobs.map(async (job) => {
    try {
      const owner = await env.DB.prepare("SELECT mp.user_id FROM messages m JOIN mappings mp ON mp.id = m.mapping_id WHERE m.id = ?").bind(job.message_id).first<{ user_id: string }>();
      const theirs = envFor(env, owner?.user_id ?? "");
      const message = owner && (await loadForRelay(theirs, job.message_id));
      if (!message) return await giveUp(env, job, "The message or its inbox is gone.");
      await retryDue(theirs, message, job);
    } catch (e) {
      if (e instanceof MissingBodyError) return await giveUp(env, job, e.message);
      console.error("retry failed", job.message_id, job.relay_id, e); // the lease runs out and it is picked up again
    }
  }));
  return jobs.length;
}
