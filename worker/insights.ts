// Small calculations behind Insights, apart from the queries so they can be tested.

/** The `p`th percentile (0 to 1) of values counted in a histogram: `[value, how many]`. Null when there are none. */
export function percentile(histogram: { d: number; n: number }[], p: number): number | null {
  const total = histogram.reduce((sum, h) => sum + h.n, 0);
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil(total * p));
  let seen = 0;
  for (const h of [...histogram].sort((a, b) => a.d - b.d)) {
    seen += h.n;
    if (seen >= rank) return h.d;
  }
  return null;
}

/** A browser by name, or "Servers and scripts" for a user agent that isn't one (curl, a webhook sender, a library). */
export function agentName(userAgent: string): string {
  if (!/^Mozilla\//i.test(userAgent)) return "Servers and scripts";
  if (/Edg(e|A|iOS)?\//.test(userAgent)) return "Edge";
  if (/Firefox\/|FxiOS\//.test(userAgent)) return "Firefox";
  if (/Chrome\/|CriOS\//.test(userAgent)) return "Chrome";
  if (/Safari\//.test(userAgent)) return "Safari";
  return "Other";
}

/** Counts per browser, the six most used and the rest as "Other". */
export function agentCounts(rows: { user_agent: string; n: number }[]): { name: string; count: number }[] {
  const by = new Map<string, number>();
  for (const r of rows) by.set(agentName(r.user_agent), (by.get(agentName(r.user_agent)) ?? 0) + r.n);
  const sorted = [...by].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  const other = sorted.filter((r) => r.name === "Other").reduce((n, r) => n + r.count, 0);
  const named = sorted.filter((r) => r.name !== "Other").slice(0, 5);
  const folded = sorted.filter((r) => r.name !== "Other").slice(5).reduce((n, r) => n + r.count, 0) + other;
  return folded ? [...named, { name: "Other", count: folded }] : named;
}

/** Messages by weekday (Monday first) and hour from rows grouped by SQLite's `%w` (0 is Sunday) and `%H`. */
export function heatmapOf(rows: { dow: number; hr: number; n: number }[]): number[][] {
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const r of rows) grid[(r.dow + 6) % 7][r.hr] += r.n;
  return grid;
}
