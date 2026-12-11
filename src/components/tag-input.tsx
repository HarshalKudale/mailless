import { useState } from "react";
import { X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";

/** Chip list editor: type a value and press Enter / comma to add it. */
export function TagInput({
  value, onChange, placeholder, validate, id, max = 100, inputClassName, onDraft,
}: {
  value: string[]; onChange: (v: string[]) => void; placeholder?: string; id?: string; max?: number; inputClassName?: string;
  validate?: (v: string) => string | null;
  /** What is typed and not yet added, for a form that must not save over it. */
  onDraft?: (text: string) => void;
}) {
  const [draft, setText] = useState("");
  const setDraft = (text: string) => { setText(text); onDraft?.(text); };
  const [error, setError] = useState<string | null>(null);

  const commit = (raw: string) => {
    const parts = raw.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const next = [...value];
    for (const p of parts) {
      const msg = validate?.(p) ?? null;
      if (msg) { setError(msg); return; }
      if (!next.includes(p) && next.length < max) next.push(p);
    }
    setError(null);
    onChange(next);
    setDraft("");
  };

  return (
    <div className="space-y-2">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((v) => (
            <Badge key={v} variant="secondary" className="gap-1 pr-1 font-mono text-xs">
              {v}
              <button type="button" aria-label={`Remove ${v}`} className="rounded-sm p-0.5 hover:bg-foreground/10" onClick={() => onChange(value.filter((x) => x !== v))}>
                <X className="size-3" />
              </button>
            </Badge>
          ))}
        </div>
      )}
      <Input
        id={id} value={draft} placeholder={placeholder} aria-invalid={!!error} className={inputClassName}
        onChange={(e) => { setDraft(e.target.value); if (error) setError(null); }}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(draft); } else if (e.key === "Backspace" && !draft && value.length) onChange(value.slice(0, -1)); }}
        onBlur={() => draft && commit(draft)}
        onPaste={(e) => { const t = e.clipboardData.getData("text"); if (/[\n,]/.test(t)) { e.preventDefault(); commit(t); } }}
      />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
