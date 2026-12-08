import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { githubView, sourceOf, toData, type Fields } from "../shared/message-view";
import { displaySubject, snippetOf } from "../src/lib/message";
import type { MessageRecord } from "../shared/types";
import { previewOf } from "../worker/storage";
import { viewRow, type SourceRow } from "../worker/view";
import { getInboxById } from "../worker/inboxes";
import { ingest } from "../worker/routes/ingest";
import { migrate } from "../worker/schema";
import { seal } from "../worker/secret-box";
import type { Env } from "../worker/env";
import { DEFAULT_SUBJECT } from "../worker/inboxes";
import { sqliteD1 } from "./helpers/d1";

const nested = (o: Record<string, unknown>): Fields => Object.entries(o).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v, null, 2)]);
const repository = { id: 1, full_name: "octo/app", html_url: "https://github.com/octo/app" };
const sender = { login: "octocat", id: 2 };
const issue = { html_url: "https://github.com/octo/app/issues/12", number: 12, title: "Crash on start", state: "open", labels: [{ name: "bug" }], body: "It fails.\nEvery time." };
const opened = nested({ action: "opened", issue, repository, sender });
const msg = (payload: Fields, extra: Partial<MessageRecord> = {}) => ({ payload, subject: "", inbox_kind: "webhook", auth_via: "signature", ...extra }) as MessageRecord;

describe("what a message is", () => {
  it("tells a person's message, a GitHub event, structured data and plain fields apart", () => {
    expect(sourceOf(msg([["message", '{"a":1}']], { auth_via: "origin", inbox_kind: "generic" }))).toBe("form");
    expect(sourceOf(msg(opened, { event: "github:issues" }))).toBe("github");
    // Anyone can fake GitHub's headers on a public form.
    expect(sourceOf(msg(opened, { auth_via: "origin", event: "github:issues", user_agent: "GitHub-Hookshot/abc" }))).toBe("form");
    expect(sourceOf(msg(opened, { user_agent: "GitHub-Hookshot/abc" }))).toBe("github");
    expect(sourceOf(msg(nested({ run: { id: 1 } })))).toBe("data");
    expect(sourceOf(msg([["title", "Nightly"], ["message", "All passed"]]))).toBe("text");
    expect(sourceOf(msg([["note", '{"a":1}']], { content_type: "form" }))).toBe("text"); // typed into a form post
    expect(sourceOf(msg([["report", '{\n  "a": "trunc\n… [cut: 9 more characters not stored]']]))).toBe("text");
  });

  it("puts the structure back", () => {
    expect(toData(opened).find(([k]) => k === "issue")![1]).toMatchObject({ number: 12 });
  });
});

describe("GitHub events", () => {
  it("names an issue and shows what was written", () => {
    expect(githubView({ payload: opened, event: "github:issues" })).toMatchObject({
      title: "Issue opened: #12 Crash on start", actor: "octocat", repo: "octo/app", url: issue.html_url, body: issue.body,
      facts: [["Repository", "octo/app"], ["Event", "issues"], ["State", "open"], ["Labels", "bug"]],
    });
  });

  it("works out the event for messages stored without the header", () => {
    expect(githubView({ payload: nested({ zen: "Keep it simple.", hook_id: "1", repository, sender }) }).title).toBe("Webhook connected: octo/app");
    const push = githubView({ payload: nested({ ref: "refs/heads/main", commits: [{ message: "Fix\n\ndetails" }, { message: "Docs" }], compare: "https://github.com/octo/app/compare/a...b", repository }) });
    expect(push).toMatchObject({ title: "2 commits pushed to main", body: "• Fix\n• Docs", url: "https://github.com/octo/app/compare/a...b" });
    expect(githubView({ payload: [["payload", JSON.stringify({ action: "opened", issue, repository })]] }).title).toBe("Issue opened: #12 Crash on start");
  });

  it("only offers links to github.com", () => {
    expect(githubView({ payload: nested({ action: "opened", issue: { ...issue, html_url: "https://evil.example/x" } }), event: "github:issues" }).url).toBe("");
  });

  it("still says something useful from a long message's list preview", async () => {
    const long = nested({ action: "opened", issue: { ...issue, body: "word ".repeat(2000) }, repository, sender });
    const preview = previewOf(long);
    const m = msg(preview, { event: "github:issues", subject: "New message" });
    expect(snippetOf(m)).toMatch(/word word/);
    expect(displaySubject(m)).toContain("Crash on start");
  });

  it("is given a subject when it arrives, with the type recorded", async () => {
    const { d1, raw } = sqliteD1();
    await migrate(d1);
    const env = { DB: d1 } as unknown as Env;
    const secret = "github-signing-secret-value";
    raw.prepare(`INSERT INTO mappings (id, slug, name, mode, kind, sender_email, sender_domain, receiver_email, signing_scheme, signing_secret, subject_template, verified_at, created_at, updated_at)
      VALUES ('I', 'slug', 'Issues', 'server', 'webhook', '', '', '', 'github', ?, ?, 0, 1, 1)`).run(await seal(env, secret, "signing:I"), DEFAULT_SUBJECT);
    const body = new URLSearchParams({ payload: JSON.stringify({ action: "opened", issue, repository, sender }) }).toString();
    const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException() {} } as unknown as ExecutionContext;
    const res = await ingest.request("/send/slug", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-github-event": "issues", "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` }, body }, env, ctx);
    expect(res.status).toBe(200);
    const row = raw.prepare("SELECT * FROM messages").get() as unknown as SourceRow;
    // Stored as it was sent (still form-encoded); the subject and type are worked out when it is read.
    expect([row.body, row.subject, row.content_type]).toEqual([body, "", null]);
    const inbox = (await getInboxById(env, "I"))!;
    expect(await viewRow({} as never, row, inbox)).toMatchObject({ subject: "[Issues] Issue opened: #12 Crash on start", content_type: "json", event: "github:issues" });
  });
});

describe("list rows", () => {
  it("never shows a blob of JSON", () => {
    expect(snippetOf(msg(nested({ status: "ok", body: { a: 1 } })))).toBe("status: ok · body {…}");
  });
});
