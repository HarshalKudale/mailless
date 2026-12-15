// Where in the dashboard you are, as two things: which view, and of which inbox (none means all of them). The sidebar
// changes either one and keeps the other, so both live in the address.

export type View = "insights" | "messages" | "starred" | "archived" | "spam" | "trash" | "failed";

export function pathFor(view: View, inbox?: string): string {
  if (view === "insights") return inbox ? `/insights/${inbox}` : "/insights";
  const base = inbox ? `/mail/inbox/${inbox}` : "/mail";
  return view === "messages" ? base : `${base}/${view}`;
}

/** `view` is null on pages that aren't a view of messages (settings). */
export function readPath(pathname: string): { view: View | null; inbox?: string } {
  const insights = pathname.match(/^\/insights(?:\/([^/]+))?\/?$/);
  if (insights) return { view: "insights", inbox: insights[1] };
  const mail = pathname.match(/^\/mail(?:\/inbox\/([^/]+))?(?:\/(starred|archived|spam|trash|failed))?\/?$/);
  if (mail) return { view: (mail[2] as View | undefined) ?? "messages", inbox: mail[1] };
  return { view: null, inbox: pathname.match(/^\/inboxes\/(?!new\b)([^/]+)/)?.[1] };
}
