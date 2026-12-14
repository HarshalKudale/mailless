// Accounts whose month's allowance this isolate found used up. Their senders are turned away before anything else is
// read or counted, so a form that keeps being posted to after its allowance is gone costs nothing in D1.

import type { Env } from "./env";

/** How long an isolate trusts what it found. An upgrade, or a new month, is noticed within this long. */
export const SPENT_FOR_MS = 60_000;
const KEEP = 5000;
/** Per database binding (as ensureSchema's memo is), so two databases never share what was found. */
const byDb = new WeakMap<object, Map<string, number>>();

function spentIn(env: Env): Map<string, number> {
  let m = byDb.get(env.DB);
  if (!m) byDb.set(env.DB, (m = new Map()));
  return m;
}

export function allowanceSpent(env: Env, account: string): boolean {
  return (spentIn(env).get(account) ?? 0) > Date.now();
}

export function markSpent(env: Env, account: string): void {
  const spent = spentIn(env);
  if (spent.size >= KEEP) spent.clear();
  spent.set(account, Date.now() + SPENT_FOR_MS);
}
