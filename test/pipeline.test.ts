import { describe, expect, it, vi } from "vitest";
import { migrate } from "../worker/schema";
import { acceptMessage, recordMessage, type SubmissionMeta } from "../worker/pipeline";
import { canForward } from "../worker/relays";
import { jsonRequest } from "../worker/stored";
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
const job = (raw: Awaited<ReturnType<typeof setup>>["raw"], id: string) => raw.prepare("SELECT * FROM relay_jobs WHERE message_id = ?").get(id) as Record<string, unknown> | undefined;
const fields: [string, string][] = [["name", "Ada"], ["email", "ada@example.com"], ["message", "Hello"]];
const deliver = async (env: Env, inbox: Awaited<ReturnType<typeof setup>>["inbox"]) => {
  const accepted = await acceptMessage(env, inbox, jsonRequest(fields), meta, "https://mail.example");
  return { id: accepted.id, view: accepted.view, results: await accepted.relay() };
};

describe("an inbox with no email", () => {
  it("stores the request as it arrived, unread, and never touches the email binding", async () => {
    const { env, raw, inbox, EMAIL } = await setup();
    expect(canForward({} as Env, inbox)).toBe(false);
    const out = await deliver(env, inbox);
    expect(out.results).toEqual([]);
    expect(EMAIL.send).not.toHaveBeenCalled();
    expect(msg(raw, out.id)).toMatchObject({ status: "received", read_at: null, body: '{"name":"Ada","email":"ada@example.com","message":"Hello"}', body_gz: 0, subject: "", payload: "[]" });
    expect(out.view.reply_to).toBe("ada@example.com");
  });
});

describe("the email relay", () => {
  const on = { forward_enabled: true, forward_to: ["me@example.com", "you@example.com"], sender_email: "contact@example.com" };

  it("sends one email to every address and records it on the job", async () => {
    const { env, raw, inbox, sent } = await setup(on);
    expect(canForward({} as Env, inbox)).toBe(true);
    const out = await deliver(env, inbox);
    expect(out.results).toMatchObject([{ type: "email", success: true }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ["me@example.com", "you@example.com"], from: { email: "contact@example.com" }, replyTo: "ada@example.com" });
    expect(job(raw, out.id)).toMatchObject({ state: "sent", attempts: 1, next_attempt_at: null, name: "me@example.com, you@example.com" });
    expect(msg(raw, out.id).email_id).toBe("cf-123");
  });

  it("keeps the message when the send fails, says why, and schedules a retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env, raw, inbox, EMAIL } = await setup(on, async () => { throw Object.assign(new Error("not verified"), { code: "E_RECIPIENT_PLAN_RESTRICTED" }); });
    const out = await deliver(env, inbox);
    expect(out.results).toMatchObject([{ success: false, error_code: "E_RECIPIENT_PLAN_RESTRICTED" }]);
    expect(EMAIL.send).toHaveBeenCalledTimes(2); // the first try and the immediate retry
    expect(msg(raw, out.id).status).toBe("received");
    expect(job(raw, out.id)).toMatchObject({ state: "failed", attempts: 2, error_code: "E_RECIPIENT_PLAN_RESTRICTED", error: "not verified" });
    expect(job(raw, out.id)!.next_attempt_at).toBeGreaterThan(Date.now());
    vi.restoreAllMocks();
  });

  it("is off when switched off, even though the addresses are remembered", async () => {
    const { inbox } = await setup({ ...on, forward_enabled: false });
    expect(inbox.forward_to).toEqual(["me@example.com", "you@example.com"]);
    expect(canForward({} as Env, inbox)).toBe(false);
  });
});

describe("spam", () => {
  it("goes to Spam without being unread or relayed", async () => {
    const { env, raw, inbox } = await setup({ forward_enabled: true, forward_to: ["me@example.com"], sender_email: "c@example.com" });
    const id = await recordMessage(env, { inbox, status: "honeypot", received: jsonRequest(fields), meta, error: { code: "honeypot", message: "Honeypot field was filled" } });
    expect(msg(raw, id)).toMatchObject({ status: "honeypot", forward_status: null, error_code: "honeypot" });
    expect(job(raw, id)).toBeUndefined();
  });
});
