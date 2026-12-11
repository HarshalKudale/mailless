// `filters` are what an inbox can still be created with, and what inboxes had before version 15. Either way they are
// read once and become check and spam rules; from then on the rules are all there is. None of them changes a message.

import type { Filters, InboxMode } from "../shared/types";
import { DEFAULT_FILTERS } from "../shared/types";
import { MAX_CONDITIONS, type Condition, type Rule, type RuleStage } from "../shared/rules";

export { isEmail } from "../shared/email";

export function normalizeFilters(input: unknown): Filters {
  const f = (input && typeof input === "object" ? input : {}) as Partial<Filters>;
  const list = (v: unknown, max = 200, len = 120): string[] =>
    Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).map((x) => x.slice(0, len)))].slice(0, max)
      : [];
  const num = (v: unknown, def: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
  return {
    requiredFields: list(f.requiredFields, 50, 64),
    maxFieldLength: num(f.maxFieldLength, DEFAULT_FILTERS.maxFieldLength, 1, 2 * 1024 * 1024), // how large a request may be is limited separately
    maxLinks: f.maxLinks === null ? null : num(f.maxLinks, DEFAULT_FILTERS.maxLinks as number, 0, 1000),
    blockedKeywords: list(f.blockedKeywords),
    blockedEmailDomains: list(f.blockedEmailDomains).map((d) => d.toLowerCase().replace(/^@/, "")),
    allowedEmailDomains: list(f.allowedEmailDomains).map((d) => d.toLowerCase().replace(/^@/, "")),
    blockedIps: list(f.blockedIps, 200, 64),
    requireValidReplyTo: f.requireValidReplyTo ?? DEFAULT_FILTERS.requireValidReplyTo,
  };
}

export type FilterRule = Pick<Rule, "stage" | "name" | "match_type" | "conditions" | "action">;

export interface FilterSource {
  filters: Filters;
  replyToField: string;
  mode: InboxMode;
}

/** At most this many required fields get a rule each; more are put together, to stay inside the rules a stage may have. */
const OWN_RULE_FIELDS = 15;
/** A length limit this high is no limit. */
const NO_LENGTH_LIMIT = 2 * 1024 * 1024;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const when = (field: string, op: Condition["op"], value = ""): Condition => ({ field, op, value });
const lines = (list: string[]) => list.map((x) => x.replace(/[\r\n]+/g, " ")).join("\n");

/** The rules that do what these settings did, in the order they were checked. */
export function rulesFromFilters({ filters: f, replyToField: reply, mode }: FilterSource): FilterRule[] {
  const rules: FilterRule[] = [];
  const add = (stage: RuleStage, name: string, conditions: Condition[], action: Rule["action"], match_type: "all" | "any" = "all") =>
    rules.push({ stage, name: name.slice(0, 80), match_type, conditions, action });
  const check = (name: string, conditions: Condition[], message: string, match?: "any") =>
    add("check", name, conditions, { type: "reject", message: message.slice(0, 200) }, match);
  const spam = (name: string, conditions: Condition[]) => add("categorize", name, conditions, { type: "spam" });
  // A service that signs its requests sends long values and many links as a matter of course.
  const unsigned = mode === "server" ? [when("meta.auth", "not_equals", "signature")] : [];

  const replyIs = (name: string) => reply !== "" && name.toLowerCase() === reply.toLowerCase();
  const required = [...f.requiredFields];
  if (reply && f.requireValidReplyTo && !required.some(replyIs)) required.push(reply);
  if (required.length <= OWN_RULE_FIELDS) {
    for (const field of required) check(`${capital(field)} required`, [when(`body.${field}`, "blank")], `"${field}" is required`);
  } else {
    for (let i = 0; i < required.length; i += MAX_CONDITIONS) {
      const part = required.slice(i, i + MAX_CONDITIONS);
      check(`Required fields ${i / MAX_CONDITIONS + 1}`, part.map((field) => when(`body.${field}`, "blank")), `These are required: ${part.join(", ")}`, "any");
    }
  }
  if (f.maxFieldLength < NO_LENGTH_LIMIT) {
    check("Too long", [when("body.*", "longer_than", String(f.maxFieldLength)), ...unsigned], `A field is longer than ${f.maxFieldLength} characters.`);
  }
  if (reply && (f.requireValidReplyTo || required.some(replyIs))) {
    check("Not an email address", [when(`body.${reply}`, "not_email")], `"${reply}" must be a valid email address`);
  }

  if (f.blockedIps.length) spam("Blocked IP addresses", [when("meta.ip", "equals", lines(f.blockedIps))]);
  // The domain itself and anything under it.
  const endings = (domains: string[]) => lines(domains.flatMap((d) => [`@${d}`, `.${d}`]));
  if (reply && f.blockedEmailDomains.length) spam("Blocked email domains", [when(`body.${reply}`, "ends_with", endings(f.blockedEmailDomains))]);
  if (reply && f.allowedEmailDomains.length) {
    spam("Only these email domains", [when(`body.${reply}`, "contains", "@"), when(`body.${reply}`, "not_ends_with", endings(f.allowedEmailDomains))]);
  }
  if (f.maxLinks !== null) spam("Too many links", [when("meta.links", "gt", String(f.maxLinks)), ...unsigned]);
  if (f.blockedKeywords.length) spam("Blocked words", [when("body.*", "contains", lines(f.blockedKeywords))]);
  return rules;
}

/** How much goes to the database in one statement. */
const CHUNK = 400_000;

/**
 * Saves those rules for any number of inboxes in as few statements as they fit in, each after the stage's other rules.
 * Their ids say where they came from, so doing it twice adds nothing.
 */
export async function saveFilterRules(db: D1Database, inboxes: (FilterSource & { id: string })[]): Promise<void> {
  const rows = inboxes.flatMap((inbox) =>
    rulesFromFilters(inbox).map((r, i) => JSON.stringify({
      id: `filter:${inbox.id}:${i}`, inbox_id: inbox.id, stage: r.stage, name: r.name, after: i + 1, match_type: r.match_type,
      conditions: JSON.stringify(r.conditions), action: JSON.stringify(r.action),
    })),
  );
  const at = (name: string) => `json_extract(j.value, '$.${name}')`;
  const sql = `INSERT OR IGNORE INTO inbox_rules (id, inbox_id, stage, name, enabled, priority, match_type, conditions_json, action_json, created_at)
    SELECT ${at("id")}, ${at("inbox_id")}, ${at("stage")}, ${at("name")}, 1,
      (SELECT COALESCE(MAX(priority), 0) FROM inbox_rules r WHERE r.inbox_id = ${at("inbox_id")} AND r.stage = ${at("stage")}) + ${at("after")},
      ${at("match_type")}, ${at("conditions")}, ${at("action")}, ?
    FROM json_each(?) j`;
  let batch: string[] = [];
  let size = 0;
  const flush = async () => {
    if (batch.length) await db.prepare(sql).bind(Date.now(), `[${batch.join(",")}]`).run();
    batch = [];
    size = 0;
  };
  for (const row of rows) {
    if (size + row.length > CHUNK) await flush();
    batch.push(row);
    size += row.length;
  }
  await flush();
}
