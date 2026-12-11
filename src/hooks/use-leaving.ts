import { useEffect, useState } from "react";

/** Rows further down than this when they go are out of sight, so they are dropped at once. */
const IN_SIGHT = 40;

/**
 * `items` (newest first), plus whatever has just dropped out of them, marked `leaving` and kept long enough to be seen
 * going. This holds when the list becomes a different one: what both have stays the same element and moves to its new
 * place. `items` must keep its identity between renders while unchanged.
 */
export function useLeaving<T extends { id: string; created_at: number }>(items: T[], ms = 420): { item: T; leaving: boolean }[] {
  const [state, setState] = useState({ items, gone: [] as T[] });
  // Worked out while rendering, not after: a row that goes must stay the same element to be able to move.
  if (state.items !== items) {
    const present = new Set(items.map((i) => i.id));
    setState({ items, gone: [...state.gone, ...state.items.slice(0, IN_SIGHT)].filter((i) => !present.has(i.id)) });
  }
  useEffect(() => {
    if (!state.gone.length) return;
    const done = setTimeout(() => setState((s) => ({ ...s, gone: [] })), ms);
    return () => clearTimeout(done);
  }, [state.gone, ms]);

  const out = items.map((item) => ({ item, leaving: false }));
  // Slotted in by age, which every list is ordered by, so no row that stays ever has to be moved past another.
  for (const item of state.gone) {
    const at = out.findIndex((o) => o.item.created_at < item.created_at);
    out.splice(at < 0 ? out.length : at, 0, { item, leaving: true });
  }
  return out;
}
