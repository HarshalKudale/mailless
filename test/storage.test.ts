import { describe, expect, it, vi } from "vitest";
import { migrate, addPackedPayload, addStoredRequestAndRelays } from "../worker/schema";
import { ingest } from "../worker/routes/ingest";
import { readApi } from "../worker/routes/read";
import { admin } from "../worker/routes/admin";
import { PREVIEW_CHARS, fullPayload, previewOf } from "../worker/storage";
import { COMPRESS_OVER, keptHeaders, packBody, unpackBody } from "../worker/stored";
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

describe("packing the stored request", () => {
  const enc = new TextEncoder();
  const roundTrip = async (bytes: Uint8Array) => {
    const s = await packBody(bytes);
    return { ...s, back: await unpackBody(s.body, s.body_gz) };
  };

  it("keeps a modest text body as text, byte for byte (BOM and line endings included)", async () => {
    const bytes = enc.encode('\uFEFF{"message":"héllo 🎉"}\r\n');
    const s = await roundTrip(bytes);
    expect(s).toMatchObject({ body_gz: 0, body: expect.any(String) });
    expect(s.back).toEqual(bytes);
  });

  it("compresses a long one and gives back the same bytes", async () => {
    const bytes = enc.encode(JSON.stringify({ message: prose(4000) }));
    expect(bytes.length).toBeGreaterThan(COMPRESS_OVER);
    const s = await roundTrip(bytes);
    expect(s.body_gz).toBe(1);
    expect((s.body as Uint8Array).length).toBeLessThan(bytes.length / 2);
    expect(s.back).toEqual(bytes);
  });

  it("leaves binary alone, and reads D1's array form of a BLOB", async () => {
    const bytes = new Uint8Array([0, 255, 128, 10, 13]);
    const s = await roundTrip(bytes);
    expect(s.body).toEqual(bytes);
    expect(await unpackBody([...bytes], 0)).toEqual(bytes);
  });

  it("never keeps credentials or anything with the sender's address", () => {
    const h = keptHeaders(new Headers({
      authorization: "Bearer k", "x-api-key": "k", cookie: "a=1", "x-gitlab-token": "s", "x-auth-key": "k", "x-webhook-secret": "s",
      "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9", "x-real-ip": "203.0.113.9", host: "mail.example",
      "content-type": "application/json", "x-hub-signature-256": "sha256=ab", "stripe-signature": "t=1,v1=ab", "x-custom": "yes",
    }));
    expect(Object.keys(h).sort()).toEqual(["content-type", "stripe-signature", "x-custom", "x-hub-signature-256"]);
  });
});

describe("a list preview", () => {
  it("leaves a short message as it is", () => {
    const fields: Fields = [["message", "hello"], ["data", `{\n  "body": "${"x".repeat(300)}"\n}`]];
    expect(previewOf(fields)).toEqual(fields);
  });

  it("trims only the long fields", () => {
    const preview = Object.fromEntries(previewOf(long));
    expect(preview).toMatchObject({ name: "Ada", email: "ada@example.com" });
    expect(preview.message.endsWith("…")).toBe(true);
    expect(preview.message.length).toBeLessThan(PREVIEW_CHARS + 10);
  });

  it("previews what a person wrote in a webhook's object, not its links", () => {
    const issue = JSON.stringify({ url: "https://example.com/api/1", labels_url: "https://example.com/api/1/labels", ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`x${i}_url`, `https://example.com/${i}`])), title: 'Crash on "start"', body: `It fails.\n${prose(1500)}` }, null, 2);
    const [[, preview]] = previewOf([["issue", issue]]);
    expect(preview).toMatch(/^title: Crash on "start"\nbody: It fails\. word0/);
    expect(preview).not.toContain("https://");
  });

  it("names a webhook's sender object by who it is, in the list and when opened", () => {
    const sender = JSON.stringify({ login: "octocat", id: 1, ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x${i}_url`, `https://example.com/${i}`])) }, null, 2);
    const fields: Fields = [["sender", sender], ["body", prose(900)]];
    for (const payload of [fields, previewOf(fields)]) expect(senderOf({ payload, reply_to: null, inbox_kind: "webhook", inbox_name: "Hooks" } as unknown as MessageRecord).name).toBe("octocat");
  });
});

describe("messages stored before the request itself was kept", () => {
  it("falls back to the preview if the compressed copy is damaged", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await fullPayload("[]", "not gzip")).toBe("[]");
    vi.restoreAllMocks();
  });

  it("migrations are safe to run again", async () => {
    const { d1 } = sqliteD1();
    await migrate(d1);
    await addPackedPayload(d1);
    await addStoredRequestAndRelays(d1);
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
  const huge: Fields = [["name", "Ada"], ["email", "ada@example.com"], ["message", `${prose(2600)} zebra-at-the-end`]];

  it("is kept compressed, lists as a preview, and opens, relays, reads and exports whole", async () => {
    const { raw, post, read, dash, sent } = await setup();
    const id = await post(huge);
    expect((raw.prepare("SELECT body_gz FROM messages").get() as { body_gz: number }).body_gz).toBe(1);
    expect(sent[0].text).toContain("zebra-at-the-end");

    const list = await dash<{ messages: { payload: Fields; subject: string; reply_to: string }[] }>("/messages");
    expect(list.messages[0]).toMatchObject({ subject: "[Support] New message from Ada", reply_to: "ada@example.com" });
    expect(JSON.stringify(list)).not.toContain("zebra-at-the-end");
    expect(JSON.stringify(list)).not.toContain("body_gz");

    const one = await dash<{ message: Record<string, unknown> }>(`/messages/${id}`);
    expect(JSON.stringify(one.message.payload)).toContain("zebra-at-the-end");
    expect(one.message).not.toHaveProperty("body");

    await dash(`/messages/${id}/forward`, "POST");
    expect(sent[1].text).toContain("zebra-at-the-end");

    expect((await read<{ message: { fields: { message: string } } }>(`/slug/messages/${id}`)).message.fields.message).toContain("zebra-at-the-end");

    const exported = await dash<{ rows: ExportRow[] }>("/export");
    expect(buildJson(await Promise.all(exported.rows.map(unpackRow)))).toContain("zebra-at-the-end");
  });

  it("search looks through stored requests, however the text was encoded", async () => {
    const { post, dash } = await setup();
    await post([["message", 'she said "fine"\nthen left, 100% sure']]);
    const found = async (q: string) => (await dash<{ messages: unknown[] }>(`/messages?search=${encodeURIComponent(q)}`)).messages.length;
    expect(await found("THEN LEFT")).toBe(1);
    expect(await found('said "fine"')).toBe(1);
    expect(await found("100%")).toBe(1);
    expect(await found("a very long search term that goes well past fifty bytes of pattern")).toBe(0);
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
