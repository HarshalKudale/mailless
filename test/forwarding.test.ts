import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardingProblem } from "../worker/forwarding";
import { bustResendCache } from "../worker/resend-api";
import { addDomain, sendTest } from "../worker/sender-setup";
import { parseInboxInput, type InternalInbox } from "../worker/inboxes";
import { migrate } from "../worker/schema";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

/** DNS answers nothing, and anything else is refused: forwarding checks must never reach for a provider's API. */
let fetched: string[];
beforeEach(() => {
  bustResendCache();
  fetched = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    fetched.push(new URL(String(input)).host);
    return Response.json({ Status: 0 });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function env(): Promise<Env> {
  const { d1 } = sqliteD1();
  await migrate(d1);
  return { DB: d1, EMAIL: { send: async () => ({ messageId: "m" }) } } as unknown as Env;
}

/** A domain and an address that have each had a test delivered. */
async function ready(e: Env, domain = "example.com", to = "me@example.com") {
  await addDomain(e, domain);
  await sendTest(e, "cloudflare", domain, to);
}

const on = { name: "Portfolio", mode: "server", forward_enabled: true, sender_email: "contact@example.com" };
const input = (to: string[], sender = "contact@example.com") => parseInboxInput({ ...on, sender_email: sender, forward_to: to });
const existing = (to: string[]) => ({ ...input(to), id: "i1" }) as unknown as InternalInbox;

describe("what forwarding needs from the Cloudflare Worker", () => {
  it("has nothing to check when email copies are off", async () => {
    expect(await forwardingProblem(await env(), parseInboxInput({ name: "P", mode: "server" }))).toBeNull();
  });

  it("needs a domain to send from, and says where to add one", async () => {
    const p = await forwardingProblem(await env(), input(["me@example.com"]));
    expect(p?.code).toBe("forwarding_needs_cloudflare");
    expect(p?.message).toMatch(/Account settings → Email providers/);
  });

  it("only sends from a domain that has had a test delivered", async () => {
    const e = await env();
    await addDomain(e, "example.com"); // written down, not tested
    expect(await forwardingProblem(e, input(["me@example.com"]))).toMatchObject({ code: "sender_untested", field: "sender_email" });
    await sendTest(e, "cloudflare", "example.com", "me@example.com");
    expect(await forwardingProblem(e, input(["me@example.com"]))).toBeNull();
    // A tested domain doesn't make another one usable.
    expect(await forwardingProblem(e, input(["me@example.com"], "contact@other.org"))).toMatchObject({ code: "sender_untested" });
  });

  it("only sends to addresses that have had a test delivered, and says which have not", async () => {
    const e = await env();
    await ready(e);
    const p = await forwardingProblem(e, input(["me@example.com", "new@example.com", "never-added@example.com"]));
    expect(p).toMatchObject({ code: "recipient_untested", field: "forward_to", missing: ["new@example.com", "never-added@example.com"] });
  });

  it("only checks addresses that are new, so an unrelated edit is never blocked", async () => {
    const e = await env();
    await ready(e);
    const before = existing(["me@example.com"]);
    expect(await forwardingProblem(e, input(["me@example.com"]), before)).toBeNull();
    expect((await forwardingProblem(e, input(["me@example.com", "new@example.com"]), before))?.missing).toEqual(["new@example.com"]);
  });

  it("never looks anything up: what is tested is already known", async () => {
    const e = await env();
    await ready(e);
    fetched = [];
    await forwardingProblem(e, input(["me@example.com"]));
    expect(fetched).toEqual([]);
  });

  it("never blocks an inbox that already forwards when nothing about forwarding changed, even with no domain listed", async () => {
    // An edit to a filter must still save. Changing who gets copies needs somewhere to send from.
    const e = await env();
    expect(await forwardingProblem(e, input(["old@example.com"]), existing(["old@example.com"]))).toBeNull();
    expect((await forwardingProblem(e, input(["other@example.com"]), existing(["old@example.com"])))?.code).toBe("forwarding_needs_cloudflare");
  });
});
