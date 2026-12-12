// Plain http only on your own network. Anywhere else, a password, a session cookie or an API key would cross the
// internet readable, so a page is sent to its https address and anything else is refused before it is read.

/** Names only a home or office network answers to. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".lan", ".home", ".internal", ".home.arpa", ".localdomain", ".intranet", ".corp"];

/**
 * localhost, a one-word name, a local network name (`nas.lan`), or a loopback or private address: a MailLess on your
 * own machine or network.
 */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (/^[a-z0-9-]+$/.test(host) && !/^\d+$/.test(host)) return true; // "nas", "raspberrypi"
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host); // IPv6 unique-local and link-local
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** A response for a plain-http request that shouldn't be served, or null to go on. */
export function plainHttp(request: Request): Response | null {
  const url = new URL(request.url);
  if (url.protocol !== "http:" || isLocalHost(url.hostname)) return null;
  if (request.method === "GET" || request.method === "HEAD") {
    url.protocol = "https:";
    return Response.redirect(url.toString(), 308);
  }
  return Response.json(
    { ok: false, error: { code: "https_required", message: `Use https://${url.host}${url.pathname}. Plain http isn't accepted.` } },
    { status: 403 },
  );
}

/** Tells browsers to use https from now on. Only on https answers, and never for subdomains this Worker doesn't serve. */
export function withHsts(request: Request, response: Response): Response {
  if (new URL(request.url).protocol !== "https:" || response.headers.has("Strict-Transport-Security")) return response;
  const out = new Response(response.body, response);
  out.headers.set("Strict-Transport-Security", "max-age=31536000");
  return out;
}
