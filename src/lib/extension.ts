// The dashboard's side of worker/extension.ts: what another project, with accounts of its own, puts in place of core's.

import { createContext, useContext, type ComponentType } from "react";
import type { PlanUsage, SessionInfo } from "@shared/types";

export interface UiExtension {
  /** Everything someone who isn't signed in sees, including the pages for signing in. */
  SignedOut: ComponentType<{ session: SessionInfo }>;
  /** Shown on the Cloudflare settings tab instead of the token form, when the server says it is available. */
  CloudflareConnect?: ComponentType<{ returnTo: string | null }>;
  /** Shown under the plan and its usage in Account settings: changing plan, billing. */
  PlanActions?: ComponentType<{ usage: PlanUsage }>;
}

export const UiExtensionContext = createContext<UiExtension | undefined>(undefined);
export const useUiExtension = () => useContext(UiExtensionContext);
