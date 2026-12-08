import { localPath } from "@shared/local-path";

/** Only ever go back to a page inside this app, never to a link someone put in the address bar. */
export const safeReturn = localPath;

/** Account settings → the provider's tab, remembering the page that asked for it so setup can send you straight back. */
export function providerSetupLink(provider: "cloudflare" | "resend", returnTo: string): string {
  return `/settings?tab=${provider}&return=${encodeURIComponent(returnTo)}`;
}
