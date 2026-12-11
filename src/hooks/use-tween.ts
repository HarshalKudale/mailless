import { useEffect, useRef, useState } from "react";

export const stillness = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A whole number that counts from where it was to where it is now. */
export function useTween(target: number, ms = 700): number {
  const [value, setValue] = useState(() => (stillness() ? target : 0));
  const shown = useRef(value);
  useEffect(() => {
    const set = (v: number) => { shown.current = v; setValue(v); };
    if (stillness()) return set(target);
    const from = shown.current;
    const start = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const p = Math.min(1, Math.max(0, (now - start) / ms));
      set(from + (target - from) * (1 - (1 - p) ** 3));
      if (p < 1) frame = requestAnimationFrame(tick);
    });
    // A tab in the background gets no frames: the right figure must not depend on them.
    const settle = setTimeout(() => set(target), ms + 400);
    return () => { cancelAnimationFrame(frame); clearTimeout(settle); };
  }, [target, ms]);
  return Math.round(value);
}
