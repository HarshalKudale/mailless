/** A status word an automation put in a message (`level`, `severity`, `status`...), shared by the dashboard and the notifiers. */
export type Tone = "danger" | "warn" | "success" | "info";

const TONES: [RegExp, Tone][] = [
  [/^(error|err|fail(ed|ure)?|critical|crit|fatal|down|alert|panic|broken)$/i, "danger"],
  [/^(warn(ing)?|degraded|slow|retry|flaky)$/i, "warn"],
  [/^(ok|success(ful)?|pass(ed)?|up|resolved|done|healthy|recovered|complete(d)?)$/i, "success"],
  [/^(info|notice|started|running|deployed|debug)$/i, "info"],
];
const SEVERITY_FIELD = /^(level|severity|status|state|result|priority)$/i;

/** The tone of one status word, if it has one. */
export function toneOf(word: string): Tone | null {
  return TONES.find(([re]) => re.test(word.trim()))?.[1] ?? null;
}

export function severityFromFields(fields: [string, string][]): { label: string; tone: Tone } | null {
  const v = fields.find(([k, val]) => SEVERITY_FIELD.test(k) && val.trim())?.[1].trim();
  if (!v || v.length > 24) return null;
  const tone = TONES.find(([re]) => re.test(v))?.[1];
  return tone ? { label: v.toLowerCase(), tone } : null;
}
