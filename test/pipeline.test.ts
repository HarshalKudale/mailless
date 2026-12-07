import { describe, expect, it, vi } from "vitest";
import { migrate } from "../worker/schema";
import { canForward, deliverSubmission, forwardSubmission, recordMessage, storeSubmission, type SubmissionMeta } from "../worker/pipeline";
import { parseInboxInput, rowToInbox, type InboxRow } from "../worker/inboxes";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

const meta: SubmissionMeta = { visitorHash: null, country: "DE", origin: "https://example.com", userAgent: "t", authVia: "origin", startedAt: Date.now() };

async function setup(overrides: Record<string, unknown> = {}, send?: (m: unknown) => Promise<{ messageId: string }>) {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const input = parseInboxInput({ name: "Portfolio", mode: "browser", allowed_origins: ["https://example.com"], ...overrides });
  raw.prepare(
    `INSERT INTO mappings (id, slug, name, mode, sender_email, sender_name, sender_domain, receiver_email, subject_template, reply_to_field, forward_enabled, forward_to,
       allowed_origins, filters, verified_at, created_at, updated_at)
     VALUES ('i1', 's', ?, ?, ?, '', '', '', ?, ?, ?, ?, ?, '{}', 0, 1, 1)`,
  ).run(input.name, input.mode, input.sender_email, input.subject_template, input.reply_to_field, input.forward_enabled ? 1 : 0, JSON.stringify(input.forward_to), JSON.stringify(input.allowed_origins));
  const inbox = rowToInbox(raw.prepare("SELECT * FROM mappings WHERE id = 'i1'").get() as unknown as InboxRow);
  const sent: unknown[] = [];
  const EMAIL = { send: vi.fn(send ?? (async (m: unknown) => { sent.push(m); return { messageId: "cf-123" }; })) };
  const env = { DB: d1, EMAIL } as unknown as Env;
  return { env, raw, inbox, sent, EMAIL };
}

const msg = (raw: Awaited<ReturnType<typeof setup>>["raw"], id: string) => raw.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, unknown>;
const fields: [string, string][] = [["name", "Ada"], ["email", "ada@example.com"], ["message", "Hello"]];

describe("an inbox with no email", () => {
  it("stores the message, unread, and never touches the email binding", async () => {
    const { env, raw, inbox, EMAIL } = await setup();
    expect(canForward(inbox)).toBe(false);
    const out = await deliverSubmission(env, inbox, fields, meta);
    expect(out.forward).toBeNull();
    expect(EMAIL.send).not.toHaveBeenCalled();
    expect(msg(raw, out.recordId)).toMatchObject({ status: "received", read_at: null, forward_status: null, reply_to: "ada@example.com" });
  });
});

describe("forwarding", () => {
  const on = { forward_enabled: true, forward_to: ["me@example.com", "you@example.com"], sender_email: "contact@example.com" };

  it("sends one email to every address and records it on the message", async () => {
    const { env, raw, inbox, sent } = await setup(on);
    expect(canForward(inbox)).toBe(true);
    const out = await deliverSubmission(env, inbox, fields, meta);
    expect(out.forward).toMatchObject({ status: "sent", to: ["me@example.com", "you@example.com"] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ["me@example.com", "you@example.com"], from: { email: "contact@example.com" }, replyTo: "ada@example.com" });
    expect(msg(raw, out.recordId)).toMatchObject({ status: "received", forward_status: "sent", email_id: "cf-123", forward_from: "contact@example.com" });
  });

  it("keeps the message when the send fails, and says why", async () => {
    const { env, raw, inbox } = await setup(on, async () => { throw Object.assign(new Error("not verified"), { code: "E_RECIPIENT_PLAN_RESTRICTED" }); });
    const out = await deliverSubmission(env, inbox, fields, meta);
    expect(out.forward).toMatchObject({ status: "failed", error: { code: "E_RECIPIENT_PLAN_RESTRICTED" } });
    expect(msg(raw, out.recordId)).toMatchObject({ status: "received", forward_status: "failed", forward_error_code: "E_RECIPIENT_PLAN_RESTRICTED", forward_error_message: "not verified" });
  });

  it("can be tried again later and then clears the earlier error", async () => {
    let fail = true;
    const { env, raw, inbox } = await setup(on, async () => { if (fail) throw Object.assign(new Error("x"), { code: "E_RATE_LIMIT_EXCEEDED" }); return { messageId: "cf-9" }; });
    const stored = await storeSubmission(env, inbox, fields, meta);
    expect((await forwardSubmission(env, inbox, stored.id, stored.composed)).status).toBe("failed");
    fail = false;
    expect((await forwardSubmission(env, inbox, stored.id, stored.composed)).status).toBe("sent");
    expect(msg(raw, stored.id)).toMatchObject({ forward_status: "sent", forward_error_code: null, email_id: "cf-9" });
  });

  it("is off when switched off, even though the addresses are remembered", async () => {
    const { inbox } = await setup({ ...on, forward_enabled: false });
    expect(inbox.forward_to).toEqual(["me@example.com", "you@example.com"]);
    expect(canForward(inbox)).toBe(false);
  });
});

describe("spam", () => {
  it("goes to Spam without being unread or forwarded", async () => {
    const { env, raw, inbox } = await setup({ forward_enabled: true, forward_to: ["me@example.com"], sender_email: "c@example.com" });
    const id = await recordMessage(env, { inbox, status: "honeypot", fields, meta, error: { code: "honeypot", message: "Honeypot field was filled" } });
    expect(msg(raw, id)).toMatchObject({ status: "honeypot", forward_status: null, error_code: "honeypot", subject: "[Portfolio] New message from Ada" });
  });
});
