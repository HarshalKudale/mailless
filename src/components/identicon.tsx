import { cn } from "@/lib/utils";

/** A little 5×5 mirrored pattern and colour made from `seed`, so each account has a face without anyone uploading one. */
export function Identicon({ seed, className }: { seed: string; className?: string }) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  let d = "";
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if (!((h >>> (y * 3 + x)) & 1)) continue;
      d += `M${x} ${y}h1v1h-1z`;
      if (x < 2) d += `M${4 - x} ${y}h1v1h-1z`;
    }
  }
  return (
    <svg viewBox="-1 -1 7 7" aria-hidden className={cn("shrink-0 rounded-full", className)} style={{ background: `oklch(0.92 0.05 ${h % 360})` }}>
      <path d={d} fill={`oklch(0.48 0.14 ${h % 360})`} />
    </svg>
  );
}
