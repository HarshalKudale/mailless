import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { splitStatements } from "../worker/sql";

const init = readFileSync(join(process.cwd(), "migrations/0001_init.sql"), "utf8");

describe("migration splitting", () => {
  it("splits the real schema into whole statements", () => {
    const stmts = splitStatements(init);
    expect(stmts.length).toBeGreaterThanOrEqual(10);
    for (const s of stmts) expect(s).toMatch(/^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /);
    expect(stmts.some((s) => s.includes("--"))).toBe(false); // comments stripped
    expect(stmts.join("\n")).toContain("CREATE TABLE IF NOT EXISTS settings");
  });

  it("ignores semicolons and blank lines inside comments", () => {
    expect(splitStatements("-- a; b\nCREATE TABLE x (a int); -- trailing; note\n\nCREATE INDEX y ON x(a);\n")).toEqual([
      "CREATE TABLE x (a int)",
      "CREATE INDEX y ON x(a)",
    ]);
  });
});
