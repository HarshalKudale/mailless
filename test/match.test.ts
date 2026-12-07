import { describe, expect, it } from "vitest";
import { matchesRules, parseRules, storedRules } from "../worker/match";

const f = (o: Record<string, string>): [string, string][] => Object.entries(o);

describe("match rules", () => {
  it("no rules means everything matches", () => expect(matchesRules([], f({}))).toBe(true));

  it("is / is not / contains / exists, ignoring case", () => {
    const m = f({ Severity: "ERROR", message: "Disk almost full on web-1", note: "" });
    expect(matchesRules([{ field: "severity", op: "is", value: "error" }], m)).toBe(true);
    expect(matchesRules([{ field: "severity", op: "is", value: "err" }], m)).toBe(false);
    expect(matchesRules([{ field: "severity", op: "is_not", value: "warn" }], m)).toBe(true);
    expect(matchesRules([{ field: "severity", op: "is_not", value: "error" }], m)).toBe(false);
    expect(matchesRules([{ field: "message", op: "contains", value: "DISK" }], m)).toBe(true);
    expect(matchesRules([{ field: "message", op: "contains", value: "cpu" }], m)).toBe(false);
    expect(matchesRules([{ field: "note", op: "exists", value: "" }], m)).toBe(false); // empty doesn't count
    expect(matchesRules([{ field: "message", op: "exists", value: "" }], m)).toBe(true);
  });

  it("a missing field never satisfies is / contains / exists, and always satisfies is not", () => {
    const m = f({ a: "x" });
    expect(matchesRules([{ field: "b", op: "is", value: "x" }], m)).toBe(false);
    expect(matchesRules([{ field: "b", op: "contains", value: "x" }], m)).toBe(false);
    expect(matchesRules([{ field: "b", op: "exists", value: "" }], m)).toBe(false);
    expect(matchesRules([{ field: "b", op: "is_not", value: "x" }], m)).toBe(true);
    expect(matchesRules([{ field: "b", op: "is", value: "" }], m)).toBe(false); // an empty value can't "equal" a missing field
  });

  it("all conditions must hold", () => {
    const rules = parseRules([{ field: "severity", op: "is", value: "error" }, { field: "service", op: "contains", value: "api" }]);
    if (!rules.ok) throw new Error("should parse");
    expect(matchesRules(rules.rules, f({ severity: "error", service: "billing-api" }))).toBe(true);
    expect(matchesRules(rules.rules, f({ severity: "error", service: "web" }))).toBe(false);
  });

  it("validates what it is given", () => {
    expect(parseRules(undefined)).toEqual({ ok: true, rules: [] });
    expect(parseRules("nope").ok).toBe(false);
    expect(parseRules(Array.from({ length: 11 }, () => ({ field: "a", op: "exists" }))).ok).toBe(false);
    expect(parseRules([{ field: "bad field!", op: "is", value: "x" }]).ok).toBe(false);
    expect(parseRules([{ field: "a", op: "regex", value: "x" }]).ok).toBe(false);
    expect(parseRules([{ field: "a", op: "is", value: "" }]).ok).toBe(false);
    expect(parseRules([{ field: "a", op: "is", value: "x".repeat(201) }]).ok).toBe(false);
    expect(parseRules([{ field: " a ", op: "exists", value: "ignored" }])).toEqual({ ok: true, rules: [{ field: "a", op: "exists", value: "" }] });
  });

  it("rules read back from the database are never trusted", () => {
    expect(storedRules("not json")).toEqual([]);
    expect(storedRules('[{"field":"a","op":"nope","value":"x"}]')).toEqual([]);
    expect(storedRules('[{"field":"a","op":"is","value":"x"}]')).toHaveLength(1);
  });
});
