// What a sending domain or an address has done: how many emails went through it, which inboxes use it, and the last thing
// that went wrong. Worked out from the messages and relay jobs already stored; nothing is recorded for it.
//
// A domain is matched to the emails it sent through the inbox that sends from it, as that inbox is set up now.

import type { Env } from "./env";
import type { ForwardProvider, SenderStats, SenderStatsInbox } from "../shared/types";
import { ownedBy, ownedMessages } from "./inboxes";

const DAY = 86_400_000;
const LIKE_ESCAPE = "ESCAPE '\\'";
/** Text to match literally in a LIKE (an address can hold `_`, which is otherwise any one character). */
const esc = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

interface Mine { id: string; name: string; forward_enabled: number; forward_to: string }

async function collect(env: Env, inboxes: Mine[], recipient: string | null): Promise<SenderStats> {
  const stats: SenderStats = { sent: 0, failed: 0, sent_30d: 0, last_sent_at: null, last_failure: null, inboxes: [] };
  const byId = new Map<string, SenderStatsInbox>(inboxes.map((i) => [i.id, { id: i.id, name: i.name, forwarding: !!i.forward_enabled, sent: 0, failed: 0, last_at: null }]));
  if (!inboxes.length) return stats;

  // The email's state is its relay job's, or what was recorded on a message from before jobs.
  const state = "COALESCE(j.state, msg.forward_status)";
  const from = "FROM messages msg LEFT JOIN relay_jobs j ON j.message_id = msg.id AND j.relay_id = 'email'";
  const mine = ownedMessages(env, "msg.mapping_id");
  const scope = `msg.mapping_id IN (${inboxes.map(() => "?").join(",")}) AND ${mine.sql} AND ${state} IN ('sent', 'failed')`;
  const scopeArgs = [...inboxes.map((i) => i.id), ...mine.args];
  const to = recipient
    ? { sql: ` AND CASE WHEN j.message_id IS NOT NULL THEN (',' || replace(j.name, ' ', '') || ',') LIKE ? ${LIKE_ESCAPE} ELSE msg.forward_to LIKE ? ${LIKE_ESCAPE} END`, args: [`%,${esc(recipient)},%`, `%"${esc(recipient)}"%`] }
    : { sql: "", args: [] as string[] };

  const since = Date.now() - 30 * DAY;
  const rows = (await env.DB.prepare(
    `SELECT msg.mapping_id AS id, ${state} AS state, COUNT(*) AS n, MAX(msg.created_at) AS last, SUM(CASE WHEN msg.created_at >= ? THEN 1 ELSE 0 END) AS recent
     ${from} WHERE ${scope}${to.sql} GROUP BY msg.mapping_id, ${state}`,
  ).bind(since, ...scopeArgs, ...to.args).all<{ id: string; state: "sent" | "failed"; n: number; last: number; recent: number }>()).results;
  for (const r of rows) {
    const inbox = byId.get(r.id);
    if (!inbox) continue;
    inbox[r.state] += r.n;
    inbox.last_at = Math.max(inbox.last_at ?? 0, r.last);
    stats[r.state] += r.n;
    if (r.state === "sent") {
      stats.sent_30d += r.recent;
      stats.last_sent_at = Math.max(stats.last_sent_at ?? 0, r.last);
    }
  }

  if (stats.failed) {
    const bad = await env.DB.prepare(
      `SELECT msg.created_at AS at, COALESCE(j.error_code, msg.forward_error_code) AS code, COALESCE(j.error, msg.forward_error_message) AS message
       ${from} WHERE ${scope} AND ${state} = 'failed'${to.sql} ORDER BY msg.created_at DESC LIMIT 1`,
    ).bind(...scopeArgs, ...to.args).first<{ at: number; code: string | null; message: string | null }>();
    if (bad) stats.last_failure = { at: bad.at, code: bad.code, message: bad.message ?? "" };
  }
  stats.inboxes = [...byId.values()];
  return stats;
}

/** What went out from a domain, through the inboxes that send from it. */
export async function domainStats(env: Env, provider: ForwardProvider, domain: string): Promise<SenderStats> {
  const owner = ownedBy(env);
  const inboxes = (await env.DB.prepare(
    `SELECT id, name, forward_enabled, forward_to FROM mappings WHERE ${owner.sql} AND forward_provider = ? AND lower(sender_email) LIKE ? ${LIKE_ESCAPE} ORDER BY name COLLATE NOCASE`,
  ).bind(...owner.args, provider, `%@${esc(domain.toLowerCase())}`).all<Mine>()).results;
  return collect(env, inboxes, null);
}

/** What went out to an address, through the inboxes that forward to it, by any provider. */
export async function addressStats(env: Env, email: string): Promise<SenderStats> {
  const address = email.toLowerCase();
  const owner = ownedBy(env);
  const candidates = (await env.DB.prepare(
    `SELECT id, name, forward_enabled, forward_to FROM mappings WHERE ${owner.sql} AND forward_to LIKE ? ${LIKE_ESCAPE} ORDER BY name COLLATE NOCASE`,
  ).bind(...owner.args, `%"${esc(address)}"%`).all<Mine>()).results;
  const inboxes = candidates.filter((i) => {
    try { return (JSON.parse(i.forward_to) as string[]).some((a) => a.toLowerCase() === address); } catch { return false; }
  });
  return collect(env, inboxes, address);
}
