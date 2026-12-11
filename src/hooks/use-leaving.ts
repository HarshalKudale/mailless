import { useEffect, useState } from "react";

/**
 * `items`, plus whatever has just dropped out of them, marked `leaving` and kept in place long enough to be seen going.
 * `key` says which list this is: a different list replaces the old one outright. `items` must keep its identity between
 * renders while unchanged.
 */
export function useLeaving<T extends { id: string }>(items: T[], key: string, ms = 420): { item: T; leaving: boolean }[] {
  const [state, setState] = useState({ key, items, gone: [] as { item: T; at: number }[] });
  // Worked out while rendering, not after: a row that goes must stay the same element to be able to move.
  if (state.key !== key || state.items !== items) {
    const present = new Set(items.map((i) => i.id));
    const gone = state.key === key
      ? [...state.gone, ...state.items.flatMap((item, at) => (present.has(item.id) ? [] : [{ item, at }]))].filter((g) => !present.has(g.item.id))
      : [];
    setState({ key, items, gone });
  }
  useEffect(() => {
    if (!state.gone.length) return;
    const done = setTimeout(() => setState((s) => ({ ...s, gone: [] })), ms);
    return () => clearTimeout(done);
  }, [state.gone, ms]);

  const out = items.map((item) => ({ item, leaving: false }));
  for (const g of [...state.gone].sort((a, b) => a.at - b.at)) out.splice(Math.min(g.at, out.length), 0, { item: g.item, leaving: true });
  return out;
}
