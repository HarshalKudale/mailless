import type { Env } from "./env";

const enc = new TextEncoder();

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export function b64url(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function uuid(): string {
  return crypto.randomUUID();
}

/** Constant-time string comparison (hashes both sides first so lengths never leak). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export async function hmac(keyBytes: Uint8Array | string, data: string | Uint8Array): Promise<ArrayBuffer> {
  const raw = typeof keyBytes === "string" ? enc.encode(keyBytes) : keyBytes;
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, typeof data === "string" ? enc.encode(data) : data);
}

// ---- instance signing secret (generated once, stored in D1) -------------------------------

let cachedSecret: string | null = null;

export async function getInstanceSecret(env: Env): Promise<string> {
  if (cachedSecret) return cachedSecret;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'instance_secret'").first<{ value: string }>();
  if (row) return (cachedSecret = row.value);
  // INSERT OR IGNORE so concurrent first requests converge on one value.
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('instance_secret', ?, ?)")
    .bind(randomToken(32), Date.now())
    .run();
  const again = await env.DB.prepare("SELECT value FROM settings WHERE key = 'instance_secret'").first<{ value: string }>();
  return (cachedSecret = again!.value);
}

/** Stable, non-reversible visitor identifier: HMAC(ip) truncated. Raw IPs are never stored. */
export async function hashVisitor(env: Env, ip: string): Promise<string> {
  const secret = await getInstanceSecret(env);
  return toHex(await hmac(secret, "visitor:" + ip)).slice(0, 16);
}
