import { describe, expect, it, vi } from "vitest";
import { migrate, addPackedPayload } from "../worker/schema";
import { ingest } from "../worker/routes/ingest";
import { readApi } from "../worker/routes/read";
import { admin } from "../worker/routes/admin";
import { PREVIEW_CHARS, fullPayload, packPayload } from "../worker/storage";
import { buildJson, unpackRow, type ExportRow } from "../src/lib/csv";
import { gzipBase64 } from "../shared/gzip";
import { senderOf } from "../src/lib/message";
import type { MessageRecord } from "../shared/types";
import { sha256Hex } from "../worker/crypto";
import type { Env } from "../worker/env";
import type { Fields } from "../worker/payload";
import { sqliteD1 } from "./helpers/d1";

const prose = (words: number) => Array.from({ length: words }, (_, i) => `word${i % 97}`).join(" ");
const long: Fields = [["name", "Ada"], ["email", "ada@example.com"], ["message", `${prose(2000)} zebra-at-the-end`]];

describe("packing", () => {
  it("keeps a short message as it is", async () => {
    const fields: Fields = [["message", "hello"]];
    expect(await packPayload(fields)).toEqual({ payload: JSON.stringify(fields), payload_gz: null });
  });

  it("stores a long one as a preview plus a copy that comes back exactly", async () => {
    const fields: Fields = [...long, ["emoji", "🎉".repeat(900)]];
    const s = await packPayload(fields);
    expect(s.payload_gz).not.toBeNull();
    expect(s.payload.length).toBeLessThan(PREVIEW_CHARS + 300);
    const preview = Object.fromEntries(JSON.parse(s.payload) as Fields);
    expect(preview).toMatchObject({ name: "Ada", email: "ada@example.com" }); // short fields stay whole
    expect(preview.message.endsWith("…")).toBe(true);
    expect(await fullPayload(s.payload, s.payload_gz)).toBe(JSON.stringify(fields));
    expect(s.payload.length + s.payload_gz!.length).toBeLessThan(JSON.stringify(fields).length);
  });

  it("leaves a message alone when packing would take more room", async () => {
    let seed = 7; // text with nothing in it to compress
    const fields: Fields = [["message", Array.from({ length: 2400 }, () => String.fromCharCode(97 + ((seed = (seed * 48271) % 2147483647) % 26))).join("")]];
    expect(JSON.stringify(fields).length).toBeGreaterThan(PREVIEW_CHARS);
    expect((await packPayload(fields)).payload_gz).toBeNull();
  });

  it("previews what a person wrote in a webhook's object, not its links", async () => {
    const issue = JSON.stringify({ url: "https://example.com/api/1", labels_url: "https://example.com/api/1/labels", ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`x${i}_url`, `https://example.com/${i}`])), title: 'Crash on "start"', body: `It fails.\n${prose(1500)}` }, null, 2);
    const [[, preview]] = JSON.parse((await packPayload([["issue", issue]])).payload) as Fields;
    expect(preview).toMatch(/^title: Crash on "start"\nbody: It fails\. word0/);
    expect(preview).not.toContain("https://");
  });

  it("names a webhook's sender object by who it is, in the list and when opened", async () => {
    const sender = JSON.stringify({ login: "octocat", id: 1, ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x${i}_url`, `https://example.com/${i}`])) }, null, 2);
    const fields: Fields = [["sender", sender], ["body", prose(900)]];
    const preview = JSON.parse((await packPayload(fields)).payload) as Fields;
    for (const payload of [fields, preview]) expect(senderOf({ payload, reply_to: null, inbox_kind: "webhook", inbox_name: "Hooks" } as unknown as MessageRecord).name).toBe("octocat");
  });

  it("falls back to the preview if the copy is damaged", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await fullPayload("[]", "not gzip")).toBe("[]");
    vi.restoreAllMocks();
  });

  it("migration v8 is safe to run again", async () => {
    const { d1 } = sqliteD1();
    await migrate(d1);
    await addPackedPayload(d1);
  });
});

async function setup() {
  const { d1, raw } = sqliteD1();
  await migrate(d1);
  const sent: { text: string }[] = [];
  const env = { DB: d1, EMAIL: { send: async (m: { text: string }) => { sent.push(m); return { messageId: "x" }; } } } as unknown as Env;
  raw.prepare(`INSERT INTO mappings (id, slug, name, mode, filters, sender_email, sender_domain, receiver_email, forward_enabled, forward_to, verified_at, created_at, updated_at)
    VALUES ('I', 'slug', 'Support', 'server', '{"maxFieldLength":20000}', 'c@example.com', 'example.com', '', 1, '["me@example.com"]', 0, 1, 1)`).run();
  for (const [id, key, scope] of [["k1", "send-key", "send"], ["k2", "read-key", "read"]]) {
    raw.prepare("INSERT INTO api_keys (id, mapping_id, name, scope, prefix, key_hash, created_at) VALUES (?, 'I', 'k', ?, 'cmfr_', ?, 1)").run(id, scope, await sha256Hex(key));
  }
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const post = async (fields: Fields) => {
    const r = await ingest.request("/send/slug", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer send-key" }, body: JSON.stringify(Object.fromEntries(fields)) }, env, ctx);
    await Promise.all(pending.splice(0));
    return ((await r.json()) as { id: string }).id;
  };
  const read = async <T>(path: string) => (await (await readApi.request(path, { headers: { authorization: "Bearer read-key" } }, env, ctx)).json()) as T;
  const login = await admin.request("/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "a-long-test-password" }) }, env, ctx);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const dash = async <T>(path: string, method = "GET") => (await (await admin.request(path, { method, headers: { cookie, origin: "http://localhost" } }, env, ctx)).json()) as T;
  return { raw, post, read, dash, sent };
}

describe("a long message end to end", () => {
  it("lists and searches the preview, and opens, forwards, reads and exports the whole thing", async () => {
    const { raw, post, read, dash, sent } = await setup();
    const id = await post(long);
    expect((raw.prepare("SELECT payload_gz FROM messages").get() as { payload_gz: string | null }).payload_gz).not.toBeNull();
    expect(sent[0].text).toContain("zebra-at-the-end"); // forwarded as it arrived

    const list = await dash<{ messages: { payload: Fields }[] }>("/messages");
    expect(JSON.stringify(list)).not.toContain("zebra-at-the-end");
    expect(JSON.stringify(list)).not.toContain("payload_gz");
    expect((await dash<{ messages: unknown[] }>("/messages?search=word5")).messages).toHaveLength(1);
    expect((await dash<{ messages: unknown[] }>("/messages?search=zebra")).messages).toHaveLength(0); // past the preview

    const one = await dash<{ message: Record<string, unknown> }>(`/messages/${id}`);
    expect(JSON.stringify(one.message.payload)).toContain("zebra-at-the-end");
    expect(one.message).not.toHaveProperty("payload_gz");

    await dash(`/messages/${id}/forward`, "POST");
    expect(sent[1].text).toContain("zebra-at-the-end");

    expect((await read<{ message: { fields: { message: string } } }>(`/slug/messages/${id}`)).message.fields.message).toContain("zebra-at-the-end");

    const exported = await dash<{ rows: ExportRow[] }>("/export");
    expect(buildJson(await Promise.all(exported.rows.map(unpackRow)))).toContain("zebra-at-the-end");
  });

  it("the read API ends a page early instead of unpacking too much, and loses nothing", async () => {
    const { raw, read } = await setup();
    const packed = await gzipBase64(JSON.stringify(long));
    for (let i = 0; i < 25; i++) raw.prepare("INSERT INTO messages (id, mapping_id, status, payload, payload_gz, created_at) VALUES (?, 'I', 'received', '[]', ?, ?)").run(`m${i}`, packed, 1000 + i);
    const seen: string[] = [];
    const sizes: number[] = [];
    let before: string | null = null;
    do {
      const page: { messages: { id: string; fields: { name: string } }[]; next_before: string | null } = await read(`/slug/messages${before ? `?before=${before}` : ""}`);
      expect(page.messages.every((m) => m.fields.name === "Ada")).toBe(true);
      seen.push(...page.messages.map((m) => m.id));
      sizes.push(page.messages.length);
      before = page.next_before;
    } while (before);
    expect(sizes).toEqual([10, 10, 5]);
    expect(new Set(seen).size).toBe(25);
  });
});
