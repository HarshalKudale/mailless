// What the dashboard shows about this instance, and its settings.

import { Hono } from "hono";
import type { Env } from "../../env";
import type { InstanceInfo } from "../../../shared/types";
import { VERSION } from "../../env";
import { adminPassword, authState } from "../../auth";
import { ownedBy } from "../../inboxes";
import { DESTINATION_TYPES } from "../../destinations";
import { getDefaultRetention, setDefaultRetention, getUseR2, setUseR2 } from "../../settings";
import { cloudflareConfigured, workerMode } from "../../sender-setup";
import { resendStatus } from "../../resend-api";
import * as cfApi from "../../cf-api";
import { limitsFor } from "../../bodies";
import { err } from "./shared";

export const instance = new Hono<{ Bindings: Env }>();

instance.get("/instance", async (c) => {
  const env = c.env;
  const mine = ownedBy(env);
  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM mappings WHERE ${mine.sql}`).bind(...mine.args).first<{ n: number }>();
  const mode = (await authState(env)).mode;
  const usage = env.TENANT === undefined ? undefined : (await env.EXTENSION?.limits(env, env.TENANT))?.usage;
  let account: { id: string; name: string | null } | null = null;
  const source = await cfApi.tokenSource(env);
  // `?local=1` answers without asking Cloudflare anything, which can take many seconds: no account, no detected plan.
  const ask = c.req.query("local") !== "1";
  if (ask && source) {
    try {
      account = await cfApi.resolveAccount(env);
    } catch {
      /* surfaced by /cloudflare/status */
    }
  }
  const exportRefused = env.TENANT === undefined ? null : await env.EXTENSION?.refusal?.(env, env.TENANT, "export");
  const refused: Record<string, string> = {};
  if (env.TENANT !== undefined && env.EXTENSION?.refusal) {
    for (const feature of ["signing", ...DESTINATION_TYPES.map((t) => `relay:${t}` as const)] as const) {
      const why = await env.EXTENSION.refusal(env, env.TENANT, feature);
      if (why) refused[feature] = why;
    }
  }
  // One owner chooses whether to use R2. An account gets it, or not, with its limits.
  const storage = { r2_available: !!env.BUCKET && env.TENANT === undefined, r2_enabled: env.TENANT === undefined && (await getUseR2(env)), max_message_bytes: (await limitsFor(env)).maxBytes };
  const info: InstanceInfo = {
    storage,
    auth_mode: mode === "setup" ? "password" : mode,
    ...(usage ? { usage } : {}),
    ...(exportRefused ? { export_refused: exportRefused } : {}),
    ...(Object.keys(refused).length ? { refused } : {}),
    ...(mode === "password" || mode === "setup" ? { admin_password: adminPassword(env).status } : {}),
    base_url: new URL(c.req.url).origin,
    sign_out_everywhere: mode === "password" || (mode === "accounts" && !!env.EXTENSION?.signOutEverywhere),
    post_base: env.INGEST_HOST ? `https://${env.INGEST_HOST.toLowerCase()}` : `${new URL(c.req.url).origin}/v1/in`,
    default_retention_days: usage?.retention_limit_days ? Math.min(usage.retention_limit_days, (await getDefaultRetention(env)) || usage.retention_limit_days) : await getDefaultRetention(env),
    cloudflare: { mode: workerMode(env) ? "worker" : "oauth", oauth_available: env.TENANT !== undefined && !!env.EXTENSION?.cloudflare?.available(env), configured: await cloudflareConfigured(env), unreadable: await cfApi.tokenUnreadable(env), account_id: account?.id ?? null, account_name: account?.name ?? null },
    resend: await resendStatus(env),
    inboxes: count?.n ?? 0,
  };
  return c.json({ ok: true, instance: info, version: VERSION });
});

// ---- instance settings ---------------------------------------------------------------------

instance.put("/settings", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { default_retention_days?: unknown; use_r2?: unknown } | null;
  if (body?.default_retention_days === undefined && body?.use_r2 === undefined) return err(c, 400, "nothing_to_save", "Nothing to save.");
  if (body.use_r2 !== undefined) {
    if (c.env.TENANT !== undefined) return err(c, 400, "not_yours", "Storage comes with your plan.", "use_r2");
    if (typeof body.use_r2 !== "boolean") return err(c, 400, "validation", "use_r2 must be true or false.", "use_r2");
    if (body.use_r2 && !c.env.BUCKET) return err(c, 400, "no_bucket", "Bind an R2 bucket named BUCKET to this Worker first.", "use_r2");
    await setUseR2(c.env, body.use_r2);
  }
  if (body.default_retention_days !== undefined) {
    const days = body.default_retention_days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 3650) {
      return err(c, 400, "invalid_retention", "Retention must be a whole number of days between 0 (keep forever) and 3650", "default_retention_days");
    }
    const limit = c.env.TENANT === undefined ? null : ((await c.env.EXTENSION?.limits(c.env, c.env.TENANT))?.usage.retention_limit_days ?? null);
    if (limit !== null && (days === 0 || days > limit)) return err(c, 400, "invalid_retention", `Your plan keeps messages for up to ${limit} days.`, "default_retention_days");
    await setDefaultRetention(c.env, days);
  }
  return c.json({ ok: true });
});
