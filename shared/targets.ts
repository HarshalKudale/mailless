// Where an inbox's messages can be relayed to: each email address, and each destination (chat, push, webhook).

import type { Inbox } from "./types";

const EMAIL_PREFIX = "email:";
export const emailTargetId = (address: string) => EMAIL_PREFIX + address;
/** The address behind a target id, or null when it names a destination. */
export const addressOfTarget = (id: string): string | null => (id.startsWith(EMAIL_PREFIX) ? id.slice(EMAIL_PREFIX.length) : null);

export interface EmailTarget {
  id: string;
  address: string;
  mode: "all" | "rule_only";
  enabled: boolean;
}

type Forwarding = Pick<Inbox, "forward_enabled" | "forward_to" | "forward_modes">;

export function emailTargets(inbox: Forwarding): EmailTarget[] {
  return inbox.forward_to.map((address) => {
    const set = inbox.forward_modes?.[address];
    return { id: emailTargetId(address), address, mode: set?.mode ?? "all", enabled: inbox.forward_enabled && !set?.off };
  });
}

/** The addresses email can go to at all: those switched on. */
export const emailRecipients = (inbox: Forwarding): string[] => emailTargets(inbox).filter((t) => t.enabled).map((t) => t.address);
