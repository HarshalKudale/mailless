import { DatabaseSync } from "node:sqlite";

/**
 * A real SQLite behind the slice of the D1 API the Worker uses, so migrations and queries run for real
 * (CHECK constraints, foreign keys with cascade, json_array, PRAGMA table_info) instead of against a hand-written fake.
 * `batch` is atomic, like D1's.
 */
export function sqliteD1(): { d1: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  type Bound = { run(): Promise<{ success: true; meta: { changes: number } }> };
  const stmt = (sql: string, args: unknown[] = []) => {
    const s = {
      bind: (...a: unknown[]) => stmt(sql, a),
      first: async () => raw.prepare(sql).get(...(args as never[])) ?? null,
      all: async () => ({ results: raw.prepare(sql).all(...(args as never[])), success: true, meta: {} }),
      run: async () => ({ success: true as const, meta: { changes: Number(raw.prepare(sql).run(...(args as never[])).changes) } }),
    };
    return s;
  };
  const d1 = {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: Bound[]) => {
      raw.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
  } as unknown as D1Database;
  return { d1, raw };
}
