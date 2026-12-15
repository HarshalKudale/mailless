import { localPath } from "@shared/local-path";

/** Only ever go back to a page inside this app, never to a link someone put in the address bar. */
export const safeReturn = localPath;

/** Account settings → Email providers, remembering the page that asked for it so setup can send you straight back. */
export function providerSetupLink(returnTo: string): string {
  return `/settings?tab=providers&return=${encodeURIComponent(returnTo)}`;
}

/** Account settings → Email destinations: the list of addresses email goes to. */
export const destinationsLink = "/settings?tab=destinations";
