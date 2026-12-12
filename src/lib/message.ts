import { githubView, sourceOf, toData } from "@shared/message-view";
import { severityFromFields, type Tone } from "@shared/severity";
import type { MessageRecord } from "@shared/types";

const field = (m: MessageRecord, re: RegExp) => m.payload.find(([k, v]) => re.test(k) && v.trim())?.[1].trim() ?? "";

/** A webhook often sends its sender as an object (GitHub's `sender`): show who it names, not the whole thing. */
function nameIn(value: string): string {
  if (!value.startsWith("{") && !/^(login|name|full_name): /.test(value)) return value;
  return value.match(/^\s*"?(?:login|name|full_name)"?: "?([^"\n]+)/m)?.[1] ?? "";
}

/** Who a message is from, as far as the form told us: the name field, and the visitor's email (the reply-to). */
export function senderOf(m: MessageRecord): { name: string; email: string; label: string } {
  const email = m.reply_to ?? field(m, /e-?mail/i);
  let name = field(m, /^(full[ _-]?)?name$/i) || [field(m, /^first[ _-]?name$/i), field(m, /^last[ _-]?name$/i)].filter(Boolean).join(" ");
  // A webhook has no visitor: the thing that sent it is the "sender" (a `source`/`service` field, else the inbox).
  if (!name && !email && m.inbox_kind && m.inbox_kind !== "form") name = nameIn(field(m, /^(source|service|app|bot|sender|from|host|system)$/i)) || m.inbox_name || "";
  return { name, email, label: name || email || "Anonymous" };
}

export type { Tone };

/** Everywhere a message actually got to: the email addresses, then the chat / push destinations by name. */
export function forwardedTo(m: MessageRecord): string[] {
  return [...(m.forward_status === "sent" ? m.forward_to : []), ...m.deliveries.filter((d) => d.status === "sent").map((d) => d.name)];
}

/** A status word an automation put in the message, for a coloured badge: a top-level field, or a GitHub event's result. Not for forms. */
export function severityOf(m: MessageRecord): { label: string; tone: Tone } | null {
  if (m.inbox_kind === "form") return null;
  return severityFromFields(m.payload) ?? (sourceOf(m) === "github" ? githubView(m).status : null);
}

export const TONE_CLASS: Record<Tone, string> = {
  danger: "border-destructive/40 text-destructive",
  warn: "border-amber-500/40 text-amber-600 dark:text-amber-400",
  success: "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
  info: "text-muted-foreground",
};

/** The field that holds the actual message, by its usual names. */
export const BODY_FIELD = /^(message|body|text|report|summary|comments?|details|question|feedback|description|content|markdown)$/i;

/** The actual message: the usual field names first, otherwise (when there must be one) the longest value. */
export function bodyOf(m: MessageRecord, orLongest = true): string {
  const named = field(m, BODY_FIELD);
  if (named || !orLongest) return named;
  return m.payload.map(([, v]) => v).sort((a, b) => b.length - a.length)[0] ?? "";
}

/** The second line of a list row: words, never a blob of JSON. */
export function snippetOf(m: MessageRecord, max = 140): string {
  const source = sourceOf(m);
  let line: string;
  if (source === "github") {
    const v = githubView(m);
    line = [v.repo, v.body].filter(Boolean).join(" · ");
  } else if (source === "form") {
    line = bodyOf(m);
  } else {
    line = bodyOf(m, false);
    if (!line || (source === "data" && /^\s*[[{]/.test(line))) {
      line = toData(m.payload, m.content_type).map(([k, v]) => (typeof v === "object" ? `${k} {…}` : `${k}: ${String(v)}`)).join(" · ");
    }
  }
  return line.replace(/\s+/g, " ").slice(0, max);
}

/** Two letters for the avatar. */
export function initials(label: string): string {
  const parts = label.replace(/@.*$/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

/** A stable hue from a string, so each person/inbox keeps its colour. */
export function hueOf(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

/** Gmail-style: time today, "Mon 3" this week, otherwise the date. */
export function listTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const days = (now.getTime() - ms) / 86400_000;
  if (days < 6) return d.toLocaleDateString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }).replace(",", "");
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

export const fullTime = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });

/** The subject without a leading "[Inbox name] ", which the inbox label already says (it stays in the forwarded email). */
export function displaySubject(m: MessageRecord): string {
  const prefix = m.inbox_name ? `[${m.inbox_name}] ` : "";
  const subject = prefix && m.subject.startsWith(prefix) ? m.subject.slice(prefix.length) : m.subject;
  // GitHub events stored before they got their own subject.
  return subject === "New message" && sourceOf(m) === "github" ? githubView(m).title : subject;
}
