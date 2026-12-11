// Looking things up in the connected Cloudflare account, and connecting it.

import { Hono, type Context } from "hono";
import type { Env } from "../../env";
import type { DestinationAddress } from "../../../shared/types";
import { ownedBy } from "../../inboxes";
import { isEmail } from "../../filters";
import * as cfApi from "../../cf-api";
import { CfApiError } from "../../cf-api";
import { err, cfError } from "./shared";

export const cloudflare = new Hono<{ Bindings: Env }>();

cloudflare.get("/cloudflare/destinations", async (c) => {
  if (!(await cfApi.tokenConfigured(c.env))) return c.json({ ok: true, configured: false, addresses: [] });
  try {
    const list = await cfApi.listDestinations(c.env);
    const mine = ownedBy(c.env);
    const used = (await c.env.DB.prepare(`SELECT forward_to, forward_enabled, name FROM mappings WHERE ${mine.sql}`).bind(...mine.args).all<{ forward_to: string; forward_enabled: number; name: string }>()).results;
    const forwardsTo = (u: { forward_to: string }, email: string) => {
      try { return (JSON.parse(u.forward_to) as string[]).includes(email); } catch { return false; }
    };
    const addresses: DestinationAddress[] = list.map((a) => ({ ...a, used_by: used.filter((u) => u.forward_enabled && forwardsTo(u, a.email)).map((u) => u.name) }));
    return c.json({ ok: true, configured: true, addresses });
  } catch (e) {
    return cfError(c, e);
  }
});

cloudflare.post("/cloudflare/destinations", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!isEmail(email)) return err(c, 400, "invalid_email", "Enter a valid email address", "email");
  try {
    const a = await cfApi.addDestination(c.env, email);
    return c.json({ ok: true, address: { ...a, used_by: [] } });
  } catch (e) {
    return cfError(c, e);
  }
});

cloudflare.delete("/cloudflare/destinations/:id", async (c) => {
  try {
    await cfApi.deleteDestination(c.env, c.req.param("id"));
    return c.json({ ok: true });
  } catch (e) {
    return cfError(c, e);
  }
});

cloudflare.get("/cloudflare/domains", async (c) => {
  if (!(await cfApi.tokenConfigured(c.env))) return c.json({ ok: true, configured: false, domains: [], zones: [] });
  try {
    const [domains, zones] = await Promise.all([cfApi.listSendingDomains(c.env), cfApi.listZoneNames(c.env)]);
    return c.json({ ok: true, configured: true, domains, zones });
  } catch (e) {
    return cfError(c, e);
  }
});

const DOMAIN = /^([a-z0-9-]+\.)+[a-z]{2,}$/;

/** Onboard a domain for Email Sending with the connected token, instead of sending the user to the Cloudflare dashboard. */
cloudflare.post("/cloudflare/domains", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { domain?: unknown } | null;
  const domain = typeof body?.domain === "string" ? body.domain.trim().toLowerCase().replace(/^@/, "") : "";
  if (!DOMAIN.test(domain) || domain.length > 253) return err(c, 400, "invalid_domain", "Enter a domain like example.com.", "domain");
  if (!(await cfApi.tokenConfigured(c.env))) return err(c, 400, "not_connected", "Connect your Cloudflare account first.");
  try {
    const result = await cfApi.onboardSendingDomain(c.env, domain);
    return c.json({ ok: true, domain: result });
  } catch (e) {
    if (e instanceof cfApi.DomainNotInAccountError) {
      return err(c, 404, "domain_not_in_account", `${domain} isn't one of the domains this token can see. Add it to your Cloudflare account first, or pick another domain.`, "domain");
    }
    if (e instanceof CfApiError) {
      if (e.status === 401 || e.status === 403) {
        return err(c, 403, "token_cannot_onboard", "The connected token can't set up sending. Reconnect with the Email Sending permission, or do it in Cloudflare.");
      }
      console.error("onboarding a sending domain failed", e.status, e.code, e.message);
      return err(c, 502, "cloudflare_api", `Cloudflare didn't accept that: ${e.message}`);
    }
    throw e;
  }
});

// Connect / disconnect the Cloudflare account from the dashboard (instead of a deploy-time secret).
/**
 * Validates a candidate token against Cloudflare: is it accepted, can it see domains, can it manage inboxes.
 * `save` stores it (encrypted) only after every check passes. The server re-validates on save rather than trusting
 * that the client ran the check first.
 */
async function handleToken(c: Context<{ Bindings: Env }>, save: boolean) {
  if (save && (await cfApi.tokenSource(c.env)) === "env") {
    return err(c, 409, "token_from_secret", "A CF_API_TOKEN secret is set on this Worker and takes precedence. Remove it first to manage the token here.");
  }
  const body = (await c.req.json().catch(() => null)) as { token?: unknown; account_id?: unknown } | null;
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  const accountId = typeof body?.account_id === "string" && /^[0-9a-f]{32}$/i.test(body.account_id) ? body.account_id : undefined;
  if (token.length < 20 || token.length > 200 || /\s/.test(token)) return err(c, 400, "invalid_token", "That doesn't look like a complete token. Copy it again.", "token");
  try {
    const found = await cfApi.inspectToken(c.env, token, accountId);
    if (save) {
      try {
        await cfApi.saveToken(c.env, token, found.account.id);
      } catch (e) {
        console.error("saving the token failed", e);
        return err(c, 500, "save_failed", "We couldn't store the token securely. Check that the database is reachable and try again.");
      }
    }
    return c.json({ ok: true, ...found });
  } catch (e) {
    if (e instanceof cfApi.TokenCheckError) {
      if (e.problem === "account") return c.json({ ok: false, error: { code: "choose_account", message: e.message, field: "account" }, accounts: e.accounts }, 400);
      const code = e.problem === "zone" ? "token_missing_zone" : e.problem === "routing" ? "token_missing_routing" : "token_rejected";
      return err(c, 400, code, e.message, e.problem);
    }
    if (e instanceof CfApiError && (e.status === 400 || e.status === 401 || e.status === 403)) {
      return err(c, 400, "token_rejected", "Cloudflare didn't accept this token. Copy it again in full.", "token");
    }
    return cfError(c, e);
  }
}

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

cloudflare.post("/cloudflare/token/check", (c) => handleToken(c, false));
cloudflare.put("/cloudflare/token", (c) => handleToken(c, true));

cloudflare.delete("/cloudflare/token", async (c) => {
  if ((await cfApi.tokenSource(c.env)) === "env") return err(c, 409, "token_from_secret", "The token comes from a Worker secret; remove it with `wrangler secret delete CF_API_TOKEN`.");
  await cfApi.clearToken(c.env);
  return c.json({ ok: true });
});

cloudflare.post("/cloudflare/refresh", async (c) => {
  cfApi.bustCaches();
  return c.json({ ok: true });
});
