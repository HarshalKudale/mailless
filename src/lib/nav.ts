/** Only ever go back to a page inside this app, never to a link someone put in the address bar. */
export function safeReturn(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return null;
  return raw;
}

/** Account settings → the provider's tab, remembering the page that asked for it so setup can send you straight back. */
export function providerSetupLink(provider: "cloudflare" | "resend", returnTo: string): string {
  return `/settings?tab=${provider}&return=${encodeURIComponent(returnTo)}`;
}
