import { gunzipBase64, gzipBase64 } from "../shared/gzip";
import { cutAt, type Fields } from "./payload";

/**
 * How a message's fields are kept. Short ones as plain JSON in `messages.payload`. A long one is gzipped into
 * `payload_gz`, and `payload` holds a preview in the same shape: that is what the list shows and search looks through.
 * Only opening, forwarding, reading or exporting a message needs the whole thing.
 */
export const PREVIEW_CHARS = 2048;
/** Fields this short are never trimmed, so a name, address, status or title is always there. */
const KEEP_WHOLE = 200;

export interface StoredPayload { payload: string; payload_gz: string | null }

const WRITTEN = /^\s*"(title|subject|name|full_name|login|message|body|text|description|summary|content)": "([^"\\\n]*(?:\\.[^"\\\n]*)*)/gm;

/** An object a webhook sent (kept as indented JSON) is mostly ids and links. Preview what a person wrote or would search for. */
function readable(v: string): string {
  if (!/^[[{]\n/.test(v)) return v;
  const lines = [...v.matchAll(WRITTEN)].map((m) => `${m[1]}: ${m[2].replace(/\\[nrt]/g, " ").replace(/\\(.)/g, "$1")}`);
  return lines.length ? lines.join("\n") : v;
}

/** About `PREVIEW_CHARS` of text, taken from the longest fields first. */
export function previewOf(fields: Fields): Fields {
  const text = fields.map(([k, v]): [string, string] => [k, v.length > KEEP_WHOLE ? readable(v) : v]);
  let cap = PREVIEW_CHARS;
  while (cap > KEEP_WHOLE && text.reduce((n, [, v]) => n + Math.min(v.length, cap), 0) > PREVIEW_CHARS) cap = Math.max(KEEP_WHOLE, Math.floor(cap * 0.8));
  return text.map(([k, v]) => [k, v.length > cap ? `${cutAt(v, cap)}…` : v]);
}

export async function packPayload(fields: Fields): Promise<StoredPayload> {
  const plain = JSON.stringify(fields);
  if (plain.length <= PREVIEW_CHARS) return { payload: plain, payload_gz: null };
  const preview = JSON.stringify(previewOf(fields));
  const packed = await gzipBase64(plain);
  // A message only a little over the preview size would take more room as preview + copy than as it is.
  return preview.length + packed.length < plain.length ? { payload: preview, payload_gz: packed } : { payload: plain, payload_gz: null };
}

/** The whole stored JSON. A damaged copy falls back to the preview rather than failing the request. */
export async function fullPayload(payload: string, packed: string | null): Promise<string> {
  if (!packed) return payload;
  try {
    return await gunzipBase64(packed);
  } catch (e) {
    console.error("couldn't unpack a stored message", e);
    return payload;
  }
}
