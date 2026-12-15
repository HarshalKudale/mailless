import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardingProblem } from "../worker/forwarding";
import { bustCaches } from "../worker/cf-api";
import { addDomain } from "../worker/sender-setup";
import { parseInboxInput, type InternalInbox } from "../worker/inboxes";
import { migrate } from "../worker/schema";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

/** DNS answers nothing, and anything else is refused: forwarding checks must never reach for Cloudflare's API. */
let fetched: string[];
beforeEach(() => {
  bustCaches();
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
  return { DB: d1 } as unknown as Env;
}

const on = { name: "Portfolio", mode: "server", forward_enabled: true, sender_email: "contact@example.com" };
const input = (to: string[]) => parseInboxInput({ ...on, forward_to: to });
const existing = (to: string[]) => ({ ...input(to), id: "i1" }) as unknown as InternalInbox;

describe("what forwarding needs from the Cloudflare Worker", () => {
  it("has nothing to check when email copies are off", async () => {
    expect(await forwardingProblem(await env(), parseInboxInput({ name: "P", mode: "server" }))).toBeNull();
  });

  it("needs a domain to send from, and says where to add one", async () => {
    const p = await forwardingProblem(await env(), input(["me@example.com"]));
    expect(p?.code).toBe("forwarding_needs_cloudflare");
    expect(p?.message).toMatch(/Account settings → Cloudflare Worker/);
  });

  it("is satisfied by a domain written down, whatever its DNS says", async () => {
    const e = await env();
    await addDomain(e, "example.com"); // DNS found nothing
    expect(await forwardingProblem(e, input(["me@example.com"]))).toBeNull();
  });

  it("never checks the addresses: Cloudflare says so on the send, and the failed copy shows it", async () => {
    const e = await env();
    await addDomain(e, "example.com");
    fetched = [];
    expect(await forwardingProblem(e, input(["anyone@elsewhere.org", "not-verified@gmail.com"]))).toBeNull();
    expect(fetched).toEqual([]); // not even a lookup
  });

  it("never blocks an inbox that already forwards when nothing about forwarding changed, even with no domain listed", async () => {
    // An edit to a filter must still save. Changing who gets copies needs somewhere to send from.
    const e = await env();
    expect(await forwardingProblem(e, input(["old@example.com"]), existing(["old@example.com"]))).toBeNull();
    expect((await forwardingProblem(e, input(["other@example.com"]), existing(["old@example.com"])))?.code).toBe("forwarding_needs_cloudflare");
  });
});
