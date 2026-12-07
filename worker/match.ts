import type { MatchMode, MatchRule } from "../shared/types";
import { isValidFieldName } from "./payload";

/**
 * "Only when": a short list of conditions on a message's fields. By default ALL of them must hold; an inbox's email copies
 * can ask for ANY of them instead. (A chat destination that should fire in either of two cases is two destinations.)
 * Field names and values are compared ignoring case. No rules means everything.
 *  - is / is not: the whole value equals / doesn't equal the text (a missing field is "not equal")
 *  - contains / does not contain: the value includes / doesn't include the text (a missing field doesn't include it)
 *  - exists: the field is there and not empty
 */
export const MAX_RULES = 10;
const OPS = new Set(["is", "is_not", "contains", "not_contains", "exists"]);

export function parseRules(raw: unknown): { ok: true; rules: MatchRule[] } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, rules: [] };
  if (!Array.isArray(raw)) return { ok: false, message: "Rules must be a list." };
  if (raw.length > MAX_RULES) return { ok: false, message: `At most ${MAX_RULES} conditions.` };
  const rules: MatchRule[] = [];
  for (const r of raw) {
    const o = r as Partial<Record<keyof MatchRule, unknown>> | null;
    const field = typeof o?.field === "string" ? o.field.trim() : "";
    const op = typeof o?.op === "string" ? o.op : "";
    const value = typeof o?.value === "string" ? o.value.trim() : "";
    if (!isValidFieldName(field)) return { ok: false, message: `"${field}" isn't a valid field name.` };
    if (!OPS.has(op)) return { ok: false, message: "Choose is, is not, contains, does not contain or exists." };
    if (op !== "exists" && !value) return { ok: false, message: `Give a value for "${field}".` };
    if (value.length > 200) return { ok: false, message: "A value can be at most 200 characters." };
    rules.push({ field, op: op as MatchRule["op"], value: op === "exists" ? "" : value });
  }
  return { ok: true, rules };
}

/** Rules read back from the database, where nothing is trusted to still be valid. */
export function storedRules(json: string): MatchRule[] {
  try {
    const p = parseRules(JSON.parse(json));
    return p.ok ? p.rules : [];
  } catch {
    return [];
  }
}

export function matchesRules(rules: MatchRule[], fields: [string, string][], mode: MatchMode = "all"): boolean {
  if (rules.length === 0) return true;
  const holds = (r: MatchRule): boolean => {
    const f = r.field.toLowerCase();
    const value = (fields.find(([k]) => k.toLowerCase() === f)?.[1] ?? "").trim().toLowerCase();
    const want = r.value.toLowerCase();
    switch (r.op) {
      case "is": return value !== "" && value === want;
      case "is_not": return value !== want;
      case "contains": return value !== "" && value.includes(want);
      case "not_contains": return !value.includes(want);
      case "exists": return value !== "";
    }
  };
  return mode === "any" ? rules.some(holds) : rules.every(holds);
}
