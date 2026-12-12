import { Loader2, RotateCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, fmtTime, MAIL_KEYS, useApiMutation, useInbox } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { DeliveryLog, MessageRecord } from "@shared/types";
import { emailRecipients } from "@shared/targets";

const REASONS: Record<number, string> = {
  200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  408: "Request Timeout", 410: "Gone", 422: "Unprocessable", 429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway",
  503: "Service Unavailable", 504: "Gateway Timeout",
};
const result = (l: { success: boolean; status_code: number | null }) =>
  l.status_code ? `${l.status_code} ${REASONS[l.status_code] ?? ""}`.trim() : l.success ? "Sent" : "Failed";

interface RetryResult { name: string; success: boolean; status_code: number | null; error?: string }

/** A place this message goes, and every try at getting it there (newest first). */
interface Target { key: string; id: string | null; name: string; tries: DeliveryLog[]; retryAt?: number | null }

/** Where this message was relayed, how each try went, when the next one is due, and a way to send it again now. */
export function DeliveryPanel({ m, log }: { m: MessageRecord; log: DeliveryLog[] }) {
  const { data } = useInbox(m.inbox_id);
  const inbox = data?.inbox;
  const retry = useApiMutation((target_id: string) => api<{ results: RetryResult[] }>(`/messages/${m.id}/replay`, { method: "POST", body: target_id ? { target_id } : {} }), [...MAIL_KEYS, ["inbox", m.inbox_id]]);
  const spam = m.status !== "received";

  const targets: Target[] = [];
  const of = (key: string) => log.filter((l) => (l.target_id ?? "email") === key);
  const emailTo = inbox ? emailRecipients(inbox) : [];
  if (emailTo.length && inbox?.sender_email) targets.push({ key: "email", id: "email", name: `Email to ${emailTo.join(", ")}`, tries: of("email"), retryAt: m.forward_retry_at });
  for (const d of data?.destinations ?? []) {
    targets.push({ key: d.id, id: d.id, name: d.name, tries: of(d.id), retryAt: m.deliveries.find((x) => x.relay_id === d.id)?.retry_at });
  }
  for (const l of log) {
    const key = l.target_id ?? "email";
    if (!targets.some((t) => t.key === key)) targets.push({ key, id: null, name: l.type === "email" ? `Email to ${l.name}` : `${l.name} (removed)`, tries: of(key) });
  }
  if (!targets.length || (spam && !log.length)) return null;

  const run = async (id: string) => {
    try {
      for (const r of (await retry.mutateAsync(id)).results) {
        if (r.success) toast.success(`${r.name}: ${result(r)}`);
        else toast.error(`${r.name}: ${r.error ?? result(r)}`);
      }
    } catch (e) { toast.error((e as Error).message); }
  };

  // The button at the top retries what is failing. With nothing failing, it replays the webhooks that are switched on.
  const failing = targets.filter((t) => t.id && t.tries[0] && !t.tries[0].success).map((t) => t.id!);
  const hooks = (data?.destinations ?? []).some((d) => d.type === "webhook" && d.enabled);
  const retryFailed = async () => { for (const id of failing) await run(id); };

  return (
    <section className="@container rounded-[14px] border bg-card px-[18px] pt-1.5 pb-3 text-sm shadow-card" aria-label="Relays">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <h3 className="font-semibold">Relays</h3>
        {!spam && (failing.length > 0 || hooks) && (
          <Button variant="ghost" size="sm" disabled={retry.isPending} onClick={() => void (failing.length ? retryFailed() : run(""))}>
            {retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCw />}{failing.length ? "Retry" : "Replay"}
          </Button>
        )}
      </div>
      <Table className="table-fixed text-[13px] @max-md:block">
        <TableHeader className="@max-md:hidden">
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-[32%] pl-0 font-medium text-muted-foreground">Destination</TableHead>
            <TableHead className="font-medium text-muted-foreground">Response</TableHead>
            <TableHead className="w-[104px] pr-0 text-right font-medium text-muted-foreground">Time</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="@max-md:block">
          {targets.flatMap((t) => (t.tries.length ? [...t.tries].reverse() : [null]).map((l, i, rows) => {
            const latest = i === rows.length - 1;
            return (
              <TableRow key={l?.id ?? t.key} className="align-top @max-md:grid @max-md:grid-cols-[minmax(0,1fr)_auto] @max-md:items-baseline @max-md:gap-x-3 @max-md:py-2.5">
                <TableCell className="py-2.5 pl-0 font-medium whitespace-normal [overflow-wrap:anywhere] @max-md:p-0">{t.name}</TableCell>
                <TableCell className="py-2.5 whitespace-normal @max-md:col-span-2 @max-md:row-start-2 @max-md:p-0 @max-md:pt-1">
                  <div className="flex items-start gap-1">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      {l ? <p className={cn("font-mono text-xs", l.success ? "text-ok" : "text-destructive")}>{l.success ? "✓" : "✕"} {result(l)}{l.attempt_type === "replay" && " · by hand"}</p> : <p className="text-muted-foreground">Not sent</p>}
                      {l && !l.success && l.response_snippet && <p className="line-clamp-3 font-mono text-xs break-all text-muted-foreground">{l.response_snippet}</p>}
                      {latest && t.retryAt && !spam && <p className="text-xs text-muted-foreground">Retries automatically {fmtTime(t.retryAt)}. Retrying now cancels that.</p>}
                    </div>
                    {latest && t.id && !spam && (
                      <Button variant="ghost" size="icon-sm" className="-mt-1.5 shrink-0" disabled={retry.isPending} onClick={() => void run(t.id!)} title={!l ? "Send" : l.success ? "Send again" : "Retry now"} aria-label={`${!l ? "Send to" : l.success ? "Send again to" : "Retry"} ${t.name}`}>
                        {retry.isPending && retry.variables === t.id ? <Loader2 className="animate-spin" /> : <RotateCw />}
                      </Button>
                    )}
                  </div>
                </TableCell>
                <TableCell className="py-2.5 pr-0 text-right text-xs whitespace-normal text-muted-foreground @max-md:p-0">{l ? fmtTime(l.created_at) : ""}</TableCell>
              </TableRow>
            );
          }))}
        </TableBody>
      </Table>
    </section>
  );
}
