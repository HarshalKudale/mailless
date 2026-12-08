// Parsing + sanitising of untrusted submission payloads.

export type Fields = [string, string][];

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_FIELDS = 50;
export const HARD_VALUE_CAP = 20_000;
const FIELD_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.\- \[\]]{0,63}$/;
// C0/C1 controls (except \t \n), DEL, and bidi override/isolate characters used for spoofing.
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export class PayloadError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The first `n` characters, without leaving half an emoji at the end. */
export const cutAt = (v: string, n: number): string => v.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");

export function isValidFieldName(name: string): boolean {
  return FIELD_NAME.test(name);
}

export function cleanText(v: string): string {
  return v.replace(/\r\n?/g, "\n").replace(BAD_CHARS, "").trim();
}

/** Single-line version for header-bound values (subject, names): no CR/LF, collapsed whitespace. */
export function cleanLine(v: string, max = 200): string {
  return v.replace(BAD_CHARS, "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function stripTags(v: string): string {
  let prev: string;
  let out = v;
  do {
    prev = out;
    out = out.replace(/<\/?[a-zA-Z!][^>]*>?/g, "");
  } while (out !== prev);
  return out;
}

export async function readCapped(req: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > limit) throw new PayloadError(413, "payload_too_large", `Payload exceeds ${limit} bytes`);
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new PayloadError(413, "payload_too_large", `Payload exceeds ${limit} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

function flatten(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  // A list of plain values reads best on one line; anything nested is kept as indented JSON, so a webhook's object is readable.
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")) return v.map(flatten).join(", ");
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return "";
  }
}

export interface ParsedPayload {
  fields: Fields;
  contentType: "json" | "form" | "text";
}

/** The key/value pairs a body holds, by its content type. Throws a `PayloadError` when it can't be read as that. */
export async function parseEntries(bytes: Uint8Array, contentType: string): Promise<{ entries: [string, unknown][]; kind: ParsedPayload["contentType"] }> {
  const ct = contentType.toLowerCase();
  const entries: [string, unknown][] = [];
  if (ct.includes("application/json")) {
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new PayloadError(400, "invalid_json", "Body is not valid JSON");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new PayloadError(400, "invalid_payload", "JSON body must be an object");
    }
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) entries.push([k, v]);
    return { entries, kind: "json" };
  }
  if (ct.includes("application/x-www-form-urlencoded")) {
    for (const [k, v] of new URLSearchParams(new TextDecoder().decode(bytes))) entries.push([k, v]);
    return { entries, kind: "form" };
  }
  if (ct.includes("multipart/form-data")) {
    let form: FormData;
    try {
      form = await new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": contentType } }).formData();
    } catch {
      throw new PayloadError(400, "invalid_form", "Malformed multipart body");
    }
    for (const [k, v] of form.entries()) if (typeof v === "string") entries.push([k, v]); // files are ignored
    return { entries, kind: "form" };
  }
  if (ct.startsWith("text/plain")) return { entries: [["text", new TextDecoder().decode(bytes)]], kind: "text" };
  throw new PayloadError(415, "unsupported_media_type", "Use application/json, application/x-www-form-urlencoded, multipart/form-data or text/plain");
}

/** Pairs into clean text fields. The limits are what a sender is held to; reading a stored message passes none. */
export function toFields(entries: [string, unknown][], maxValue = Infinity, maxFields = Infinity): Fields {
  const seen = new Map<string, string>();
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (!isValidFieldName(key)) continue; // silently drop odd/hostile keys
    let val = cleanText(flatten(rawVal));
    if (val.length > maxValue) throw new PayloadError(413, "field_too_large", `Field "${key}" is too large`);
    const prev = seen.get(key);
    // Repeated keys (e.g. checkboxes in a form) are joined.
    if (prev !== undefined && val) val = prev ? `${prev}, ${val}` : val;
    seen.set(key, val);
    if (seen.size > maxFields) throw new PayloadError(413, "too_many_fields", `At most ${maxFields} fields are accepted`);
  }
  return [...seen.entries()];
}

export async function parsePayload(req: Request, maxBytes = MAX_BODY_BYTES, maxValue = HARD_VALUE_CAP): Promise<ParsedPayload> {
  const bytes = await readCapped(req, maxBytes);
  const { entries, kind } = await parseEntries(bytes, req.headers.get("content-type") ?? "");
  return { fields: toFields(entries, maxValue, MAX_FIELDS), contentType: kind };
}
