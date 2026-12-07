import type { Env } from "./env";
import { b64url, b64urlDecode, getInstanceSecret, hmac } from "./crypto";

/**
 * Encrypts small secrets (the connected Cloudflare token) before they go into D1.
 *
 * Key = HMAC(instance secret), where the instance secret is a random value generated on first use and kept in D1. The
 * key therefore doesn't depend on the dashboard password: changing the password leaves stored values readable.
 * The trade-off is that the key lives in the same database as the ciphertext, so this keeps the token out of the
 * dashboard, logs and ordinary query results, but doesn't protect it from someone who can read the whole database.
 */
const enc = new TextEncoder();
const dec = new TextDecoder();
const PREFIX = "v2:";

let keyCache: { id: string; key: CryptoKey } | null = null;

async function deriveKey(env: Env): Promise<CryptoKey> {
  const secret = await getInstanceSecret(env);
  if (keyCache?.id === secret) return keyCache.key;
  const raw = await hmac(secret, "cmfr-secret-box:v2");
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  keyCache = { id: secret, key };
  return key;
}

/** `context` (e.g. the settings key) is authenticated, so a value can't be swapped between rows. */
export async function seal(env: Env, plaintext: string, context: string): Promise<string> {
  const key = await deriveKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(context) }, key, enc.encode(plaintext)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return PREFIX + b64url(out);
}

/** Returns null when the value can't be opened (tampered or unknown format). Never throws. */
export async function unseal(env: Env, sealed: string, context: string): Promise<string | null> {
  if (!sealed.startsWith(PREFIX)) return null;
  try {
    const raw = b64urlDecode(sealed.slice(PREFIX.length));
    if (raw.length < 13) return null;
    const key = await deriveKey(env);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: enc.encode(context) }, key, raw.slice(12));
    return dec.decode(pt);
  } catch {
    return null;
  }
}
