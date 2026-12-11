import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** `beside` keeps a small action next to the title on a phone, where actions otherwise get a row of their own. */
export function PageHeader({ title, description, actions, beside }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; beside?: boolean }) {
  return (
    <div className={cn("rise flex gap-3 sm:flex-row sm:items-end sm:justify-between", beside ? "items-start justify-between" : "flex-col")}>
      <div className="min-w-0 space-y-1">
        <h1 className="truncate text-[28px] leading-tight font-semibold tracking-[-0.02em]">{title}</h1>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
