// Insights.

import { Hono } from "hono";
import type { Env } from "../../env";
import type { Analytics, AnalyticsPoint, MessageRecord } from "../../../shared/types";
import { ownedBy, ownedMessages } from "../../inboxes";
import { emailStateSql } from "../../relay-state";
import { DAY } from "./shared";

export const analytics = new Hono<{ Bindings: Env }>();

analytics.get("/analytics", async (c) => {
  const range = c.req.query("range") ?? "7d";
  const inboxId = c.req.query("inbox") || null;
  const spans: Record<string, number> = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };
  const days = spans[range] ?? 7;
  const granularity: "hour" | "day" = days === 1 ? "hour" : "day";
  const since = Date.now() - days * DAY;
  const theirs = ownedMessages(c.env);
  const mine = ownedBy(c.env, "mp.user_id");
  const mw = ` AND ${theirs.sql}${inboxId ? " AND mapping_id = ?" : ""}`;
  const mArgs = [...theirs.args, ...(inboxId ? [inboxId] : [])];

  const fmt = granularity === "hour" ? "%Y-%m-%dT%H:00" : "%Y-%m-%d";
  const [seriesRows, byInbox, origins, countries, errors] = await Promise.all([
    c.env.DB.prepare(`SELECT strftime('${fmt}', created_at/1000, 'unixepoch') AS bucket, status, COUNT(*) AS n,
         SUM(${emailStateSql("messages")} = 'sent') AS forwarded, SUM(${emailStateSql("messages")} = 'failed') AS forward_failed
       FROM messages WHERE created_at >= ?${mw} GROUP BY bucket, status`)
      .bind(since, ...mArgs).all<{ bucket: string; status: MessageRecord["status"]; n: number; forwarded: number | null; forward_failed: number | null }>(),
    c.env.DB.prepare(
      `SELECT mp.id AS inbox_id, mp.name, mp.slug,
         SUM(m.status='received') AS received, SUM(m.status='filtered') AS filtered, SUM(m.status='honeypot') AS honeypot
       FROM mappings mp LEFT JOIN messages m ON m.mapping_id = mp.id AND m.created_at >= ?
       WHERE ${mine.sql}${inboxId ? " AND mp.id = ?" : ""} GROUP BY mp.id ORDER BY (COUNT(m.id)) DESC LIMIT 50`,
    ).bind(since, ...mine.args, ...(inboxId ? [inboxId] : [])).all<Analytics["by_inbox"][number]>(),
    c.env.DB.prepare(`SELECT origin, COUNT(*) AS count FROM messages WHERE created_at >= ? AND origin IS NOT NULL${mw} GROUP BY origin ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ origin: string; count: number }>(),
    c.env.DB.prepare(`SELECT country, COUNT(*) AS count FROM messages WHERE created_at >= ? AND country IS NOT NULL${mw} GROUP BY country ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ country: string; count: number }>(),
    c.env.DB.prepare(`SELECT code, COUNT(*) AS count FROM (
        SELECT COALESCE(error_code, forward_error_code, (SELECT error_code FROM relay_jobs j WHERE j.message_id = messages.id AND j.relay_id = 'email' AND j.state = 'failed')) AS code
        FROM messages WHERE created_at >= ?${mw}
      ) WHERE code IS NOT NULL GROUP BY code ORDER BY count DESC LIMIT 8`)
      .bind(since, ...mArgs).all<{ code: string; count: number }>(),
  ]);

  // Fill gaps so charts have a continuous axis.
  const map = new Map<string, AnalyticsPoint>();
  const step = granularity === "hour" ? 3600_000 : DAY;
  const buckets = granularity === "hour" ? 24 : days;
  const end = new Date();
  for (let i = buckets; i >= 0; i--) {
    const d = new Date(end.getTime() - i * step);
    const key = granularity === "hour" ? d.toISOString().slice(0, 13) + ":00" : d.toISOString().slice(0, 10);
    map.set(key, { bucket: key, received: 0, filtered: 0, honeypot: 0, forwarded: 0 });
  }
  const totals: Analytics["totals"] = { total: 0, received: 0, filtered: 0, honeypot: 0, forwarded: 0, forward_failed: 0 };
  for (const r of seriesRows.results) {
    const p = map.get(r.bucket) ?? { bucket: r.bucket, received: 0, filtered: 0, honeypot: 0, forwarded: 0 };
    p[r.status] = r.n;
    p.forwarded += r.forwarded ?? 0;
    map.set(r.bucket, p);
    totals.total += r.n;
    totals[r.status] += r.n;
    totals.forwarded += r.forwarded ?? 0;
    totals.forward_failed += r.forward_failed ?? 0;
  }
  const out: Analytics = {
    range,
    granularity,
    totals,
    series: [...map.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
    by_inbox: byInbox.results.map((r) => ({ ...r, received: r.received ?? 0, filtered: r.filtered ?? 0, honeypot: r.honeypot ?? 0 })),
    top_origins: origins.results,
    top_countries: countries.results,
    errors: errors.results,
  };
  return c.json({ ok: true, analytics: out });
});
