import { Fragment, useEffect, useRef, useState } from "react";
import { ActionButton, Facts, MessageBody, layoutOf } from "@/components/message-body";
import { DeliveryPanel } from "@/components/delivery-panel";
import { Link } from "react-router-dom";
import { Archive, ArchiveRestore, AlertTriangle, ChevronLeft, FlaskConical, Forward, Globe, KeyRound, Loader2, MailOpen, ShieldAlert, ShieldCheck, Star, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { InboxDot } from "@/components/inbox-dot";
import { api, fmtTime, MAIL_KEYS, useApiMutation, useMessage } from "@/lib/api";
import { HINTS, SPAM_LABELS } from "@/lib/hints";
import { TONE_CLASS, displaySubject, forwardedTo, fullTime, senderOf, severityOf } from "@/lib/message";
import type { InboxWithStats, MessageRecord } from "@shared/types";
import { emailRecipients } from "@shared/targets";

/** A small icon-only button: an action (`onClick`), an in-app link (`to`) or a plain link such as `mailto:` (`href`). */
export function IconAction({ label, onClick, children, disabled, href, to, className }: { label: string; onClick?: () => void; children: React.ReactNode; disabled?: boolean; href?: string; to?: string; className?: string }) {
  const props = { variant: "ghost", size: "icon-sm", title: label, "aria-label": label, className } as const;
  if (to) return <Button {...props} asChild><Link to={to}>{children}</Link></Button>;
  if (href) return <Button {...props} asChild><a href={href}>{children}</a></Button>;
  return <Button {...props} onClick={onClick} disabled={disabled}>{children}</Button>;
}

/** The reading pane: one message, its form fields, and what happened to it. */
export function MessageReader({ id, inboxes, backLabel, onClose }: { id: string; inboxes: InboxWithStats[]; backLabel: string; onClose: () => void }) {
  const { data, isLoading, error } = useMessage(id);
  const m = data?.message;
  const inbox = inboxes.find((i) => i.id === m?.inbox_id);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const patch = useApiMutation((body: { read?: boolean; starred?: boolean; spam?: boolean; archived?: boolean }) => api(`/messages/${id}`, { method: "PATCH", body }), MAIL_KEYS);
  const del = useApiMutation(() => api(`/messages/${id}`, { method: "DELETE" }), MAIL_KEYS);
  const forward = useApiMutation(() => api<{ forward_to: string[] }>(`/messages/${id}/forward`, { method: "POST" }), MAIL_KEYS);

  // Opening a message reads it, once per message (so "Mark as unread" isn't immediately undone).
  const readFor = useRef<string | null>(null);
  useEffect(() => {
    if (m && m.status === "received" && !m.read && readFor.current !== m.id) {
      readFor.current = m.id;
      patch.mutate({ read: true });
    }
  }, [m?.id, m?.read]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading) return <div className="space-y-4 p-6"><Skeleton className="h-8 w-2/3" /><Skeleton className="h-16" /><Skeleton className="h-40" /></div>;
  if (error || !m) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
        <p>That message isn't here any more.</p>
        <Button variant="outline" size="sm" onClick={onClose}>Back to the list</Button>
      </div>
    );
  }

  const who = senderOf(m);
  const sev = severityOf(m);
  const isForm = m.inbox_kind === "form";
  const canForward = !!inbox && emailRecipients(inbox).length > 0 && !!inbox.sender_email && m.status === "received";

  const spam = m.status !== "received";
  const hint = (code: string | null) => (code ? HINTS[code] : undefined);
  const sentTo = forwardedTo(m);
  const layout = layoutOf(m);
  const facts = layout.facts.length > 0 && <Facts rows={layout.facts} title={layout.factsTitle} />;
  const notSent = m.deliveries.filter((d) => d.status === "failed");
  const moveSpam = async (toSpam: boolean) => {
    try { await patch.mutateAsync({ spam: toSpam }); toast.success(toSpam ? "Moved to Spam" : "Moved to the inbox"); onClose(); } catch (e) { toast.error((e as Error).message); }
  };
  const archive = async (archived: boolean) => {
    try { await patch.mutateAsync({ archived }); toast.success(archived ? "Archived" : "Moved to the inbox"); onClose(); } catch (e) { toast.error((e as Error).message); }
  };
  const runForward = async () => {
    try { const r = await forward.mutateAsync(undefined as never); toast.success(`Copy sent to ${r.forward_to.join(", ")}`); } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b bg-card px-3 py-2">
        <Button variant="ghost" className="mr-auto h-9 px-2 text-primary hover:text-primary md:hidden" onClick={onClose} aria-label="Back to the list"><ChevronLeft />{backLabel}</Button>
        {canForward && <IconAction label="Email a copy now" onClick={runForward} disabled={forward.isPending}>{forward.isPending ? <Loader2 className="animate-spin" /> : <Forward />}</IconAction>}
        {!spam && <IconAction label={m.starred ? "Remove star" : "Star"} onClick={() => patch.mutate({ starred: !m.starred })}><Star className={m.starred ? "fill-current text-star" : ""} /></IconAction>}
        {!spam && <IconAction label="Mark as unread" onClick={() => { patch.mutate({ read: false }); onClose(); }}><MailOpen /></IconAction>}
        {!spam && <IconAction label={m.archived ? "Move to inbox" : "Archive"} onClick={() => void archive(!m.archived)} disabled={patch.isPending}>{m.archived ? <ArchiveRestore /> : <Archive />}</IconAction>}
        {!spam && <IconAction label="Mark as spam" onClick={() => void moveSpam(true)} disabled={patch.isPending}><ShieldAlert /></IconAction>}
        {spam && m.error_code !== "invalid_signature" && <IconAction label="Not spam" onClick={() => void moveSpam(false)} disabled={patch.isPending}><ShieldCheck /></IconAction>}
        <IconAction label="Delete" onClick={() => setConfirmDelete(true)}><Trash2 /></IconAction>
      </div>

      {/* A container: the page goes to two columns when the reader itself is wide, whatever the window is. */}
      <div className="@container min-h-0 flex-1 overflow-y-auto">
        <article className="from-right max-w-[1120px] space-y-5 p-4 md:p-7">
          <header className="flex flex-wrap items-start gap-x-6 gap-y-3">
            <div className="min-w-0 flex-[1_1_360px]">
            <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
              {inbox && <><Link to={`/mail/inbox/${inbox.id}`} className="inline-flex items-center gap-1.5 hover:text-foreground"><InboxDot id={inbox.id} />{inbox.name}</Link><span aria-hidden>·</span></>}
              <time dateTime={new Date(m.created_at).toISOString()}>{fullTime(m.created_at)}</time>
            </div>
            <h2 className="mt-2 text-[22px] leading-snug font-semibold tracking-[-0.02em] break-words md:text-[26px]">
              {displaySubject(m) || <span className="text-muted-foreground">(no subject)</span>}
              {sev && <Badge variant="outline" className={`ml-2 align-middle ${TONE_CLASS[sev.tone]}`}>{sev.label}</Badge>}
              {m.is_test && <Badge variant="outline" className="ml-2 gap-1 align-middle"><FlaskConical className="size-3" />test</Badge>}
            </h2>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
              <span>{who.name || who.email || (isForm ? "Anonymous" : inbox?.name ?? "Webhook")}</span>
              {who.name && who.email && <span className="break-all">&lt;{who.email}&gt;</span>}
            </div>
            </div>
            {layout.action && <div className="@max-[720px]:hidden"><ActionButton action={layout.action} /></div>}
          </header>

          {spam && (
            <Alert variant="destructive"><ShieldAlert /><AlertTitle>{SPAM_LABELS[m.error_code ?? ""] ?? "Blocked"}: kept in Spam</AlertTitle>
              <AlertDescription>{m.error_code === "invalid_signature" && m.error_message ? `${m.error_message} ` : ""}{hint(m.error_code) ?? m.error_message ?? "This message was rejected by the inbox's spam protection."}{m.error_code === "invalid_signature" || m.error_code === "marked_spam" ? "" : " It was not relayed."}</AlertDescription></Alert>
          )}
          {m.forward_status === "failed" && (
            <Alert variant="destructive"><AlertTriangle /><AlertTitle className="font-mono text-xs">{m.forward_error_code ?? "forward_failed"}</AlertTitle>
              <AlertDescription>
                <p>The message is safe in this inbox, but the email copy couldn't be sent. {hint(m.forward_error_code) ?? m.forward_error_message}{m.forward_retry_at ? ` It will be retried ${fmtTime(m.forward_retry_at)}.` : ""}</p>
                {canForward && <Button size="sm" variant="outline" className="mt-2" onClick={runForward} disabled={forward.isPending}>{forward.isPending ? <Loader2 className="animate-spin" /> : <Forward />} Retry now</Button>}
              </AlertDescription></Alert>
          )}

          {(sentTo.length > 0 || m.forward_held) && (
            <p className="flex items-start gap-2 rounded-[14px] border bg-card px-4 py-3 text-sm text-muted-foreground shadow-card">
              <Forward className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 break-words">
                {sentTo.length > 0 && <>Relayed to <span className="font-medium text-foreground">{sentTo.join(", ")}</span>. </>}
                {m.forward_held && m.forward_status === null && "Not emailed: this inbox's rules held it back."}
              </span>
            </p>
          )}
          {notSent.length > 0 && !data?.delivery_log?.length && (
            <Alert variant="destructive"><AlertTriangle /><AlertTitle>Didn't reach {notSent.map((d) => d.name).join(", ")}</AlertTitle>
              <AlertDescription>{notSent.map((d, i) => <p key={i}>{d.name}: {d.error}</p>)}</AlertDescription></Alert>
          )}

          {/* Wide: what the message says on the left, and about it on the right. Narrow (a phone): one column, the facts and the action first. */}
          <div className="grid items-start gap-5 @min-[720px]:grid-cols-[minmax(0,1fr)_288px]">
            <div className="min-w-0 space-y-4">
              {facts && layout.factsFirst && <div className="@min-[720px]:hidden">{facts}</div>}
              {layout.action && <div className="@min-[720px]:hidden"><ActionButton action={layout.action} inline /></div>}
              <MessageBody key={m.id} m={m} layout={layout} />
            </div>
            <aside className="min-w-0 space-y-4" aria-label="About this message">
              {facts && <div className={layout.factsFirst ? "@max-[720px]:hidden" : undefined}>{facts}</div>}
              <DeliveryPanel m={m} log={data?.delivery_log ?? []} />
              <Details m={m} sender={layout.source !== "form"} />
              <Headers headers={m.headers ?? {}} />
            </aside>
          </div>
        </article>
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Delete this message?</AlertDialogTitle><AlertDialogDescription>It's removed from your database for good. An email copy that was already sent isn't affected.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { try { await del.mutateAsync(undefined as never); toast.success("Deleted"); onClose(); } catch (e) { toast.error((e as Error).message); } }}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** What the sender's request said about itself: handy when a signature or an event type isn't what you expected. */
function Headers({ headers }: { headers: Record<string, string> }) {
  const rows = Object.entries(headers);
  if (!rows.length) return null;
  return (
    <details className="rounded-[14px] border bg-card text-sm shadow-card">
      <summary className="cursor-pointer select-none px-4 py-2 text-xs font-medium text-muted-foreground">Headers</summary>
      <dl className="grid gap-x-3 gap-y-1.5 border-t px-4 py-3 font-mono text-xs">
        {rows.map(([k, v]) => (<Fragment key={k}><dt className="break-all text-muted-foreground">{k}</dt><dd className="min-w-0 break-all">{v}</dd></Fragment>))}
      </dl>
    </details>
  );
}

/** `sender`: also list the website, country and visitor (a form shows those in its own card). */
function Details({ m, sender }: { m: MessageRecord; sender: boolean }) {
  const rows: [string, React.ReactNode][] = [
    ["Received via", <span className="inline-flex items-center gap-1">{m.auth_via === "api_key" || m.auth_via === "url_key" || m.auth_via === "signature" ? <KeyRound className="size-3.5" /> : <Globe className="size-3.5" />}{({ api_key: "API key", url_key: "URL key", signature: "Signed webhook", dashboard: "Dashboard" } as Record<string, string>)[m.auth_via ?? ""] ?? "Website form"}</span>],
    ...(m.content_type ? [["Format", m.content_type === "json" ? "JSON" : m.content_type === "text" ? "Plain text" : "Form fields"] as [string, React.ReactNode]] : []),
    ...(m.event ? [["Event", <span className="break-all font-mono text-xs">{m.event}</span>] as [string, React.ReactNode]] : []),
    ...(sender && m.origin ? [["Website", <span className="break-all">{m.origin}</span>] as [string, React.ReactNode]] : []),
    ...(sender && m.country ? [["Country", m.country] as [string, React.ReactNode]] : []),
    ...(sender && m.visitor_hash ? [["Visitor", <span className="font-mono text-xs">{m.visitor_hash}</span>] as [string, React.ReactNode]] : []),
    ["Email copy", m.forward_status === "sent" ? `Sent to ${m.forward_to.join(", ")}` : m.forward_status === "failed" ? "Failed" : m.forward_held ? "Held back by a rule" : "None"],
    ...(m.deliveries.length ? [["Relays", <ul>{m.deliveries.map((d, i) => <li key={i}>{d.name}: {d.status === "held" ? "held back by a rule" : d.status}</li>)}</ul>] as [string, React.ReactNode]] : []),
    ...(m.email_id ? [["Email ID", <span className="break-all font-mono text-xs">{m.email_id}</span>] as [string, React.ReactNode]] : []),
    ["Message ID", <span className="break-all font-mono text-xs">{m.id}</span>],
  ];
  return (
    <details className="group rounded-[14px] border bg-card text-sm shadow-card">
      <summary className="cursor-pointer select-none px-4 py-2 text-xs font-medium text-muted-foreground">Details</summary>
      <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 border-t px-4 py-3">
        {rows.map(([k, v]) => (<Fragment key={k}><dt className="text-muted-foreground">{k}</dt><dd>{v}</dd></Fragment>))}
      </dl>
    </details>
  );
}
