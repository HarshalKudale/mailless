// A request as rules see it (shared/rules.ts). Built the same way for one arriving now and for a stored one being tested.

import type { Envelope } from "../shared/rules";
import { parseEntries } from "./payload";
import { unwrapGithub } from "./view";
import type { Received } from "./stored";

/** Top-level pairs as an object. A name repeated in a form (checkboxes) is joined, as the message shows it. */
export function bodyFrom(entries: [string, unknown][]): Record<string, unknown> {
  const seen = new Map<string, unknown>();
  for (const [key, value] of entries) seen.set(key, seen.has(key) ? `${String(seen.get(key))}, ${String(value)}` : value);
  return Object.fromEntries(seen);
}

export function envelopeFrom(o: { entries: [string, unknown][]; bytes: Uint8Array; headers: Record<string, string>; country: string | null }): Envelope {
  let text: string | undefined;
  return {
    header: o.headers,
    body: bodyFrom(o.entries),
    meta: {
      content_type: (o.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase(),
      size_bytes: o.bytes.length,
      country: o.country,
    },
    // Decoded only if a rule reads it: a body can be a megabyte or two.
    get raw() {
      return (text ??= new TextDecoder().decode(o.bytes));
    },
  };
}

/** From a stored request. A body that can't be read as its content type has no `body.*`, only `raw`. */
export async function storedEnvelope(received: Received, authVia: string | null, country: string | null): Promise<Envelope> {
  const { bytes, contentType } = unwrapGithub(received, authVia);
  let entries: [string, unknown][] = [];
  try {
    entries = (await parseEntries(bytes, contentType)).entries;
  } catch { /* raw only */ }
  return envelopeFrom({ entries, bytes: received.bytes, headers: received.headers, country });
}
