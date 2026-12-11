import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Archive, ArchiveRestore, BellRing, CheckCheck, Forward, Inbox as InboxIcon, ListChecks, Loader2, Mail, MailOpen, Pause, RefreshCw, RotateCw, Search, ShieldAlert, ShieldCheck, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { InboxDot } from "@/components/inbox-dot";
import { MessageRow, MessageSkeletons } from "@/components/message-row";
import { IconAction, MessageReader } from "@/components/message-reader";
import { Segmented } from "@/components/segmented";
import { useLeaving } from "@/hooks/use-leaving";
import { api, MAIL_KEYS, useApiMutation, useInboxes, useMessages, type Folder } from "@/lib/api";
import { pathFor, readPath, type View } from "@/lib/scope";
import { cn } from "@/lib/utils";
import type { InboxWithStats, MessageRecord } from "@shared/types";

const TITLES: Record<Exclude<View, "insights">, string> = { messages: "Messages", starred: "Starred", spam: "Spam", failed: "Relay failed" };
/** The tabs above the messages, kept in `?view=`. "unread" is the inbox folder with a filter. */
const TABS = [["inbox", "Inbox"], ["unread", "Unread"], ["all", "All"], ["archived", "Archived"]] as const;
type Tab = (typeof TABS)[number][0];

type BulkAction = "read" | "unread" | "delete" | "spam" | "not_spam" | "archive" | "unarchive";

/** Where a message's failing relays go, as the replay endpoint names them. */
const failingTargets = (m: MessageRecord) => [
  ...(m.forward_status === "failed" ? ["email"] : []),
  ...m.deliveries.flatMap((d) => (d.status === "failed" && d.relay_id ? [d.relay_id] : [])),
];

/** The whole mail client: a message list on the left, the open message on the right (one at a time on a phone). */
export default function MailPage() {
  const { inboxId } = useParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const here = readPath(pathname).view;
  const view = here && here !== "insights" ? here : "messages";
  // Only Messages has tabs: Starred, Spam and Relay failed are already their own places.
  const tabbed = view === "messages";
  const tab: Tab = (tabbed && TABS.find(([v]) => v === params.get("view"))?.[0]) || "inbox";
  const folder: Folder = !tabbed ? view : tab === "unread" ? "inbox" : tab;
  const selected = params.get("m");
  const inboxesQuery = useInboxes();
  const all = inboxesQuery.data;
  const inboxes = all?.inboxes ?? [];
  const inbox = inboxes.find((i) => i.id === inboxId);
  // The line about an inbox is still there to be seen folding away after it is left.
  const [stripFor, setStripFor] = useState(inbox);
  if (inbox && stripFor !== inbox) setStripFor(inbox);

  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const unreadOnly = tabbed && tab === "unread";
  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 250); return () => clearTimeout(t); }, [search]);
  // A different folder or inbox starts from a clean slate (and no stale open message).
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // "Select" mode rings every avatar, so it's plain that tapping one picks it.
  const [selecting, setSelecting] = useState(false);
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => { setSearch(""); setDebounced(""); setPicked(new Set()); setSelecting(false); }, [pathname]);
  useEffect(() => { setPicked(new Set()); setSelecting(false); }, [tab]);

  const filters = useMemo(
    () => ({ inbox: inboxId, folder, unread: unreadOnly || undefined, search: debounced || undefined }),
    [inboxId, folder, unreadOnly, debounced],
  );
  const list = useMessages(filters);
  const messages = useMemo(() => list.data?.pages.flatMap((p) => p.messages) ?? [], [list.data]);
  // The last list stays up until the next one is in, then turns into it.
  const shown = useLeaving(messages);
  const settled = useRef(false);
  useEffect(() => { if (messages.length) settled.current = true; }, [messages]);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); }, [filters]);

  // The message list is polled; the per-inbox counts aren't (see useInboxes). When a newer message turns up, refresh the counts.
  const qc = useQueryClient();
  const newest = list.data?.pages[0]?.messages[0]?.id;
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (seen.current && newest && newest !== seen.current) void qc.invalidateQueries({ queryKey: ["inboxes"] });
    seen.current = newest;
  }, [newest, qc]);
  const unreadTotal = inbox ? inbox.stats.unread : inboxes.reduce((n, i) => n + i.stats.unread, 0);

  const keep: Record<string, string> = tab === "inbox" ? {} : { view: tab };
  const open = (id: string | null) => setParams(id ? { ...keep, m: id } : keep, { replace: !id });
  const markAll = useApiMutation(() => api("/messages/read-all", { method: "POST", body: { inbox: inboxId } }), MAIL_KEYS);
  const bulk = useApiMutation((v: { ids: string[]; action: BulkAction }) => api<{ count: number }>("/messages/bulk", { method: "POST", body: v }), MAIL_KEYS);
  const clear = () => { setPicked(new Set()); setSelecting(false); };
  const runBulk = async (action: BulkAction) => {
    const ids = [...picked];
    try {
      // The server takes at most 200 at a time, so a long selection goes in batches.
      let count = 0;
      for (let i = 0; i < ids.length; i += 200) count += (await bulk.mutateAsync({ ids: ids.slice(i, i + 200), action })).count;
      if ((action === "delete" || action === "spam" || action === "not_spam" || action === "archive" || action === "unarchive") && selected && picked.has(selected)) open(null);
      clear();
      if (action === "spam") toast.success(`${count} moved to Spam`);
      else if (action === "not_spam") toast.success(`${count} moved to the inbox`, count < ids.length ? { description: "Failed signature checks stay in Spam." } : undefined);
      else if (action === "archive" || action === "unarchive") toast.success(action === "archive" ? `${ids.length} archived` : `${ids.length} moved to the inbox`);
      else toast.success(action === "delete" ? `${ids.length} deleted` : `${ids.length} marked as ${action}`);
    } catch (e) { toast.error((e as Error).message); }
  };
  /** Sends the picked messages again to just the places they didn't reach, one at a time. */
  const retryPicked = async () => {
    setRetrying(true);
    let sent = 0;
    const problems: string[] = [];
    for (const m of messages.filter((x) => picked.has(x.id))) {
      for (const target_id of failingTargets(m)) {
        try {
          const [r] = (await api<{ results: { name: string; success: boolean; error?: string }[] }>(`/messages/${m.id}/replay`, { method: "POST", body: { target_id } })).results;
          if (r.success) sent++; else problems.push(`${r.name}: ${r.error ?? "failed"}`);
        } catch (e) { problems.push((e as Error).message); }
      }
    }
    setRetrying(false);
    clear();
    for (const key of MAIL_KEYS) void qc.invalidateQueries({ queryKey: key });
    if (problems.length) toast.error(`${problems.length} still failing`, { description: problems[0] });
    else if (sent) toast.success(`${sent} sent`);
    else toast.info("Nothing to retry here. Open the message to send it again.");
  };
  const togglePick = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const star = useApiMutation((v: { id: string; starred: boolean }) => api(`/messages/${v.id}`, { method: "PATCH", body: { starred: v.starred } }), MAIL_KEYS);

  // Someone landed on an inbox that was deleted (or a bad link): go back to the combined view.
  // (Not while the list is being refreshed: a cached list from before the inbox existed would bounce a brand-new inbox away.)
  const refreshing = inboxesQuery.isFetching;
  useEffect(() => { if (inboxId && all && !inbox && !refreshing) navigate("/mail", { replace: true }); }, [inboxId, all, inbox, refreshing, navigate]);

  // Spam used to be a tab here; links to it still work.
  if (params.get("view") === "spam") return <Navigate to={pathFor("spam", inboxId) + (selected ? `?m=${selected}` : "")} replace />;

  const title = TITLES[view];
  const noInboxes = all && inboxes.length === 0;
  const picking = picked.size > 0 || selecting;
  const idle = bulk.isPending || retrying || picked.size === 0;
  const swap = "absolute inset-0 flex items-center transition-[translate,opacity,visibility] duration-350 ease-fluid";
  const onDark = "text-background hover:bg-background/15 hover:text-background dark:hover:bg-background/15";

  return (
    <div className="grid h-full min-h-0 md:grid-cols-[minmax(280px,376px)_1fr]">
      {/* ---- list ---- */}
      <section className={cn("flex min-h-0 flex-col border-r bg-card", selected && "hidden md:flex")} aria-label="Messages">
        <div className="shrink-0 border-b p-3">
          <div className="relative h-11 overflow-hidden">
            <div className={cn(swap, "gap-1", picking && "invisible -translate-y-full opacity-0")}>
              <h1 key={`${inboxId}-${view}`} className="from-right min-w-0 flex-1 truncate text-lg font-semibold">
                {title}
                {tabbed && unreadTotal > 0 && <span className="ml-2 text-[13px] font-normal text-muted-foreground">{unreadTotal} unread</span>}
              </h1>
              <SendTest inboxes={inboxes} inbox={inbox} onSent={(id) => { if (!tabbed || (inboxId && inboxId !== id)) navigate(pathFor("messages", inboxId && id)); }} />
              <IconAction label="Select messages" onClick={() => setSelecting(true)}><ListChecks /></IconAction>
              {tabbed && (
                <IconAction label="Mark all as read" disabled={markAll.isPending || unreadTotal === 0} onClick={async () => { try { await markAll.mutateAsync(undefined as never); toast.success("All marked as read"); } catch (e) { toast.error((e as Error).message); } }}><CheckCheck /></IconAction>
              )}
              <IconAction label="Refresh" onClick={() => list.refetch()}><RefreshCw className={cn(list.isFetching && "animate-spin")} /></IconAction>
            </div>
            <div role="toolbar" aria-label="Selected messages" className={cn(swap, "rounded-xl bg-foreground pr-1 pl-3 text-background", !picking && "invisible translate-y-full opacity-0")}>
              <span className="min-w-0 flex-1 truncate text-sm font-semibold">{picked.size > 0 ? `${picked.size} selected` : "Select"}</span>
              <IconAction className={onDark} label="Select all loaded" onClick={() => setPicked(new Set(messages.filter((m) => folder === "spam" || m.status === "received").map((m) => m.id)))}><ListChecks /></IconAction>
              {folder === "failed" && <IconAction className={onDark} label="Retry" disabled={idle} onClick={() => void retryPicked()}>{retrying ? <Loader2 className="animate-spin" /> : <RotateCw />}</IconAction>}
              {folder !== "spam" && <IconAction className={onDark} label="Mark as read" disabled={idle} onClick={() => void runBulk("read")}><MailOpen /></IconAction>}
              {folder !== "spam" && <IconAction className={onDark} label="Mark as unread" disabled={idle} onClick={() => void runBulk("unread")}><Mail /></IconAction>}
              {folder !== "spam" && <IconAction className={onDark} label="Mark as spam" disabled={idle} onClick={() => void runBulk("spam")}><ShieldAlert /></IconAction>}
              {folder !== "spam" && folder !== "archived" && <IconAction className={onDark} label="Archive" disabled={idle} onClick={() => void runBulk("archive")}><Archive /></IconAction>}
              {folder === "archived" && <IconAction className={onDark} label="Move to inbox" disabled={idle} onClick={() => void runBulk("unarchive")}><ArchiveRestore /></IconAction>}
              {folder === "spam" && <IconAction className={onDark} label="Not spam" disabled={idle} onClick={() => void runBulk("not_spam")}><ShieldCheck /></IconAction>}
              <IconAction className={onDark} label="Delete selected" disabled={idle} onClick={() => setConfirmBulk(true)}><Trash2 /></IconAction>
              <IconAction className={onDark} label="Clear selection" onClick={clear}><X /></IconAction>
            </div>
          </div>
          <Fold open={tabbed}><Segmented label="View" value={tab} onChange={(v) => setParams(v === "inbox" ? {} : { view: v })} options={TABS} /></Fold>
          <InputGroup className="mt-2.5">
            <InputGroupAddon><Search /></InputGroupAddon>
            <InputGroupInput placeholder={`Search ${(inbox?.name ?? (view === "messages" ? "all inboxes" : title)).toLowerCase()}`} value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search messages" />
          </InputGroup>
          <Fold open={!!inbox}>{stripFor && <InboxStrip inbox={stripFor} />}</Fold>
        </div>

        <div ref={scroller} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto" role="list">
          {list.isLoading && <MessageSkeletons />}
          {list.error && <p className="p-6 text-center text-sm text-destructive">{list.error.message}</p>}
          {shown.map(({ item: m, leaving }, i) => (
            <MessageRow key={m.id} m={m} index={i} grows={settled.current} leaving={leaving} active={m.id === selected} inboxName={inboxId ? undefined : inboxes.find((x) => x.id === m.inbox_id)?.name}
              checked={picked.has(m.id)} selecting={picking} onCheck={() => togglePick(m.id)} onOpen={() => open(m.id)} onStar={() => star.mutate({ id: m.id, starred: !m.starred })} />
          ))}
          {!list.isLoading && !list.isPlaceholderData && !list.error && messages.length === 0 && <EmptyState folder={folder} inbox={inbox} searching={!!debounced || unreadOnly} noInboxes={!!noInboxes} />}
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
      <section className={cn("min-h-0 min-w-0", !selected && "hidden md:block")} aria-label="Message">
        {selected
          ? <MessageReader key={selected} id={selected} inboxes={inboxes} backLabel={title} onClose={() => open(null)} />
          : <div className="rise flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground"><InboxIcon className="size-10 opacity-40" /><p className="text-sm">Select a message to read it.</p></div>}
      </section>
    </div>
  );
}

/** Part of the list's header that opens and closes in place, so the rows under it slide rather than jump. */
function Fold({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <div className={cn("grid transition-[grid-template-rows,opacity,visibility] duration-400 ease-fluid", open ? "grid-rows-[1fr]" : "invisible grid-rows-[0fr] opacity-0")}>
      <div className="min-h-0 overflow-hidden"><div className="pt-2.5">{children}</div></div>
    </div>
  );
}

/** Puts a sample message in an inbox. Looking at all of them, it asks which: a test is really relayed. */
function SendTest({ inboxes, inbox, onSent }: { inboxes: InboxWithStats[]; inbox?: InboxWithStats; onSent: (inboxId: string) => void }) {
  const send = useApiMutation((id: string) => api<{ forwarded: boolean }>(`/inboxes/${id}/send-test`, { method: "POST" }), MAIL_KEYS);
  const only = inbox ?? (inboxes.length === 1 ? inboxes[0] : undefined);
  if (!inboxes.length) return null;
  const run = async (id: string) => {
    try {
      const r = await send.mutateAsync(id);
      toast.success(r.forwarded ? "Test message added, and a copy was emailed" : "Test message added to the inbox");
    } catch (e) { toast.warning("The test message is in the inbox, but a copy didn't go through", { description: (e as Error).message }); }
    onSent(id);
  };
  const button = <Button variant="ghost" size="sm" className="shrink-0 px-2 text-primary hover:text-primary" disabled={send.isPending} onClick={only ? () => void run(only.id) : undefined}>{send.isPending && <Loader2 className="animate-spin" />}Send test</Button>;
  if (only) return button;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel>Send a test to</DropdownMenuLabel>
        {inboxes.map((i) => <DropdownMenuItem key={i.id} onSelect={() => void run(i.id)}><InboxDot id={i.id} paused={i.status === "paused"} /><span className="truncate">{i.name}</span></DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What this inbox does with a message besides keeping it, in one line. */
function InboxStrip({ inbox }: { inbox: InboxWithStats }) {
  const fwd = inbox.forward_enabled && inbox.forward_to.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {inbox.status === "paused" && <Badge variant="outline" className="gap-1"><Pause className="size-3" />Paused</Badge>}
      <span className="inline-flex items-center gap-1"><Forward className="size-3" />{fwd ? `${inbox.forward_rules.length ? "Matching messages" : "Copies"} emailed to ${inbox.forward_to.length === 1 ? inbox.forward_to[0] : `${inbox.forward_to.length} addresses`}` : "Messages stay here (no email copies)"}</span>
      {inbox.stats.destinations > 0 && <span className="inline-flex items-center gap-1"><BellRing className="size-3" />Also relayed to {inbox.stats.destinations} {inbox.stats.destinations === 1 ? "other place" : "other places"}</span>}
      {inbox.stats.destination_failed > 0 && <Link to={`/inboxes/${inbox.id}?tab=relay`} className="inline-flex items-center gap-1 text-destructive hover:underline"><AlertTriangle className="size-3" />{inbox.stats.destination_failed} {inbox.stats.destination_failed === 1 ? "relay is" : "relays are"} failing</Link>}
      {inbox.stats.forward_failed > 0 && <Link to={pathFor("failed", inbox.id)} className="inline-flex items-center gap-1 text-destructive hover:underline"><AlertTriangle className="size-3" />{inbox.stats.forward_failed} copy failed</Link>}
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
  else if (folder === "failed") { title = "Nothing failed"; text = "Messages whose email copy or webhook did not go through show up here."; }
  else if (folder === "archived") { title = "Nothing archived"; text = "Archive a message to move it out of the inbox without deleting it."; }
  else if (inbox) { title = "No messages yet"; text = "Send one from your site, or send a test from here."; }
  else { text = "Messages from all your inboxes show up here."; }
  return (
    <div className="rise flex flex-col items-center gap-2 px-6 py-14 text-center">
      <InboxIcon className="size-9 text-muted-foreground/50" />
      <p className="font-semibold">{title}</p>
      <p className="max-w-xs text-sm text-muted-foreground">{text}</p>
      {noInboxes && <Button asChild size="sm" className="mt-2"><Link to="/inboxes/new">New inbox</Link></Button>}
      {inbox && !searching && folder === "inbox" && <Button asChild size="sm" variant="outline" className="mt-2"><Link to={`/inboxes/${inbox.id}`}>Open inbox settings</Link></Button>}
    </div>
  );
}
