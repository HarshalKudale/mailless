// Version 14 turns what an inbox already did into rules, so that nothing changes for it and all of it can be seen: the
// spam trap field, and the "only when" conditions on the email copy and on each destination.

import type { MatchMode, MatchRule } from "../shared/types";
import { MAX_CONDITIONS, type Condition } from "../shared/rules";
import { storedRules } from "./match";
import { normalizeFilters, saveFilterRules } from "./filters";

interface Group { match_type: "all" | "any"; conditions: Condition[] }

const c = (field: string, op: Condition["op"], value = ""): Condition => ({ field: `body.${field}`, op, value });

/** "The old condition holds". A missing field used to count as "is not" and "does not contain". */
function holdsWhen({ field, op, value }: MatchRule): Group {
  switch (op) {
    case "is": return { match_type: "any", conditions: [c(field, "equals", value)] };
    case "contains": return { match_type: "any", conditions: [c(field, "contains", value)] };
    case "is_not": return { match_type: "any", conditions: [c(field, "not_exists"), c(field, "not_equals", value)] };
    case "not_contains": return { match_type: "any", conditions: [c(field, "not_exists"), c(field, "not_contains", value)] };
    case "exists": return { match_type: "all", conditions: [c(field, "exists"), c(field, "not_equals")] };
  }
}

/** "The old condition fails". Always any of what it lists, so several can go in one rule. */
function failsWhen({ field, op, value }: MatchRule): Condition[] {
  switch (op) {
    case "is": return [c(field, "not_exists"), c(field, "not_equals", value)];
    case "contains": return [c(field, "not_exists"), c(field, "not_contains", value)];
    case "is_not": return [c(field, "equals", value)];
    case "not_contains": return [c(field, "contains", value)];
    case "exists": return [c(field, "not_exists"), c(field, "equals")];
  }
}

const chunks = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / MAX_CONDITIONS) }, (_, i) => list.slice(i * MAX_CONDITIONS, (i + 1) * MAX_CONDITIONS));
const anyOf = (conditions: Condition[]): Group[] => chunks(conditions).map((part) => ({ match_type: "any", conditions: part }));

export interface Converted {
  /** `rule_only`: it gets what the rules send it. `all`: it gets everything the rules don't hold back. */
  mode: "all" | "rule_only";
  action: "route_to" | "suppress";
  rules: Group[];
}

/** A relay's old conditions as routing rules that give exactly the same answer. */
export function convertConditions(old: MatchRule[], match: MatchMode): Converted {
  const groups = old.map(holdsWhen);
  if (match === "any" && old.length > 1) {
    const either = groups.filter((g) => g.match_type === "any").flatMap((g) => g.conditions);
    return { mode: "rule_only", action: "route_to", rules: [...anyOf(either), ...groups.filter((g) => g.match_type === "all")] };
  }
  if (old.length === 1) return { mode: "rule_only", action: "route_to", rules: groups };
  // All of them. If each is a plain test they fit in one rule; if not, say instead when to hold the message back.
  const plain = old.every((r) => r.op === "is" || r.op === "contains" || r.op === "exists");
  const together = groups.flatMap((g) => g.conditions);
  if (plain && together.length <= MAX_CONDITIONS) return { mode: "rule_only", action: "route_to", rules: [{ match_type: "all", conditions: together }] };
  return { mode: "all", action: "suppress", rules: anyOf(old.flatMap(failsWhen)) };
}

interface OldInbox { id: string; forward_to: string; forward_rules: string; forward_match: string }
interface OldDestination { id: string; mapping_id: string; name: string; rules: string }

const INSERT = `INSERT OR IGNORE INTO inbox_rules (id, inbox_id, stage, name, enabled, priority, match_type, conditions_json, action_json, created_at)
  VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`;

function relayRules(db: D1Database, inboxId: string, key: string, name: string, targets: string[], made: Converted): D1PreparedStatement[] {
  return made.rules.map((g, i) =>
    db.prepare(INSERT).bind(`cond:${inboxId}:${key}:${i}`, inboxId, "relay", made.rules.length > 1 ? `${name} ${i + 1}` : name, i, g.match_type, JSON.stringify(g.conditions), JSON.stringify({ type: made.action, target_ids: targets }), Date.now()),
  );
}

/**
 * Safe to run again, and able to get further each time if it is cut short. Every form has a spam trap, so those are
 * made in one statement; only the few with conditions are gone through one by one, and each is cleared as it is done.
 */
export async function convertToRules(db: D1Database): Promise<void> {
  await db.prepare(
    `INSERT OR IGNORE INTO inbox_rules (id, inbox_id, stage, name, enabled, priority, match_type, conditions_json, action_json, created_at)
     SELECT 'trap:' || id, id, 'categorize', 'Spam trap', 1, 0, 'all',
       json_array(json_object('field', 'body.' || honeypot_field, 'op', 'exists', 'value', ''), json_object('field', 'body.' || honeypot_field, 'op', 'not_equals', 'value', '')),
       '{"type":"spam"}', ?
     FROM mappings WHERE honeypot_field <> ''`,
  ).bind(Date.now()).run();

  const inboxes = (await db.prepare("SELECT id, forward_to, forward_rules, forward_match FROM mappings WHERE forward_rules <> '[]'").all<OldInbox>()).results;
  for (const m of inboxes) {
    const old = storedRules(m.forward_rules);
    let addresses: string[] = [];
    try { addresses = JSON.parse(m.forward_to) as string[]; } catch { /* none */ }
    // With no address yet there is nothing to name in a rule, so the conditions stay where they are.
    if (!old.length || !addresses.length) continue;
    const made = convertConditions(old, m.forward_match === "any" ? "any" : "all");
    const modes = made.mode === "rule_only" ? Object.fromEntries(addresses.map((a) => [a, { mode: "rule_only" }])) : {};
    await db.batch([
      ...relayRules(db, m.id, "email", "Email conditions", addresses.map((a) => `email:${a}`), made),
      db.prepare("UPDATE mappings SET forward_rules = '[]', forward_modes = ? WHERE id = ?").bind(JSON.stringify(modes), m.id),
    ]);
  }

  const destinations = (await db.prepare("SELECT id, mapping_id, name, rules FROM destinations WHERE rules <> '[]' AND mapping_id IN (SELECT id FROM mappings)").all<OldDestination>()).results;
  for (const d of destinations) {
    const old = storedRules(d.rules);
    if (!old.length) continue;
    const made = convertConditions(old, "all");
    await db.batch([
      ...relayRules(db, d.mapping_id, d.id, `${d.name} conditions`, [d.id], made),
      db.prepare("UPDATE destinations SET rules = '[]', routing_mode = ? WHERE id = ?").bind(made.mode, d.id),
    ]);
  }
}

/** Version 15: what each inbox's filter settings did, as rules. The settings are left stored and are not read again. */
export async function filtersToRules(db: D1Database): Promise<void> {
  const rows = (await db.prepare("SELECT id, mode, reply_to_field, filters FROM mappings").all<{ id: string; mode: string; reply_to_field: string | null; filters: string | null }>()).results;
  await saveFilterRules(db, rows.map((m) => {
    let stored: unknown = {};
    try { stored = JSON.parse(m.filters || "{}"); } catch { /* the defaults */ }
    return { id: m.id, mode: m.mode === "server" ? "server" : "browser", replyToField: m.reply_to_field ?? "", filters: normalizeFilters(stored) };
  }));
}
