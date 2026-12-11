import type { EdgeLimiter, Env } from "./env";

/**
 * Asks an optional Workers rate-limiting binding: counted at the edge, so a flood is turned away before it costs any D1
 * writes. Without the binding (or if it fails) everything is allowed and the D1 counters still apply.
 */
export async function edgeAllows(limiter: EdgeLimiter | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}

/** Fixed-window counter in D1. Returns the count INCLUDING this hit. */
export async function hit(env: Env, key: string, windowSec: number): Promise<{ count: number; resetIn: number }> {
  const nowS = Math.floor(Date.now() / 1000);
  const window = Math.floor(nowS / windowSec);
  const expires = (window + 1) * windowSec * 1000 + 60_000;
  const row = await env.DB.prepare(
    "INSERT INTO rate_counters (key, count, expires_at) VALUES (?, 1, ?) " +
      "ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count",
  )
    .bind(`${key}:${window}`, expires)
    .first<{ count: number }>();
  return { count: row?.count ?? 1, resetIn: (window + 1) * windowSec - nowS };
}

/** Current count without incrementing. */
export async function peek(env: Env, key: string, windowSec: number): Promise<number> {
  const window = Math.floor(Date.now() / 1000 / windowSec);
  const row = await env.DB.prepare("SELECT count FROM rate_counters WHERE key = ?").bind(`${key}:${window}`).first<{ count: number }>();
  return row?.count ?? 0;
}

export async function purgeCounters(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM rate_counters WHERE expires_at < ?").bind(Date.now()).run();
}
