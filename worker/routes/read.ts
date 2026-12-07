import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../env";
import { sha256Hex } from "../crypto";
import { getInboxBySlug, type InternalInbox } from "../inboxes";
import { hit } from "../ratelimit";
import { fullPayload } from "../storage";

/**
 * Read access over REST, so whatever posts into an inbox (a script, a job) can also consume it as a queue:
 *   GET   /v1/inbox/:id/messages?unread=1&limit=50&before=<cursor>
 *   GET   /v1/inbox/:id/messages/:messageId
 *   PATCH /v1/inbox/:id/messages/:messageId   {"read": true}
 * It needs a **read** key for that same inbox (`Authorization: Bearer cmfr_…`). Send keys are refused here and read keys are
 * refused by `/v1/send`. There are no CORS headers: this is for servers, and the data includes senders' contact details.
 */
export const readApi = new Hono<{ Bindings: Env }>();
type Ctx = Context<{ Bindings: Env }>;

const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ ok: false, error: { code, message } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const done = (body: unknown) => new Response(JSON.stringify({ ok: true, ...(body as object) }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Resolves the inbox and checks the caller holds a live read key for it. Returns a Response when the request must stop. */
async function authorize(c: Ctx): Promise<{ inbox: InternalInbox } | Response> {
  const inbox = await getInboxBySlug(c.env, c.req.param("slug") ?? "");
  if (!inbox) return fail(404, "not_found", "Inbox not found.");
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header("Authorization") ?? "");
  const key = m?.[1] ?? c.req.header("X-API-Key");
  if (!key) return fail(401, "missing_api_key", "Send your read key as 'Authorization: Bearer <key>'.");
  const row = await c.env.DB.prepare("SELECT id, mapping_id, revoked_at, scope FROM api_keys WHERE key_hash = ?")
    .bind(await sha256Hex(key))
    .first<{ id: string; mapping_id: string; revoked_at: number | null; scope: string }>();
  if (!row || row.mapping_id !== inbox.id || row.revoked_at) return fail(401, "invalid_api_key", "Invalid or revoked API key.");
  if (row.scope !== "read") return fail(403, "wrong_key_scope", "This is a send key. Create a read key to read messages.");
  const rl = await hit(c.env, `read:${row.id}`, 60);
  if (rl.count > 120) return fail(429, "rate_limited", "Too many requests, try again shortly.", { "retry-after": String(rl.resetIn) });
  c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
  return { inbox };
}

interface Row { id: string; subject: string; reply_to: string | null; payload: string; payload_gz: string | null; read_at: number | null; starred: number; created_at: number }

/** Unpacking costs CPU, which Workers Free rations, so a page ends early rather than unpack more long messages than this. */
const MAX_UNPACKED_PER_PAGE = 10;

async function shape(r: Row) {
  let fields: Record<string, string> = {};
  try { fields = Object.fromEntries(JSON.parse(await fullPayload(r.payload, r.payload_gz)) as [string, string][]); } catch { /* keep empty */ }
  return { id: r.id, received_at: new Date(r.created_at).toISOString(), subject: r.subject, reply_to: r.reply_to, read: r.read_at !== null, starred: !!r.starred, fields };
}
const COLUMNS = "id, subject, reply_to, payload, payload_gz, read_at, starred, created_at";

readApi.get("/:slug/messages", async (c) => {
  const a = await authorize(c);
  if (a instanceof Response) return a;
  const q = c.req.query();
  const where = ["mapping_id = ?", "status = 'received'"];
  const args: unknown[] = [a.inbox.id];
  if (q.unread === "1" || q.unread === "true") where.push("read_at IS NULL");
  if (q.before) {
    const [at, id] = q.before.split(":");
    if (!/^\d+$/.test(at ?? "") || !id) return fail(400, "validation", "Bad cursor.");
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    args.push(Number(at), Number(at), id);
  }
  const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50) || 50));
  const rows = (await c.env.DB.prepare(`SELECT ${COLUMNS} FROM messages WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`).bind(...args, limit + 1).all<Row>()).results;
  let page = rows.slice(0, limit);
  let packed = 0;
  const over = page.findIndex((r) => r.payload_gz && ++packed > MAX_UNPACKED_PER_PAGE);
  if (over >= 0) page = page.slice(0, over);
  const last = page[page.length - 1];
  return done({ messages: await Promise.all(page.map(shape)), next_before: rows.length > page.length && last ? `${last.created_at}:${last.id}` : null });
});

readApi.get("/:slug/messages/:id", async (c) => {
  const a = await authorize(c);
  if (a instanceof Response) return a;
  const r = await c.env.DB.prepare(`SELECT ${COLUMNS} FROM messages WHERE id = ? AND mapping_id = ? AND status = 'received'`).bind(c.req.param("id"), a.inbox.id).first<Row>();
  return r ? done({ message: await shape(r) }) : fail(404, "not_found", "Message not found.");
});

readApi.patch("/:slug/messages/:id", async (c) => {
  const a = await authorize(c);
  if (a instanceof Response) return a;
  const body = (await c.req.json().catch(() => null)) as { read?: unknown } | null;
  if (typeof body?.read !== "boolean") return fail(400, "validation", "Send {\"read\": true} or {\"read\": false}.");
  const res = await c.env.DB.prepare(`UPDATE messages SET read_at = ${body.read ? "COALESCE(read_at, ?)" : "NULL"} WHERE id = ? AND mapping_id = ? AND status = 'received'`)
    .bind(...(body.read ? [Date.now()] : []), c.req.param("id"), a.inbox.id)
    .run();
  return res.meta.changes ? done({}) : fail(404, "not_found", "Message not found.");
});

readApi.all("*", () => fail(405, "method_not_allowed", "Use GET, or PATCH to mark a message read."));
