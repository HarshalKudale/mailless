import { inboxHue } from "@/components/inbox-dot";
import { cn } from "@/lib/utils";
import type { MessageRecord } from "@shared/types";

/** A round initial in its inbox's colour, like the avatar next to a message in a mail client. */
export function MessageAvatar({ message, className }: { message: MessageRecord; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-9 shrink-0 select-none items-center justify-center rounded-full text-xs font-semibold",
        "bg-[oklch(0.7_0.12_var(--h)/0.22)] text-[oklch(0.42_0.14_var(--h))] dark:text-[oklch(0.85_0.11_var(--h))]",
        className,
      )}
      style={{ "--h": inboxHue(message.inbox_id) } as React.CSSProperties}
    >
      {(message.inbox_name ?? "?").slice(0, 1).toUpperCase()}
    </span>
  );
}
