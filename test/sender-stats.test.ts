import { describe, expect, it } from "vitest";
import { addressStats, domainStats } from "../worker/sender-stats";
import { migrate } from "../worker/schema";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

const NOW = Date.now();
const DAY = 86_400_000;

/** Two accounts' inboxes, and emails that went out through them as relay jobs, plus one from before jobs. */
async function database() {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const inbox = raw.prepare(
    `INSERT INTO mappings (id, slug, name, mode, sender_email, sender_domain, forward_provider, forward_enabled, forward_to, user_id, receiver_email, verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 'server', ?, ?, ?, ?, ?, ?, '', 1, 1, 1)`,
  );
  inbox.run("a1", "a1", "Portfolio", "contact@example.com", "example.com", "cloudflare", 1, '["me@gmail.com","a_b@gmail.com"]', "alice");
  inbox.run("a2", "a2", "Shop", "shop@Example.com", "example.com", "cloudflare", 0, '["me@gmail.com"]', "alice");
  inbox.run("a3", "a3", "Other", "x@other.org", "other.org", "cloudflare", 1, '["me@gmail.com"]', "alice");
  inbox.run("a4", "a4", "Resend one", "x@example.com", "example.com", "resend", 1, '["me@gmail.com"]', "alice");
  inbox.run("b1", "b1", "Bob's", "hi@example.com", "example.com", "cloudflare", 1, '["me@gmail.com"]', "bob");
  const msg = raw.prepare("INSERT INTO messages (id, mapping_id, status, forward_status, forward_to, forward_error_code, forward_error_message, subject, created_at) VALUES (?, ?, 'received', ?, ?, ?, ?, '', ?)");
  const job = raw.prepare("INSERT INTO relay_jobs (message_id, relay_id, type, name, state, error_code, error, updated_at) VALUES (?, 'email', 'email', ?, ?, ?, ?, 1)");
  const sent = (id: string, inboxId: string, names: string, state: string, at: number, code: string | null = null, error: string | null = null) => {
    msg.run(id, inboxId, null, "[]", null, null, at);
    job.run(id, names, state, code, error);
  };
  sent("1", "a1", "me@gmail.com", "sent", NOW - DAY);
  sent("2", "a1", "me@gmail.com, a_b@gmail.com", "sent", NOW - 40 * DAY);
  sent("3", "a1", "me@gmail.com", "failed", NOW - 2 * DAY, "E_RECIPIENT_PLAN_RESTRICTED", "me@gmail.com isn't verified");
  sent("4", "a2", "me@gmail.com", "sent", NOW - 3 * DAY);
  sent("5", "a1", "me@gmail.com", "pending", NOW - 1000);
  sent("6", "a3", "me@gmail.com", "sent", NOW - 5 * DAY);
  sent("7", "a4", "me@gmail.com", "sent", NOW - 5 * DAY);
  sent("8", "b1", "me@gmail.com", "sent", NOW - 5 * DAY);
  msg.run("9", "a1", "sent", '["me@gmail.com"]', null, null, NOW - 60 * DAY); // before relay jobs
  return d1;
}

const as = (DB: D1Database, TENANT?: string) => ({ DB, ...(TENANT ? { TENANT } : {}) }) as unknown as Env;

describe("what a domain has done", () => {
  it("counts the emails sent from the inboxes that use it, and says which they are", async () => {
    const s = await domainStats(as(await database(), "alice"), "cloudflare", "Example.com");
    expect(s).toMatchObject({ sent: 4, failed: 1, sent_30d: 2, last_sent_at: NOW - DAY });
    expect(s.inboxes.map((i) => [i.name, i.forwarding, i.sent, i.failed])).toEqual([["Portfolio", true, 3, 1], ["Shop", false, 1, 0]]);
    expect(s.last_failure).toEqual({ at: NOW - 2 * DAY, code: "E_RECIPIENT_PLAN_RESTRICTED", message: "me@gmail.com isn't verified" });
  });

  it("is zero for a domain nothing sends from, and doesn't count another provider's inboxes", async () => {
    const s = await domainStats(as(await database(), "alice"), "cloudflare", "unused.com");
    expect(s).toEqual({ sent: 0, failed: 0, sent_30d: 0, last_sent_at: null, last_failure: null, inboxes: [] });
  });

  it("stays inside the account, and without accounts reads everything", async () => {
    const d1 = await database();
    expect((await domainStats(as(d1, "bob"), "cloudflare", "example.com")).inboxes.map((i) => i.name)).toEqual(["Bob's"]);
    expect((await domainStats(as(d1, "bob"), "cloudflare", "example.com")).sent).toBe(1);
    expect((await domainStats(as(d1, "nobody"), "cloudflare", "example.com")).inboxes).toEqual([]);
    expect((await domainStats(as(d1), "cloudflare", "example.com")).inboxes.map((i) => i.name).sort()).toEqual(["Bob's", "Portfolio", "Shop"]);
  });
});

describe("what an address has received", () => {
  it("counts the emails that went to it by any provider, including ones with several recipients and from before jobs", async () => {
    const s = await addressStats(as(await database(), "alice"), "ME@gmail.com");
    expect(s).toMatchObject({ sent: 6, failed: 1 });
    expect(s.inboxes.map((i) => [i.name, i.sent, i.failed])).toEqual([["Other", 1, 0], ["Portfolio", 3, 1], ["Resend one", 1, 0], ["Shop", 1, 0]]);
  });

  it("treats an underscore as part of the address, not as any character", async () => {
    const s = await addressStats(as(await database(), "alice"), "a_b@gmail.com");
    expect(s.sent).toBe(1);
    expect(s.inboxes.map((i) => i.name)).toEqual(["Portfolio"]);
    expect((await addressStats(as(await database(), "alice"), "axb@gmail.com")).inboxes).toEqual([]);
  });

  it("stays inside the account", async () => {
    const s = await addressStats(as(await database(), "bob"), "me@gmail.com");
    expect(s.inboxes.map((i) => i.name)).toEqual(["Bob's"]);
    expect(s.sent).toBe(1);
  });
});
