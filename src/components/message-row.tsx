import { useState } from "react";
import { Check, Star } from "lucide-react";
import { MessageAvatar } from "@/components/message-avatar";
import { SPAM_LABELS } from "@/lib/hints";
import { displaySubject, forwardedTo, listTime, senderOf, severityOf, snippetOf } from "@/lib/message";
import { cn } from "@/lib/utils";
import type { MessageRecord } from "@shared/types";

const TONE_TEXT = { danger: "text-destructive", warn: "text-amber-600 dark:text-amber-400", success: "text-ok", info: "" };

/** Whether a copy of this message is failing to get somewhere. */
export const relayFailed = (m: MessageRecord) => m.status === "received" && (m.forward_status === "failed" || m.deliveries.some((d) => d.status === "failed"));

/** One message in the list. Its avatar is also the checkbox: it turns over when picked. */
export function MessageRow({ m, index, grows, leaving, active, inboxName, checked, selecting, onCheck, onOpen, onStar }: {
  m: MessageRecord; index: number; grows: boolean; leaving: boolean; active: boolean; inboxName?: string; checked: boolean; selecting: boolean;
  onCheck: () => void; onOpen: () => void; onStar: () => void;
}) {
  const who = senderOf(m);
  const sev = severityOf(m);
  const unread = m.status === "received" && !m.read;
  const spam = m.status !== "received";
  const sentTo = forwardedTo(m);
  const [popped, setPopped] = useState(false);
  // How a row arrives is settled when it does: opening room for itself in a list already there, or rising with the first one.
  const [arrival] = useState(() => (grows ? { grows } : { grows, delay: `${Math.min(index, 10) * 40}ms` }));
  // A row on its way out keeps the look it had, whatever the list it is leaving for would show.
  const [box, setBox] = useState(inboxName);
  if (!leaving && box !== inboxName) setBox(inboxName);
  const notes: [string, string][] = [
    ...(box ? [[box, ""] as [string, string]] : []),
    ...(sev ? [[sev.label, TONE_TEXT[sev.tone]] as [string, string]] : []),
    ...(spam ? [[SPAM_LABELS[m.error_code ?? ""] ?? "Blocked", "text-destructive"] as [string, string]] : []),
    ...(m.is_test ? [["test", ""] as [string, string]] : []),
    ...(m.archived ? [["archived", ""] as [string, string]] : []),
    ...(relayFailed(m) ? [["Relay failed", "text-destructive"] as [string, string]] : []),
    ...(sentTo.length ? [[`Relayed to ${sentTo.join(", ")}`, ""] as [string, string]] : []),
  ];

  return (
    <div role="listitem" className={cn("grid transition-[grid-template-rows,opacity,translate,visibility] duration-400 ease-fluid", leaving ? "pointer-events-none invisible -translate-x-6 grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]", arrival.grows && "starting:-translate-x-6 starting:grid-rows-[0fr] starting:opacity-0")}>
      <div className="min-h-0 overflow-hidden">
        <div
          tabIndex={0} aria-current={active} data-unread={unread || undefined}
          onClick={onOpen} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onOpen(); } }}
          className={cn(!arrival.grows && "rise", "flex cursor-pointer items-start gap-2.5 border-b pr-1 pl-2 outline-none transition-colors duration-250 hover:bg-muted focus-visible:bg-muted", active || checked ? "bg-muted" : m.is_test && "bg-tint")}
          style={{ animationDelay: arrival.delay }}
        >
          <button type="button" aria-label={`Select message from ${who.label}`} aria-pressed={checked} onClick={(e) => { e.stopPropagation(); onCheck(); }} className="relative mt-2.5 size-11 shrink-0 cursor-pointer rounded-full outline-none transition-transform focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95">
            <span className={cn("absolute inset-1 transition-all duration-300", checked && "[transform:rotateY(90deg)] opacity-0")}>
              <MessageAvatar message={m} className={cn("size-9", selecting && "ring-2 ring-primary/50 ring-offset-2 ring-offset-card")} />
            </span>
            <span aria-hidden className={cn("absolute inset-1 grid place-items-center rounded-full bg-primary text-primary-foreground transition-all duration-300", !checked && "[transform:rotateY(-90deg)] opacity-0")}><Check className="size-4.5" strokeWidth={3} /></span>
          </button>
          <div className="min-w-0 flex-1 space-y-0.5 py-3">
            <div className="flex items-center gap-[7px]">
              <span aria-label={unread ? "Unread" : undefined} className={cn("size-[7px] shrink-0 rounded-full bg-primary transition-all duration-350", !unread && "-ml-3.5 scale-0")} />
              <span className={cn("min-w-0 flex-1 truncate text-sm", unread && "font-semibold")}>{who.label}</span>
              <time className="shrink-0 text-xs text-muted-foreground tabular-nums" dateTime={new Date(m.created_at).toISOString()}>{listTime(m.created_at)}</time>
            </div>
            <div className={cn("truncate text-sm", unread && "font-medium")}>{displaySubject(m) || <span className="text-muted-foreground">(no subject)</span>}</div>
            <div className="truncate text-xs text-muted-foreground">{snippetOf(m) || "—"}</div>
            {notes.length > 0 && (
              <div className="truncate pt-0.5 text-[11px] text-muted-foreground" title={notes.map(([t]) => t).join(" · ")}>
                {notes.map(([text, tone], i) => <span key={i}>{i > 0 && " · "}<span className={tone}>{text}</span></span>)}
              </div>
            )}
          </div>
          {!spam && (
            <button
              type="button" aria-label={m.starred ? "Remove star" : "Star"} title={m.starred ? "Remove star" : "Star"}
              onClick={(e) => { e.stopPropagation(); setPopped(!m.starred); onStar(); }}
              className={cn("mt-7 grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg outline-none transition-[color,transform] focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95", m.starred ? "text-star" : "text-muted-foreground hover:text-foreground")}
            >
              <Star className={cn("size-[17px]", m.starred && "fill-current", m.starred && popped && "pop")} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Rows still to come. */
export function MessageSkeletons() {
  return (
    <div aria-label="Loading messages">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex gap-3 border-b px-3 py-4">
          <span className="size-9 shrink-0 rounded-full bg-muted" />
          <span className="flex flex-1 flex-col gap-2.5"><span className="sheen h-[11px] w-[46%] rounded-md" /><span className="sheen h-[11px] w-[82%] rounded-md" /></span>
        </div>
      ))}
    </div>
  );
}
