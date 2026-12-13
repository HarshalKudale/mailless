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

/**
 * What per-address limits are keyed on. An IPv4 address is one visitor. An IPv6 visitor is usually given a whole /64 (2^64
 * addresses), so keying on the full address would let them step past every per-address limit; the /64 prefix is the visitor.
 * Anything that isn't a recognisable address is used as it is.
 */
export function limitKey(ip: string): string {
  const v = ip.trim().toLowerCase();
  if (!v.includes(":")) return v;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return mapped[1];
  const groups = expandV6(v);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : v;
}

/** The eight 16-bit groups of an IPv6 address (with an embedded IPv4 tail allowed), or null when it isn't one. */
function expandV6(addr: string): string[] | null {
  const a = addr.replace(/%.*$/, "").replace(/^\[|\]$/g, "");
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const part = (s: string): string[] | null => {
    if (!s) return [];
    const out: string[] = [];
    for (const g of s.split(":")) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(g)) {
        const b = g.split(".").map(Number);
        if (b.some((x) => x > 255)) return null;
        out.push(((b[0] << 8) | b[1]).toString(16), ((b[2] << 8) | b[3]).toString(16));
      } else if (/^[0-9a-f]{1,4}$/.test(g)) out.push(g);
      else return null;
    }
    return out;
  };
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail].map((g) => g.replace(/^0+(?=.)/, ""));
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
