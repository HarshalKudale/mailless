import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Archive, ArchiveRestore, BellRing, CheckCheck, FlaskConical, Forward, Inbox as InboxIcon, ListChecks, Loader2, Mail, MailOpen, Pause, RefreshCw, Search, ShieldAlert, ShieldCheck, SlidersHorizontal, Star, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { InboxDot } from "@/components/app-shell";
import { MessageAvatar } from "@/components/message-avatar";
import { IconAction, MessageReader } from "@/components/message-reader";
import { api, MAIL_KEYS, useApiMutation, useInboxes, useMessages, type Folder } from "@/lib/api";
import { SPAM_LABELS } from "@/lib/hints";
import { displaySubject, forwardedTo, listTime, senderOf, severityOf, snippetOf, TONE_CLASS } from "@/lib/message";
import { cn } from "@/lib/utils";
import type { InboxWithStats, MessageRecord } from "@shared/types";

const FOLDER_TITLES: Record<Folder, string> = { inbox: "All inboxes", starred: "Starred", spam: "Spam", archived: "All inboxes", all: "All inboxes" };
/** The tabs above the list, kept in `?view=`. "unread" is the inbox folder with a filter. */
const VIEWS = [["inbox", "Inbox"], ["unread", "Unread"], ["all", "All"], ["archived", "Archived"], ["spam", "Spam"]] as const;
type View = (typeof VIEWS)[number][0];

function folderFor(pathname: string): Folder {
  if (pathname.startsWith("/mail/spam")) return "spam";
  if (pathname.startsWith("/mail/starred")) return "starred";
  return "inbox";
}

type BulkAction = "read" | "unread" | "delete" | "spam" | "not_spam" | "archive" | "unarchive";

/** The whole mail client: a message list on the left, the open message on the right (one at a time on a phone). */
export default function MailPage() {
  const { inboxId } = useParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const pathFolder = folderFor(pathname);
  // Starred and Spam are already folders of their own; the tabs belong to an inbox (or all of them).
  const tabbed = pathFolder === "inbox";
  const view: View = (tabbed && VIEWS.find(([v]) => v === params.get("view"))?.[0]) || "inbox";
  const folder: Folder = !tabbed ? pathFolder : view === "unread" ? "inbox" : view;
  const selected = params.get("m");
  const inboxesQuery = useInboxes();
  const all = inboxesQuery.data;
  const inboxes = all?.inboxes ?? [];
  const inbox = inboxes.find((i) => i.id === inboxId);

  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const unreadOnly = view === "unread";
  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 250); return () => clearTimeout(t); }, [search]);
  // A different folder or inbox starts from a clean slate (and no stale open message).
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // "Select" mode shows a checkbox on every row, which is the only way to start a selection on a touch screen (there is no hover).
  const [selecting, setSelecting] = useState(false);
  const [confirmBulk, setConfirmBulk] = useState(false);
  useEffect(() => { setSearch(""); setPicked(new Set()); setSelecting(false); }, [pathname]);
  useEffect(() => { setPicked(new Set()); setSelecting(false); }, [view]);

  const filters = useMemo(
    () => ({ inbox: inboxId, folder, unread: unreadOnly || undefined, search: debounced || undefined }),
    [inboxId, folder, unreadOnly, debounced],
  );
  const list = useMessages(filters);
  const messages = list.data?.pages.flatMap((p) => p.messages) ?? [];

  // The message list is polled; the per-inbox counts aren't (see useInboxes). When a newer message turns up, refresh the counts.
  const qc = useQueryClient();
  const newest = list.data?.pages[0]?.messages[0]?.id;
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (seen.current && newest && newest !== seen.current) void qc.invalidateQueries({ queryKey: ["inboxes"] });
    seen.current = newest;
  }, [newest, qc]);
  const unreadTotal = inbox ? inbox.stats.unread : inboxes.reduce((n, i) => n + i.stats.unread, 0);

  const keep: Record<string, string> = view === "inbox" ? {} : { view };
  const open = (id: string | null) => setParams(id ? { ...keep, m: id } : keep, { replace: !id });
  const markAll = useApiMutation(() => api("/messages/read-all", { method: "POST", body: { inbox: inboxId } }), MAIL_KEYS);
  const bulk = useApiMutation((v: { ids: string[]; action: BulkAction }) => api<{ count: number }>("/messages/bulk", { method: "POST", body: v }), MAIL_KEYS);
  const runBulk = async (action: BulkAction) => {
    const ids = [...picked];
    try {
      // The server takes at most 200 at a time, so a long selection goes in batches.
      let count = 0;
      for (let i = 0; i < ids.length; i += 200) count += (await bulk.mutateAsync({ ids: ids.slice(i, i + 200), action })).count;
      if ((action === "delete" || action === "spam" || action === "not_spam" || action === "archive" || action === "unarchive") && selected && picked.has(selected)) open(null);
      setPicked(new Set()); setSelecting(false);
      if (action === "spam") toast.success(`${count} moved to Spam`);
      else if (action === "not_spam") toast.success(`${count} moved to the inbox`, count < ids.length ? { description: "Failed signature checks stay in Spam." } : undefined);
      else if (action === "archive" || action === "unarchive") toast.success(action === "archive" ? `${ids.length} archived` : `${ids.length} moved to the inbox`);
      else toast.success(action === "delete" ? `${ids.length} deleted` : `${ids.length} marked as ${action}`);
    } catch (e) { toast.error((e as Error).message); }
  };
  const togglePick = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const star = useApiMutation((v: { id: string; starred: boolean }) => api(`/messages/${v.id}`, { method: "PATCH", body: { starred: v.starred } }), MAIL_KEYS);

  // Someone landed on an inbox that was deleted (or a bad link): go back to the combined view.
  // (Not while the list is being refreshed: a cached list from before the inbox existed would bounce a brand-new inbox away.)
  const refreshing = inboxesQuery.isFetching;
  useEffect(() => { if (inboxId && all && !inbox && !refreshing) navigate("/mail", { replace: true }); }, [inboxId, all, inbox, refreshing, navigate]);

  const title = inbox ? inbox.name : FOLDER_TITLES[folder];
  const noInboxes = all && inboxes.length === 0;

  return (
    <div className="grid h-full min-h-0 md:grid-cols-[minmax(320px,400px)_1fr]">
      {/* ---- list ---- */}
      <section className={cn("flex min-h-0 flex-col border-r", selected && "hidden md:flex")} aria-label="Messages">
        <div className="shrink-0 space-y-2 border-b p-3">
          {picked.size > 0 || selecting ? (
            <div className="flex items-center gap-1" role="toolbar" aria-label="Selected messages">
              <IconAction label="Clear selection" onClick={() => { setPicked(new Set()); setSelecting(false); }}><X /></IconAction>
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{picked.size > 0 ? `${picked.size} selected` : "Select messages"}</span>
              <Button variant="ghost" size="sm" onClick={() => setPicked(new Set(messages.filter((m) => folder === "spam" || m.status === "received").map((m) => m.id)))}>Select all loaded</Button>
              {folder !== "spam" && <IconAction label="Mark as read" disabled={bulk.isPending || picked.size === 0} onClick={() => void runBulk("read")}><MailOpen /></IconAction>}
              {folder !== "spam" && <IconAction label="Mark as unread" disabled={bulk.isPending || picked.size === 0} onClick={() => void runBulk("unread")}><Mail /></IconAction>}
              {folder !== "spam" && <IconAction label="Mark as spam" disabled={bulk.isPending || picked.size === 0} onClick={() => void runBulk("spam")}><ShieldAlert /></IconAction>}
              {folder !== "spam" && folder !== "archived" && <IconAction label="Archive" disabled={bulk.isPending || picked.size === 0} onClick={() => void runBulk("archive")}><Archive /></IconAction>}
              {folder === "archived" && <IconAction label="Move to inbox" disabled={bulk.isPending || picked.size === 0} onClick={() => void runBulk("unarchive")}><ArchiveRestore /></IconAction>}
              {folder === "spam" && <IconAction label="Not spam" disabled={bulk.isPending || picked.size === 0} onClick={() => void runBulk("not_spam")}><ShieldCheck /></IconAction>}
              <IconAction label="Delete selected" disabled={bulk.isPending || picked.size === 0} onClick={() => setConfirmBulk(true)}><Trash2 /></IconAction>
            </div>
          ) : (
          <div className="flex items-center gap-2">
            <h1 className="min-w-0 flex-1 truncate text-base font-semibold">
              {inbox && <InboxDot id={inbox.id} paused={inbox.status === "paused"} className="mr-2 inline-block align-middle" />}
              {title}
              {folder === "inbox" && unreadTotal > 0 && <span className="ml-2 text-sm font-normal text-muted-foreground">{unreadTotal} unread</span>}
            </h1>
            <IconAction label="Select messages" onClick={() => setSelecting(true)}><ListChecks /></IconAction>
            <IconAction label="Refresh" onClick={() => list.refetch()}><RefreshCw className={cn(list.isFetching && "animate-spin")} /></IconAction>
            {folder === "inbox" && (
              <IconAction label="Mark all as read" disabled={markAll.isPending || unreadTotal === 0} onClick={async () => { try { await markAll.mutateAsync(undefined as never); toast.success("All marked as read"); } catch (e) { toast.error((e as Error).message); } }}><CheckCheck /></IconAction>
            )}
            {inbox && <IconAction label="Inbox settings" to={`/inboxes/${inbox.id}`}><SlidersHorizontal /></IconAction>}
          </div>
          )}
          {tabbed && (
            <Tabs value={view} onValueChange={(v) => setParams(v === "inbox" ? {} : { view: v })}>
              <TabsList className="w-full">{VIEWS.map(([v, label]) => <TabsTrigger key={v} value={v} className="text-xs">{label}</TabsTrigger>)}</TabsList>
            </Tabs>
          )}
          <div className="flex items-center gap-2">
            <InputGroup className="flex-1">
              <InputGroupAddon><Search /></InputGroupAddon>
              <InputGroupInput placeholder={`Search ${title.toLowerCase()}`} value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search messages" />
            </InputGroup>
          </div>
          {inbox && <InboxStrip inbox={inbox} />}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto" role="list">
          {list.isLoading && <div className="space-y-px">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-[76px] rounded-none" />)}</div>}
          {list.error && <p className="p-6 text-center text-sm text-destructive">{list.error.message}</p>}
          {!list.isLoading && !list.error && messages.length === 0 && <EmptyState folder={folder} inbox={inbox} searching={!!debounced || unreadOnly} noInboxes={!!noInboxes} />}
          {messages.map((m) => (
            <Row key={m.id} m={m} active={m.id === selected} showInbox={!inboxId} inboxes={inboxes} checked={picked.has(m.id)} anyPicked={picked.size > 0 || selecting} onCheck={() => togglePick(m.id)}
              onOpen={() => open(m.id)} onStar={() => star.mutate({ id: m.id, starred: !m.starred })} />
          ))}
          {list.hasNextPage && (
            <div className="p-3 text-center">
              <Button variant="outline" size="sm" onClick={() => list.fetchNextPage()} disabled={list.isFetchingNextPage}>{list.isFetchingNextPage && <Loader2 className="animate-spin" />} Load older</Button>
            </div>
          )}
        </div>
      </section>

      <AlertDialog open={confirmBulk} onOpenChange={setConfirmBulk}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Delete {picked.size} {picked.size === 1 ? "message" : "messages"}?</AlertDialogTitle><AlertDialogDescription>They're removed from your database for good. Email copies that were already sent aren't affected.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={() => void runBulk("delete")}>Delete</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ---- reader ---- */}
      <section className={cn("min-h-0 min-w-0 bg-muted/20", !selected && "hidden md:block")} aria-label="Message">
        {selected
          ? <MessageReader key={selected} id={selected} inboxes={inboxes} onClose={() => open(null)} />
          : <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground"><InboxIcon className="size-10 opacity-40" /><p className="text-sm">Select a message to read it.</p></div>}
      </section>
    </div>
  );
}

/** What this inbox does with a message besides keeping it, in one line. */
function InboxStrip({ inbox }: { inbox: InboxWithStats }) {
  const fwd = inbox.forward_enabled && inbox.forward_to.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {inbox.status === "paused" && <Badge variant="outline" className="gap-1"><Pause className="size-3" />Paused</Badge>}
      <span className="inline-flex items-center gap-1"><Forward className="size-3" />{fwd ? `${inbox.forward_rules.length ? "Matching messages" : "Copies"} emailed to ${inbox.forward_to.length === 1 ? inbox.forward_to[0] : `${inbox.forward_to.length} addresses`}` : "Messages stay here (no email copies)"}</span>
      {inbox.stats.destinations > 0 && <span className="inline-flex items-center gap-1"><BellRing className="size-3" />Also sent to {inbox.stats.destinations} {inbox.stats.destinations === 1 ? "destination" : "destinations"}</span>}
      {inbox.stats.destination_failed > 0 && <Link to={`/inboxes/${inbox.id}?tab=forward`} className="inline-flex items-center gap-1 text-destructive hover:underline"><AlertTriangle className="size-3" />{inbox.stats.destination_failed} destination {inbox.stats.destination_failed === 1 ? "is" : "are"} failing</Link>}
      {inbox.stats.forward_failed > 0 && <span className="inline-flex items-center gap-1 text-destructive"><AlertTriangle className="size-3" />{inbox.stats.forward_failed} copy failed</span>}
    </div>
  );
}

function Row({ m, active, showInbox, inboxes, checked, anyPicked, onCheck, onOpen, onStar }: { m: MessageRecord; active: boolean; showInbox: boolean; inboxes: InboxWithStats[]; checked: boolean; anyPicked: boolean; onCheck: () => void; onOpen: () => void; onStar: () => void }) {
  const who = senderOf(m);
  const sev = severityOf(m);
  const unread = m.status === "received" && !m.read;
  const sentTo = forwardedTo(m);
  const spam = m.status !== "received";
  const inbox = showInbox ? inboxes.find((i) => i.id === m.inbox_id) : undefined;
  return (
    <div
      role="listitem" tabIndex={0} aria-current={active} data-unread={unread || undefined}
      onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
      className={cn(
        "group relative flex cursor-pointer gap-3 border-b px-3 py-3 outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50",
        active && "bg-accent hover:bg-accent", unread && !active && "bg-primary/[0.04]",
      )}
    >
      {unread && <span aria-label="Unread" className="absolute left-1 top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-primary" />}
      <div className="relative size-9 shrink-0" onClick={(e) => e.stopPropagation()}>
        <div className={cn("transition-opacity", (checked || anyPicked) ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0")}><MessageAvatar message={m} /></div>
        <Checkbox checked={checked} onCheckedChange={onCheck} aria-label={`Select message from ${who.label}`}
          className={cn("absolute left-2.5 top-2.5 transition-opacity", (checked || anyPicked) ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")} />
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-baseline gap-2">
          <span className={cn("min-w-0 flex-1 truncate text-sm", unread ? "font-semibold" : "font-medium text-foreground/90")}>{who.label}</span>
          <time className={cn("shrink-0 text-xs tabular-nums", unread ? "font-medium text-foreground" : "text-muted-foreground")} dateTime={new Date(m.created_at).toISOString()}>{listTime(m.created_at)}</time>
        </div>
        <div className={cn("truncate text-sm", unread ? "font-medium" : "text-foreground/80")}>{displaySubject(m) || <span className="text-muted-foreground">(no subject)</span>}</div>
        <div className="truncate text-xs text-muted-foreground">{snippetOf(m) || "—"}</div>
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 empty:hidden">
          {inbox && <span className="inline-flex items-center gap-1 rounded-md border px-1.5 py-px text-[11px] text-muted-foreground"><InboxDot id={inbox.id} className="size-1.5" />{inbox.name}</span>}
          {sev && <Badge variant="outline" className={cn("px-1.5 py-0 text-[11px]", TONE_CLASS[sev.tone])}>{sev.label}</Badge>}
          {spam && <Badge variant="outline" className="gap-1 px-1.5 py-0 text-[11px] text-destructive"><ShieldAlert className="size-3" />{SPAM_LABELS[m.error_code ?? ""] ?? "Blocked"}</Badge>}
          {m.is_test && <Badge variant="outline" className="gap-1 px-1.5 py-0 text-[11px]"><FlaskConical className="size-3" />test</Badge>}
          {m.archived && <Badge variant="outline" className="gap-1 px-1.5 py-0 text-[11px] text-muted-foreground"><Archive className="size-3" />archived</Badge>}
          {m.forward_status === "failed" && <Badge variant="outline" className="gap-1 px-1.5 py-0 text-[11px] text-destructive"><AlertTriangle className="size-3" />copy failed</Badge>}
          {sentTo.length > 0 && <Badge variant="outline" title={`Forwarded to ${sentTo.join(", ")}`} className="max-w-full gap-1 px-1.5 py-0 text-[11px] text-muted-foreground"><Forward className="size-3" /><span className="truncate">{sentTo.join(", ")}</span></Badge>}
        </div>
      </div>
      {!spam && (
        <button
          type="button" aria-label={m.starred ? "Remove star" : "Star"} title={m.starred ? "Remove star" : "Star"}
          onClick={(e) => { e.stopPropagation(); onStar(); }}
          className={cn("mt-5 h-fit shrink-0 rounded p-1 text-muted-foreground hover:text-foreground", !m.starred && "opacity-0 focus-visible:opacity-100 group-hover:opacity-100")}
        >
          <Star className={cn("size-4", m.starred && "fill-amber-400 text-amber-500")} />
        </button>
      )}
    </div>
  );
}

function EmptyState({ folder, inbox, searching, noInboxes }: { folder: Folder; inbox?: InboxWithStats; searching: boolean; noInboxes: boolean }) {
  let title = "Nothing here yet";
  let text = "";
  if (searching) { title = "No matches"; text = "Try a different search or tab."; }
  else if (noInboxes) { title = "Create your first inbox"; text = "An inbox gives you an address your contact form can post to. Messages show up here."; }
  else if (folder === "spam") { title = "No spam"; text = "Messages caught by spam protection land here, never in your inbox."; }
  else if (folder === "starred") { title = "No starred messages"; text = "Star a message to find it again quickly."; }
  else if (folder === "archived") { title = "Nothing archived"; text = "Archive a message to move it out of the inbox without deleting it."; }
  else if (inbox) { title = "No messages yet"; text = "Send one from your site, or send a test from this inbox's settings."; }
  else { text = "Messages from all your inboxes show up here."; }
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
      <InboxIcon className="size-9 text-muted-foreground/50" />
      <p className="font-medium">{title}</p>
      <p className="max-w-xs text-sm text-muted-foreground">{text}</p>
      {noInboxes && <Button asChild size="sm" className="mt-2"><Link to="/inboxes/new">New inbox</Link></Button>}
      {inbox && !searching && folder === "inbox" && <Button asChild size="sm" variant="outline" className="mt-2"><Link to={`/inboxes/${inbox.id}`}>Open inbox settings</Link></Button>}
    </div>
  );
}
