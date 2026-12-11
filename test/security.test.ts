import { describe, expect, it } from "vitest";
import { isEmail } from "../worker/filters";
import { normalizeOrigin, originAllowed } from "../worker/origins";
import { cleanLine, cleanText, parsePayload, PayloadError } from "../worker/payload";
import { composeSubmission, escapeHtml, renderSubject } from "../worker/mail";
import type { Inbox } from "../shared/types";

describe("origins", () => {
  it("normalises and rejects wildcards-for-everything", () => {
    expect(normalizeOrigin("https://Example.com/path?x=1")).toBe("https://example.com");
    expect(normalizeOrigin("*")).toBeNull();
    expect(normalizeOrigin("null")).toBeNull();
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("https://*.example.com")).toBe("https://*.example.com");
    expect(normalizeOrigin("https://*.com")).toBeNull();
  });
  it("matches exact and subdomain wildcards only", () => {
    const allowed = ["https://example.com", "https://*.shop.example.com"];
    expect(originAllowed("https://example.com", allowed)).toBe(true);
    expect(originAllowed("http://example.com", allowed)).toBe(false);
    expect(originAllowed("https://example.com.evil.com", allowed)).toBe(false);
    expect(originAllowed("https://a.shop.example.com", allowed)).toBe(true);
    expect(originAllowed("https://shop.example.com", allowed)).toBe(false);
    expect(originAllowed("https://evilshop.example.com", allowed)).toBe(false);
    expect(originAllowed("not a url", allowed)).toBe(false);
  });
});

describe("sanitising", () => {
  it("strips control + bidi chars and CRLF in single-line values", () => {
    expect(cleanLine("Hi\r\nBcc: a@b.c‮evil")).toBe("Hi Bcc: a@b.cevil");
    expect(cleanText("a\u0000b\r\nc")).toBe("ab\nc");
  });
  it("escapes html", () => {
    expect(escapeHtml(`<img src=x onerror="a">&'`)).toBe("&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;");
  });
  it("validates email addresses strictly", () => {
    expect(isEmail("a@b.co")).toBe(true);
    for (const bad of ["a@b", "a b@c.de", "a@@b.co", "a@b..co", "<a@b.co>", "a@b.co\nBcc: x@y.z", ""]) expect(isEmail(bad)).toBe(false);
  });
});

describe("payload parsing", () => {
  const post = (body: string, type: string) => new Request("https://x/v1/send/a", { method: "POST", body, headers: { "content-type": type } });
  it("parses json, drops hostile keys, flattens values", async () => {
    const p = await parsePayload(post(JSON.stringify({ name: "A", "bad key!": "x", tags: ["a", "b"], n: 3, nested: { a: 1 } }), "application/json"));
    expect(Object.fromEntries(p.fields)).toEqual({ name: "A", tags: "a, b", n: "3", nested: '{\n  "a": 1\n}' });
  });
  it("is not vulnerable to __proto__ keys", async () => {
    const p = await parsePayload(post('{"__proto__":{"polluted":true},"a":"1"}', "application/json"));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(p.fields.map(([k]) => k)).toContain("a");
  });
  it("parses urlencoded forms and joins repeats", async () => {
    const p = await parsePayload(post("a=1&a=2&b=x", "application/x-www-form-urlencoded"));
    expect(Object.fromEntries(p.fields)).toEqual({ a: "1, 2", b: "x" });
  });
  it("rejects oversize, bad json and wrong content types", async () => {
    await expect(parsePayload(post("x".repeat(70_000), "application/json"))).rejects.toMatchObject({ status: 413 });
    await expect(parsePayload(post("{nope", "application/json"))).rejects.toBeInstanceOf(PayloadError);
    await expect(parsePayload(post("<a/>", "application/xml"))).rejects.toMatchObject({ status: 415 });
    await expect(parsePayload(post("[1]", "application/json"))).rejects.toMatchObject({ status: 400 });
  });
});

describe("mail composition", () => {
  const inbox = { name: "Contact", subject_template: "[{{mapping}}] From {{name}}", reply_to_field: "email" } as Inbox;
  it("keeps the subject on one line", () => {
    expect(renderSubject("Hi {{name}}", "M", [["name", "Eve\r\nBcc: x@y.z"]])).not.toMatch(/[\r\n]/);
  });
  it("falls back when template placeholders are empty", () => {
    expect(renderSubject("[{{mapping}}] New message from {{name}}", "Site", [])).toBe("[Site] New message from".replace(/\s+from$/, ""));
  });
  it("fills {{inbox}}, and still {{mapping}} in templates saved before the rename", () => {
    expect(renderSubject("[{{inbox}}] {{name}}", "Site", [["name", "Ada"]])).toBe("[Site] Ada");
    expect(renderSubject("[{{mapping}}] {{name}}", "Site", [["name", "Ada"]])).toBe("[Site] Ada");
  });
  it("escapes values in html and sets reply-to only for valid emails", () => {
    const ok = composeSubmission(inbox, [["name", "<script>x</script>"], ["email", "a@b.co"]], { recordId: "r", origin: null, country: null, at: 0 });
    expect(ok.html).not.toContain("<script>");
    expect(ok.replyTo).toBe("a@b.co");
    const bad = composeSubmission(inbox, [["email", "a@b.co\nBcc: x@y.z"]], { recordId: "r", origin: null, country: null, at: 0 });
    expect(bad.replyTo).toBeNull();
  });
});

