// The domains email is sent from and the addresses it is sent to, on its own (see sender-setup.ts). With accounts none of this
// exists: email goes through the extension's relay, which brings its own routes for an account's addresses.

import { Hono } from "hono";
import type { Env } from "../../env";
import type { EmailChoice, ForwardProvider } from "../../../shared/types";
import { isEmail } from "../../filters";
import * as setup from "../../sender-setup";
import * as stats from "../../sender-stats";
import { hit } from "../../ratelimit";
import { err } from "./shared";

export const emailRoutes = new Hono<{ Bindings: Env }>();

const provider = (v: unknown): ForwardProvider | null => (v === "cloudflare" || v === "resend" ? v : null);

const failure = (c: Parameters<typeof err>[0], e: unknown) =>
  e instanceof setup.SetupError ? err(c, e.status, e.code, e.message, e.field) : err(c, 500, "internal", e instanceof Error ? e.message : "Unexpected error");

// With accounts these don't exist (the relay of the extension answers instead), so they look like any other missing route.
emailRoutes.use("/email/*", async (c, next) => {
  if (c.env.EXTENSION && c.req.path.replace(/^\/api\/admin/, "") !== "/email/choices") return err(c, 404, "not_found", "Not found");
  await next();
});

/** Every domain, with its provider, and whether Resend is connected and can list. */
emailRoutes.get("/email/domains", async (c) => c.json({ ok: true, ...(await setup.listDomains(c.env)) }));

/** Writes a domain down. A Cloudflare domain's DNS is looked at; one whose records aren't there yet is added as waiting. */
emailRoutes.post("/email/domains", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { domain?: unknown; provider?: unknown } | null;
  const p = provider(body?.provider ?? "cloudflare");
  if (!p) return err(c, 400, "validation", "provider must be 'cloudflare' or 'resend'.", "provider");
  try {
    return c.json({ ok: true, domain: await setup.addDomain(c.env, typeof body?.domain === "string" ? body.domain : "", p) });
  } catch (e) {
    return failure(c, e);
  }
});

emailRoutes.post("/email/domains/cloudflare/:name/check", async (c) => {
  try {
    return c.json({ ok: true, domain: await setup.recheckDomain(c.env, c.req.param("name")) });
  } catch (e) {
    return failure(c, e);
  }
});

emailRoutes.delete("/email/domains/:provider/:name", async (c) => {
  const p = provider(c.req.param("provider"));
  if (!p) return err(c, 404, "not_found", "Not found");
  await setup.removeDomain(c.env, p, decodeURIComponent(c.req.param("name")));
  return c.json({ ok: true });
});

/** Tests send real email, so they are rationed. */
async function tooManyTests(c: Parameters<typeof err>[0] & { env: Env }) {
  const { count } = await hit(c.env, `relaytest:${c.env.TENANT ?? "own"}`, 60, 6);
  return count > 6 ? err(c, 429, "too_many_tests", "That's a lot of test emails. Wait a minute, then try again.") : null;
}

/** Sends a test from a domain to an address, with the domain's provider. A failed test is an answer, not an error. */
emailRoutes.post("/email/test", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { provider?: unknown; domain?: unknown; email?: unknown } | null;
  const p = provider(body?.provider);
  if (!p || typeof body?.domain !== "string") return err(c, 400, "validation", "Choose the domain to send from.", "domain");
  try {
    return (await tooManyTests(c)) ?? c.json({ ok: true, ...(await setup.sendTest(c.env, p, body.domain, typeof body?.email === "string" ? body.email : "")) });
  } catch (e) {
    return failure(c, e);
  }
});

emailRoutes.get("/email/addresses", async (c) => c.json({ ok: true, addresses: await setup.listAddresses(c.env) }));

emailRoutes.post("/email/addresses", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!isEmail(email)) return err(c, 400, "invalid_email", "Enter a valid email address", "email");
  try {
    return c.json({ ok: true, address: await setup.addAddress(c.env, email) });
  } catch (e) {
    return failure(c, e);
  }
});

emailRoutes.delete("/email/addresses/:id", async (c) => {
  await setup.removeAddress(c.env, decodeURIComponent(c.req.param("id")));
  return c.json({ ok: true });
});

/** What has gone out from a domain, and through which inboxes. */
emailRoutes.get("/email/stats/domain/:provider/:name", async (c) => {
  const p = provider(c.req.param("provider"));
  return p ? c.json({ ok: true, stats: await stats.domainStats(c.env, p, decodeURIComponent(c.req.param("name"))) }) : err(c, 404, "not_found", "Not found");
});

/** What has gone out to an address, and through which inboxes. */
emailRoutes.get("/email/stats/address/:email", async (c) =>
  c.json({ ok: true, stats: await stats.addressStats(c.env, decodeURIComponent(c.req.param("email"))) }));

/** The addresses an inbox can pick as an email relay: with accounts, the extension's (verified); otherwise the tested ones. */
emailRoutes.get("/email/choices", async (c) => {
  if (c.env.EXTENSION) return c.env.EXTENSION.email ? c.json({ ok: true, managed: true, choices: await c.env.EXTENSION.email.choices(c.env) }) : c.json({ ok: true, managed: true, choices: [] });
  const p = provider(c.req.query("provider") ?? "cloudflare") ?? "cloudflare";
  const choices: EmailChoice[] = (await setup.listAddresses(c.env)).map((a) => {
    const t = a.tests[p];
    return { email: a.email, usable: t?.status === "tested", note: t?.status === "tested" ? "tested" : t?.failure ? "failed" : "not tested" };
  });
  return c.json({ ok: true, managed: false, choices });
});
