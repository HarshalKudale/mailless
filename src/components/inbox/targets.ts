import { emailTargets } from "@shared/targets";
import type { Destination, DestinationType, Inbox } from "@shared/types";

export const RELAY_NAMES: Record<DestinationType, string> = { discord: "Discord", slack: "Slack", telegram: "Telegram", ntfy: "ntfy", webhook: "Webhook" };

/** One place messages can go, as the dashboard shows it: an email address, or a destination. */
export type Target = { id: string; name: string; mode: "all" | "rule_only"; enabled: boolean } & (
  | { type: "email"; address: string; destination?: undefined }
  | { type: DestinationType; address?: undefined; destination: Destination }
);

export function targetsOf(inbox: Inbox, destinations: Destination[]): Target[] {
  return [
    ...emailTargets(inbox).map((t): Target => ({ ...t, name: t.address, type: "email" })),
    ...destinations.map((d): Target => ({
      id: d.id, mode: d.mode, enabled: d.enabled, type: d.type, destination: d,
      name: d.name.toLowerCase() === RELAY_NAMES[d.type].toLowerCase() ? d.name : `${RELAY_NAMES[d.type]} · ${d.name}`,
    })),
  ];
}
