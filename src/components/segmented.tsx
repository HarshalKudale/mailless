import { ToggleGroup } from "radix-ui";
import { cn } from "@/lib/utils";

/** One choice of a few, side by side, with a pill that slides to the chosen one. */
export function Segmented<T extends string>({ value, onChange, options, label, className }: {
  value: T; onChange: (value: T) => void; options: readonly (readonly [T, string])[]; label: string; className?: string;
}) {
  const at = options.findIndex(([v]) => v === value);
  return (
    <ToggleGroup.Root type="single" value={value} onValueChange={(v) => v && onChange(v as T)} aria-label={label} className={cn("relative grid auto-cols-fr grid-flow-col rounded-xl bg-muted p-[3px]", className)}>
      <span aria-hidden className="absolute inset-y-[3px] left-[3px] rounded-[9px] border bg-card shadow-sm transition-transform duration-350 ease-fluid dark:bg-input/40" style={{ width: `calc((100% - 6px) / ${options.length})`, transform: `translateX(${at * 100}%)` }} />
      {options.map(([v, text]) => (
        <ToggleGroup.Item key={v} value={v} className="relative h-9 cursor-pointer rounded-[9px] px-3 text-[13px] font-medium whitespace-nowrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50">{text}</ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}
