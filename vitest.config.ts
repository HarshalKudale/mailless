import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // wrangler.jsonc loads `*.sql` as text for the Worker; do the same here so the real migrations run in tests.
  plugins: [{ name: "sql-as-text", enforce: "pre", load: (id) => (id.endsWith(".sql") ? `export default ${JSON.stringify(readFileSync(id.split("?")[0], "utf8"))};` : null) }],
  resolve: { alias: { "@shared": fileURLToPath(new URL("./shared", import.meta.url)) } },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
