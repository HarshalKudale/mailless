// The one stored copy of a message: the request's body as it arrived, and its headers. Compressing and decompressing is
// the only thing done to it on the way in and out. What the dashboard shows and what a relay sends are worked out from
// it each time (view.ts, relays.ts).

import { gunzipBytes, gzipBytes } from "../shared/gzip";

export interface Received {
  bytes: Uint8Array;
  headers: Record<string, string>;
}

/**
 * Never stored: credentials (they would sit in the database and travel on with a relay), anything that carries the
 * sender's IP address (only a hash of it is kept), and headers that describe the connection rather than the message.
 */
const DROPPED = /^(authorization|proxy-authorization|cookie|set-cookie|host|content-length|connection|keep-alive|accept-encoding|transfer-encoding|te|trailer|upgrade|expect|forwarded|via|cdn-loop|true-client-ip|x-real-ip)$|^(cf-|x-forwarded-)|token|secret|password|credential|api-?key|(^|-)auth(-|$)/;

/** Whether a header of this (lowercase) name is saved with a message. */
export const isKeptHeader = (name: string): boolean => !DROPPED.test(name);

export function keptHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  h.forEach((value, name) => {
    if (n < 50 && !DROPPED.test(name)) { out[name] = value.slice(0, 4000); n++; }
  });
  return out;
}

export function parseHeaders(stored: string | null | undefined): Record<string, string> {
  try {
    const h = JSON.parse(stored || "{}") as unknown;
    return h && typeof h === "object" ? (h as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Above this a body is gzipped. Below it, it stays plain text, which is what search can look through. */
export const COMPRESS_OVER = 16 * 1024;

export interface PackedBody { body: string | Uint8Array; body_gz: 0 | 1 }

export async function packBody(bytes: Uint8Array): Promise<PackedBody> {
  const data = bytes as Uint8Array<ArrayBuffer>;
  if (data.length > COMPRESS_OVER) {
    const packed = await gzipBytes(data);
    if (packed.length < data.length) return { body: packed, body_gz: 1 };
  }
  // Text when it survives the round trip byte for byte (the BOM included); anything else stays binary.
  if (!data.includes(0)) {
    try {
      return { body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data), body_gz: 0 };
    } catch { /* not UTF-8 */ }
  }
  return { body: data, body_gz: 0 };
}

/** The bytes as they arrived. D1 hands a BLOB back as an array of numbers, SQLite elsewhere as a Uint8Array. */
export async function unpackBody(body: unknown, gz: number): Promise<Uint8Array> {
  if (typeof body === "string") return new TextEncoder().encode(body);
  const bytes = new Uint8Array(body as ArrayBuffer);
  return gz ? gunzipBytes(bytes) : bytes;
}

/** A message the dashboard makes itself (a test). */
export function jsonRequest(fields: [string, string][]): Received {
  return { bytes: new TextEncoder().encode(JSON.stringify(Object.fromEntries(fields))), headers: { "content-type": "application/json" } };
}
