import { hueOf } from "@/lib/message";
import { cn } from "@/lib/utils";

/** Eight well-separated hues, so two inboxes rarely look alike (a free hash over 360 degrees often lands two blues side by side). */
const INBOX_HUES = [25, 150, 250, 330, 85, 200, 290, 5];
export const inboxHue = (id: string) => INBOX_HUES[hueOf(id) % INBOX_HUES.length];

/** The little colour dot that tells inboxes apart, the way labels do in a mail client. */
export function InboxDot({ id, paused, className }: { id: string; paused?: boolean; className?: string }) {
  return <span className={cn("size-2.5 shrink-0 rounded-full", className)} style={{ background: paused ? "var(--muted-foreground)" : `oklch(0.7 0.15 ${inboxHue(id)})`, opacity: paused ? 0.4 : 1 }} />;
}
