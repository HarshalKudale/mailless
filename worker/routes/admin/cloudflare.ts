// The domains and addresses email is sent from and to (see sender-setup.ts), and, with accounts, the linked Cloudflare.

import { Hono } from "hono";
import type { Env } from "../../env";
import type { DestinationAddress } from "../../../shared/types";
import { ownedBy } from "../../inboxes";
import { isEmail } from "../../filters";
import * as cfApi from "../../cf-api";
import * as setup from "../../sender-setup";
import { hit } from "../../ratelimit";
import { err, cfError } from "./shared";

export const cloudflare = new Hono<{ Bindings: Env }>();

const failure = (c: Parameters<typeof err>[0], e: unknown) =>
  e instanceof setup.SetupError ? err(c, e.status, e.code, e.message, e.field) : cfError(c, e);

/** What is written down under Account settings, and what the linked account adds to it. */
cloudflare.get("/cloudflare/domains", async (c) => {
  const mode = setup.workerMode(c.env) ? "worker" : "oauth";
  try {
    return c.json({ ok: true, mode, configured: await setup.cloudflareConfigured(c.env), ...(await setup.listDomains(c.env)) });
  } catch (e) {
    return failure(c, e);
  }
});

/** Writes a domain down and looks at its DNS. A domain whose records aren't there yet is still added: it is shown as waiting. */
cloudflare.post("/cloudflare/domains", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { domain?: unknown } | null;
  try {
    return c.json({ ok: true, domain: await setup.addDomain(c.env, typeof body?.domain === "string" ? body.domain : "") });
  } catch (e) {
    return failure(c, e);
  }
});

cloudflare.post("/cloudflare/domains/:name/check", async (c) => {
  try {
    return c.json({ ok: true, domain: await setup.recheckDomain(c.env, c.req.param("name")) });
  } catch (e) {
    return failure(c, e);
  }
});

/** Tests send real email, so they are rationed. */
async function tooManyTests(c: Parameters<typeof err>[0] & { env: Env }) {
  const { count } = await hit(c.env, `relaytest:${c.env.TENANT ?? "own"}`, 60, 6);
  return count > 6 ? err(c, 429, "too_many_tests", "That's a lot of test emails. Wait a minute, then try again.") : null;
}

/** Sends a test from this domain to an address, and says what happened. A failed test is an answer, not an error. */
cloudflare.post("/cloudflare/domains/:name/test", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
  try {
    return (await tooManyTests(c)) ?? c.json({ ok: true, ...(await setup.testDomain(c.env, c.req.param("name"), typeof body?.email === "string" ? body.email : "")) });
  } catch (e) {
    return failure(c, e);
  }
});

cloudflare.post("/cloudflare/destinations/:id/test", async (c) => {
  try {
    return (await tooManyTests(c)) ?? c.json({ ok: true, ...(await setup.testAddressDelivery(c.env, decodeURIComponent(c.req.param("id")))) });
  } catch (e) {
    return failure(c, e);
  }
});

cloudflare.delete("/cloudflare/domains/:name", async (c) => {
  await setup.removeDomain(c.env, c.req.param("name"));
  return c.json({ ok: true });
});

cloudflare.get("/cloudflare/destinations", async (c) => {
  try {
    const list = await setup.listAddresses(c.env);
    const mine = ownedBy(c.env);
    const used = (await c.env.DB.prepare(`SELECT forward_to, forward_enabled, name FROM mappings WHERE ${mine.sql}`).bind(...mine.args).all<{ forward_to: string; forward_enabled: number; name: string }>()).results;
    const forwardsTo = (u: { forward_to: string }, email: string) => {
      try { return (JSON.parse(u.forward_to) as string[]).includes(email); } catch { return false; }
    };
    const addresses: DestinationAddress[] = list.map((a) => ({ ...a, used_by: used.filter((u) => u.forward_enabled && forwardsTo(u, a.email)).map((u) => u.name) }));
    return c.json({ ok: true, configured: await setup.cloudflareConfigured(c.env), addresses });
  } catch (e) {
    return failure(c, e);
  }
});

/** Writes an address down. Nothing is asked of Cloudflare: if it isn't allowed to receive, the send says so. */
cloudflare.post("/cloudflare/destinations", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!isEmail(email)) return err(c, 400, "invalid_email", "Enter a valid email address", "email");
  try {
    return c.json({ ok: true, address: { ...(await setup.addAddress(c.env, email)), used_by: [] } });
  } catch (e) {
    return failure(c, e);
  }
});

cloudflare.delete("/cloudflare/destinations/:id", async (c) => {
  await setup.removeAddress(c.env, decodeURIComponent(c.req.param("id")));
  return c.json({ ok: true });
});

// ---- the linked account (accounts only) ----

cloudflare.get("/cloudflare/accounts", async (c) => {
  if (!(await cfApi.tokenConfigured(c.env))) return c.json({ ok: true, accounts: [] });
  try {
    return c.json({ ok: true, accounts: await cfApi.listAccounts(c.env) });
  } catch (e) {
    return cfError(c, e);
  }
});

cloudflare.put("/cloudflare/account", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { account_id?: unknown } | null;
  try {
    if (typeof body?.account_id !== "string" || !(await cfApi.chooseAccount(c.env, body.account_id))) return err(c, 400, "invalid_account", "That account isn't covered by this connection.", "account_id");
    return c.json({ ok: true });
  } catch (e) {
    return cfError(c, e);
  }
});

cloudflare.delete("/cloudflare/connection", async (c) => {
  await cfApi.disconnect(c.env);
  return c.json({ ok: true });
});

cloudflare.post("/cloudflare/refresh", async (c) => {
  cfApi.bustCaches();
  return c.json({ ok: true });
});
