/** The shape of a series, with no axes: enough to see whether it is rising. */
export function Sparkline({ values, color }: { values: number[]; color: string }) {
  const top = Math.max(1, ...values);
  const step = 100 / Math.max(1, values.length - 1);
  const d = values.map((v, i) => `${i ? "L" : "M"}${(i * step).toFixed(1)} ${(33 - (v / top) * 29).toFixed(1)}`).join("");
  return (
    <svg width="92" height="34" viewBox="0 0 100 36" preserveAspectRatio="none" aria-hidden className="shrink-0">
      <path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
