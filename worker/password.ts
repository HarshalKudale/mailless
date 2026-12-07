import { b64url, b64urlDecode, safeEqual } from "./crypto";

/**
 * The dashboard password lives in D1 as a salted PBKDF2 hash (never the password itself).
 *
 * Iterations are deliberately modest: ~17 ms CPU per 100,000 on Workers against a 10 ms per-request limit on the
 * Free plan. 20,000 is ~3-4 ms and only runs on login / password change, which are rate-limited.
 */
const enc = new TextEncoder();
const ITERATIONS = 20_000;
const MAX_ITERATIONS = 100_000;

export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 200;
const PLACEHOLDERS = ["change-me", "changeme", "password", "example", "your-password"];

/** Why a password isn't acceptable for the dashboard, or null when it is. */
export function validateNewPassword(pw: string): string | null {
  if (pw.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (pw.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  if (PLACEHOLDERS.some((p) => pw.toLowerCase().startsWith(p))) return "That looks like a placeholder. Choose something only you would know.";
  return null;
}

async function derive(pw: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, 256));
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${ITERATIONS}$${b64url(salt)}$${b64url(await derive(pw, salt, ITERATIONS))}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split("$");
  const iterations = Number(iter);
  if (scheme !== "pbkdf2" || !salt || !hash || !Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) return false;
  try {
    return await safeEqual(b64url(await derive(pw, b64urlDecode(salt), iterations)), hash);
  } catch {
    return false;
  }
}
