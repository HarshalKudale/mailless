import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardingProblem } from "../worker/forwarding";
import { bustCaches } from "../worker/cf-api";
import { setWorkersPlanSetting } from "../worker/settings";
import { parseInboxInput, type InternalInbox } from "../worker/inboxes";
import { migrate } from "../worker/schema";
import type { Env } from "../worker/env";
import { sqliteD1 } from "./helpers/d1";

const ZONE = { id: "z1", name: "example.com", account: { id: "a".repeat(32), name: "Acme" } };
const page = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result, result_info: { page: 1, total_pages: 1 } }), { status: 200 });
let cfCalls: string[];

/** A fake Cloudflare: one zone, these destination addresses, and (optionally) a subscription list. */
function fakeCloudflare(addresses: { email: string; verified: string | null }[], subscriptions: unknown[] | "forbidden" = []) {
  cfCalls = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    cfCalls.push(url.pathname);
    if (url.pathname === "/client/v4/zones") return page([ZONE]);
    if (url.pathname.endsWith("/email/routing/addresses")) return page(addresses.map((a, i) => ({ id: `d${i}`, ...a })));
    if (url.pathname.endsWith("/subscriptions")) {
      return subscriptions === "forbidden"
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 9109, message: "Unauthorized" }] }), { status: 403 })
        : page(subscriptions);
    }
    return new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: "no route" }] }), { status: 404 });
  });
}

async function env(withToken: boolean): Promise<Env> {
  const { d1 } = sqliteD1();
  await migrate(d1);
  return { DB: d1, ...(withToken ? { CF_API_TOKEN: "test-token-123456" } : {}) } as unknown as Env;
}

const on = { name: "Portfolio", mode: "server", forward_enabled: true, sender_email: "contact@example.com" };
const input = (to: string[]) => parseInboxInput({ ...on, forward_to: to });
const existing = (to: string[]) => ({ ...input(to), id: "i1" }) as unknown as InternalInbox;

beforeEach(() => bustCaches());
afterEach(() => vi.unstubAllGlobals());

describe("who forwarding can send to", () => {
  it("has nothing to check when email copies are off", async () => {
    expect(await forwardingProblem(await env(false), parseInboxInput({ name: "P", mode: "server" }))).toBeNull();
  });

  it("needs Cloudflare connected on any plan: the sender domain comes from the account", async () => {
    const free = await forwardingProblem(await env(false), input(["me@example.com"]));
    expect(free?.code).toBe("forwarding_needs_cloudflare");
    const paid = await env(false);
    await setWorkersPlanSetting(paid, "paid");
    expect((await forwardingProblem(paid, input(["me@example.com"])))?.code).toBe("forwarding_needs_cloudflare");
  });

  it("on Free, refuses an address that isn't verified and says which", async () => {
    fakeCloudflare([{ email: "me@example.com", verified: "2026-01-01" }, { email: "new@example.com", verified: null }]);
    const p = await forwardingProblem(await env(true), input(["me@example.com", "new@example.com", "never-added@example.com"]));
    expect(p).toMatchObject({ code: "unverified_recipient", missing: ["new@example.com", "never-added@example.com"] });
  });

  it("on Free, accepts addresses that are all verified", async () => {
    fakeCloudflare([{ email: "me@example.com", verified: "2026-01-01" }]);
    expect(await forwardingProblem(await env(true), input(["me@example.com"]))).toBeNull();
  });

  it("on Paid (chosen in settings), needs no verification", async () => {
    const e = await env(true);
    await setWorkersPlanSetting(e, "paid");
    expect(await forwardingProblem(e, input(["anyone@elsewhere.org"]))).toBeNull();
  });

  it("on Paid (reported by the connected account), needs no verification", async () => {
    fakeCloudflare([], [{ state: "Paid", rate_plan: { id: "workers_paid", public_name: "Workers Paid" } }]);
    expect(await forwardingProblem(await env(true), input(["anyone@elsewhere.org"]))).toBeNull();
  });

  it("assumes Free when Cloudflare can't say (no billing access), because that's the safe side", async () => {
    fakeCloudflare([{ email: "me@example.com", verified: "2026-01-01" }], "forbidden");
    const p = await forwardingProblem(await env(true), input(["other@example.com"]));
    expect(p?.code).toBe("unverified_recipient");
  });

  it("lets the dashboard override what Cloudflare reports", async () => {
    fakeCloudflare([], [{ state: "Paid", rate_plan: { id: "workers_paid", public_name: "Workers Paid" } }]);
    const e = await env(true);
    await setWorkersPlanSetting(e, "free");
    expect((await forwardingProblem(e, input(["x@example.com"])))?.code).toBe("unverified_recipient");
  });

  it("doesn't block an unrelated edit, and only checks addresses that are new", async () => {
    fakeCloudflare([]); // nothing verified at all
    const e = await env(true);
    const before = existing(["old@example.com"]);
    expect(await forwardingProblem(e, input(["old@example.com"]), before)).toBeNull(); // unchanged: no Cloudflare calls at all
    expect(cfCalls).toEqual([]);
    expect((await forwardingProblem(e, input(["old@example.com", "new@example.com"]), before))?.missing).toEqual(["new@example.com"]);
  });

  it("never blocks an inbox that already forwards when nothing about forwarding changed, even with no Cloudflare token", async () => {
    // An install upgraded from before inboxes: copies are on, and no token was ever connected. A filter edit must still save.
    fakeCloudflare([]);
    const e = await env(false);
    expect(await forwardingProblem(e, input(["old@example.com"]), existing(["old@example.com"]))).toBeNull();
    expect(cfCalls).toEqual([]);
    // ...but changing who gets copies now needs Cloudflare.
    expect((await forwardingProblem(e, input(["other@example.com"]), existing(["old@example.com"])))?.code).toBe("forwarding_needs_cloudflare");
  });
});
