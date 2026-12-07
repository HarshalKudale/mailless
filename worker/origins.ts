/** Normalises a user-entered origin to `scheme://host[:port]` or `scheme://*.host`. Returns null if invalid. */
export function normalizeOrigin(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw === "*" || raw === "null") return null;
  const wildcard = /^(https?):\/\/\*\.([a-z0-9.-]+)$/i.exec(raw);
  if (wildcard) {
    const host = wildcard[2].toLowerCase();
    if (!host.includes(".") || host.startsWith(".") || host.endsWith(".")) return null;
    return `${wildcard[1].toLowerCase()}://*.${host}`;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname || u.username || u.password) return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function originAllowed(origin: string, allowed: string[]): boolean {
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  const norm = o.origin.toLowerCase();
  for (const a of allowed) {
    if (a === norm) return true;
    const m = /^(https?):\/\/\*\.(.+)$/.exec(a);
    if (m && o.protocol === `${m[1]}:` && !o.port && o.hostname.toLowerCase().endsWith("." + m[2])) return true;
  }
  return false;
}

/** The browser-reported origin of a request, falling back to Referer for plain form posts. */
export function requestOrigin(req: Request): string | null {
  const origin = req.headers.get("Origin");
  if (origin && origin !== "null") return origin;
  const ref = req.headers.get("Referer");
  if (ref) {
    try {
      return new URL(ref).origin;
    } catch {
      return null;
    }
  }
  return null;
}
