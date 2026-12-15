// Resend, the optional email provider.

import { Hono, type Context } from "hono";
import type { Env } from "../../env";
import * as resend from "../../resend-api";
import { resendStatus } from "../../resend-api";
import { err, resendFailure } from "./shared";

export const resendRoutes = new Hono<{ Bindings: Env }>();

// With accounts email goes through the extension's relay: nobody connects a provider of their own.
resendRoutes.use("/resend/*", async (c, next) => (c.env.EXTENSION ? err(c, 404, "not_found", "Not found") : next()));


/** Checks a key with Resend and, when asked, saves it (encrypted). The server re-validates on save. */
async function handleResendKey(c: Context<{ Bindings: Env }>, save: boolean) {
  if (save && (await resendStatus(c.env)).source === "env") {
    return err(c, 409, "key_from_secret", "A RESEND_API_KEY secret is set on this Worker and takes precedence. Remove it first to manage the key here.");
  }
  const body = (await c.req.json().catch(() => null)) as { key?: unknown; url?: unknown } | null;
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  const at = resend.parseResendUrl(c.env, typeof body?.url === "string" ? body.url : "");
  if ("error" in at) return err(c, 400, "invalid_url", at.error, "url");
  // Resend's keys all start with re_; another server's may not.
  const shape = at.url === null ? key.startsWith("re_") && key.length >= 20 : key.length >= 8;
  if (!shape || key.length > 200 || /\s/.test(key)) {
    return err(c, 400, "invalid_key", at.url === null ? "That doesn't look like a Resend API key (they start with re_). Copy it again." : "That doesn't look like a complete API key. Copy it again.", "key");
  }
  try {
    const found = await resend.inspectResendKey(key, at.url);
    if (save) await resend.saveResendKey(c.env, key, at.url);
    return c.json({ ok: true, ...found });
  } catch (e) {
    return resendFailure(c, e);
  }
}
resendRoutes.post("/resend/key/check", (c) => handleResendKey(c, false));
resendRoutes.put("/resend/key", (c) => handleResendKey(c, true));
resendRoutes.delete("/resend/key", async (c) => {
  if ((await resendStatus(c.env)).source === "env") return err(c, 409, "key_from_secret", "The key comes from a Worker secret; remove it with `wrangler secret delete RESEND_API_KEY`.");
  await resend.clearResendKey(c.env);
  return c.json({ ok: true });
});
resendRoutes.get("/resend/domains", async (c) => {
  try {
    return c.json({ ok: true, ...(await resend.listResendDomains(c.env)) });
  } catch (e) {
    return resendFailure(c, e);
  }
});
