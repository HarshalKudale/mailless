import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { MatchMode, MatchRule } from "@shared/types";

const OPS: { value: MatchRule["op"]; label: string }[] = [
  { value: "is", label: "is" },
  { value: "is_not", label: "is not" },
  { value: "contains", label: "contains" },
  { value: "not_contains", label: "doesn't contain" },
  { value: "exists", label: "is filled in" },
];

/** "Only when": conditions on a message's fields. Empty means every message. All must hold, unless `onMatchChange` lets the person pick "any". */
export function MatchRulesEditor({ rules, onChange, label, match = "all", onMatchChange }: { rules: MatchRule[]; onChange: (r: MatchRule[]) => void; label: string; match?: MatchMode; onMatchChange?: (m: MatchMode) => void }) {
  const change = (i: number, p: Partial<MatchRule>) => onChange(rules.map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <div className="space-y-2" role="group" aria-label={label}>
      {rules.length === 0 && <p className="text-sm text-muted-foreground">Every message. Add a condition to be choosier, like <code>status</code> is <code>error</code>.</p>}
      {onMatchChange && rules.length > 1 && (
        <Select value={match} onValueChange={(v) => onMatchChange(v as MatchMode)}>
          <SelectTrigger className="w-64" aria-label="How many conditions must be met"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Every condition must be met</SelectItem>
            <SelectItem value="any">Any one condition is enough</SelectItem>
          </SelectContent>
        </Select>
      )}
      {rules.map((r, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          {i > 0 && <span className="w-full text-xs text-muted-foreground sm:w-auto">{match === "any" ? "or" : "and"}</span>}
          <Input className="w-36" placeholder="field, e.g. status" aria-label={`Condition ${i + 1}: field`} value={r.field} onChange={(e) => change(i, { field: e.target.value })} />
          <Select value={r.op} onValueChange={(v) => change(i, { op: v as MatchRule["op"] })}>
            <SelectTrigger className="w-40" aria-label={`Condition ${i + 1}: comparison`}><SelectValue /></SelectTrigger>
            <SelectContent>{OPS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
          </Select>
          {r.op !== "exists" && <Input className="w-44" placeholder="value" aria-label={`Condition ${i + 1}: value`} value={r.value} onChange={(e) => change(i, { value: e.target.value })} />}
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove condition ${i + 1}`} onClick={() => onChange(rules.filter((_, j) => j !== i))}><X /></Button>
        </div>
      ))}
      {rules.length < 10 && (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...rules, { field: "", op: "is", value: "" }])}><Plus /> Add condition</Button>
      )}
      {rules.length > 0 && <p className="text-xs text-muted-foreground">Capital letters don't matter.{!onMatchChange && " A message must meet every condition."}</p>}
    </div>
  );
}
