import { gunzipBase64 } from "../shared/gzip";
import { cutAt, type Fields } from "./payload";

/**
 * A list shows a preview of each message. `fullPayload` reads messages stored before version 11, whose long fields were
 * gzipped into `payload_gz` with that preview in `payload`.
 */
export const PREVIEW_CHARS = 2048;
/** Fields this short are never trimmed, so a name, address, status or title is always there. */
const KEEP_WHOLE = 200;

const WRITTEN = /^\s*"(title|subject|name|full_name|login|message|body|text|description|summary|content)": "([^"\\\n]*(?:\\.[^"\\\n]*)*)/gm;

/** An object a webhook sent (kept as indented JSON) is mostly ids and links. Preview what a person wrote or would search for. */
function readable(v: string): string {
  if (!/^[[{]\n/.test(v)) return v;
  const lines = [...v.matchAll(WRITTEN)].map((m) => `${m[1]}: ${m[2].replace(/\\[nrt]/g, " ").replace(/\\(.)/g, "$1")}`);
  return lines.length ? lines.join("\n") : v;
}

/** About `PREVIEW_CHARS` of text, taken from the longest fields first. */
export function previewOf(fields: Fields): Fields {
  if (JSON.stringify(fields).length <= PREVIEW_CHARS) return fields;
  const text = fields.map(([k, v]): [string, string] => [k, v.length > KEEP_WHOLE ? readable(v) : v]);
  let cap = PREVIEW_CHARS;
  while (cap > KEEP_WHOLE && text.reduce((n, [, v]) => n + Math.min(v.length, cap), 0) > PREVIEW_CHARS) cap = Math.max(KEEP_WHOLE, Math.floor(cap * 0.8));
  return text.map(([k, v]) => [k, v.length > cap ? `${cutAt(v, cap)}…` : v]);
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
