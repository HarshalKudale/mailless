// The dashboard's side of worker/extension.ts: what another project, with accounts of its own, puts in place of core's.

import { createContext, useContext, type ComponentType } from "react";
import type { PlanUsage, SessionInfo } from "@shared/types";

export interface PlanProps {
  usage: PlanUsage;
  /** How many inboxes there are. */
  inboxes: number;
  maxBytes: number;
}

export interface UiExtension {
  /** Everything someone who isn't signed in sees, including the pages for signing in. */
  SignedOut: ComponentType<{ session: SessionInfo }>;
  /** The Cloudflare section of Account settings instead of the token form, when the server says it is available. */
  CloudflareConnect?: ComponentType<{ returnTo: string | null }>;
  /** The "Plan and billing" section of Account settings. */
  Plan?: ComponentType<PlanProps>;
  /** How the signed-in person gets in: shown under their profile in Account settings. */
  SignInMethods?: ComponentType;
  /** Deleting the account and everything in it: shown under the sign-in methods in Account settings. */
  DeleteAccount?: ComponentType;
  /** A signed-in page at `/pricing`. */
  Pricing?: ComponentType;
  /** Marks what in Account settings needs a bigger plan, such as "Pro". */
  paidNote?: string;
}

export const UiExtensionContext = createContext<UiExtension | undefined>(undefined);
export const useUiExtension = () => useContext(UiExtensionContext);
