// What is kept of the request itself, beside the parsed fields: a few headers (for debugging a webhook) and, for server
// inboxes, the body exactly as sent (so a replay delivers the real thing).

import { gunzipBase64, gzipBase64 } from "../shared/gzip";
import { toData, type Fields } from "../shared/message-view";

/** An allow-list: credentials (`Authorization`, `X-API-Key`, `Cookie`, `X-Gitlab-Token`…) are never stored. */
const KEPT_HEADER = /^(content-type|user-agent|stripe-signature|x-signature(-256)?|x-webhook-signature|x-hub-signature(-256)?|x-gitlab-event(-uuid)?|x-github-[a-z0-9-]+|x-razorpay-(signature|event-id)|webhook-(id|timestamp|signature)|svix-(id|timestamp|signature)|x-mailless-(message-id|hops))$/;

export function keptHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  h.forEach((value, name) => {
    if (n < 30 && KEPT_HEADER.test(name)) { out[name] = value.slice(0, 500); n++; }
  });
  return out;
}

/** Bodies above this aren't kept (gzipping them costs CPU, and the database). A replay then rebuilds from the fields. */
export const MAX_RAW_BYTES = 256 * 1024;
const MAX_RAW_PACKED = 64 * 1024;

/** The body as text, or null when it can't be replayed faithfully: too big, binary (multipart with files) or not valid UTF-8. */
export function rawText(bytes: Uint8Array, contentType: string): string | null {
  if (bytes.length > MAX_RAW_BYTES || contentType.toLowerCase().includes("multipart/")) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function packRaw(raw: string | null | undefined): Promise<string | null> {
  if (raw === null || raw === undefined) return null;
  const packed = await gzipBase64(raw);
  return packed.length > MAX_RAW_PACKED ? null : packed;
}

export async function unpackRaw(packed: string | null): Promise<string | null> {
  if (!packed) return null;
  try {
    return await gunzipBase64(packed);
  } catch (e) {
    console.error("couldn't unpack a stored request body", e);
    return null;
  }
}

/** What a webhook destination is sent. */
export interface Original {
  messageId: string;
  body: string;
  contentType: string;
  /** True when the body was rebuilt from the stored fields rather than being what the sender sent. */
  rebuilt: boolean;
  headers: Record<string, string>;
}

export function originalOf(o: { messageId: string; fields: Fields; contentType?: string | null; raw: string | null; headers: Record<string, string> }): Original {
  if (o.raw !== null) return { messageId: o.messageId, body: o.raw, contentType: o.headers["content-type"] || "application/json", rebuilt: false, headers: o.headers };
  return { messageId: o.messageId, body: JSON.stringify(Object.fromEntries(toData(o.fields, o.contentType))), contentType: "application/json", rebuilt: true, headers: o.headers };
}
