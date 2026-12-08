import { describe, expect, it } from "vitest";
import { localPath } from "../shared/local-path";

describe("where a redirect may go", () => {
  it("a page of this site", () => {
    for (const ok of ["/", "/mail", "/mail/inbox/a-b?folder=all&q=x%20y#top"]) expect(localPath(ok)).toBe(ok);
  });

  it("never another one", () => {
    for (const bad of ["", "mail", "//evil.example", "https://evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", " /mail", `/${"x".repeat(600)}`, null, undefined]) expect(localPath(bad), String(bad)).toBeNull();
  });
});
