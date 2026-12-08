import { CheckCircle2, Loader2, RotateCw, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, fmtTime, MAIL_KEYS, useApiMutation, useInbox } from "@/lib/api";
import type { DeliveryLog, MessageRecord } from "@shared/types";

const REASONS: Record<number, string> = {
  200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  408: "Request Timeout", 410: "Gone", 422: "Unprocessable", 429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway",
  503: "Service Unavailable", 504: "Gateway Timeout",
};
const result = (l: { success: boolean; status_code: number | null }) =>
  l.status_code ? `${l.status_code} ${REASONS[l.status_code] ?? ""}`.trim() : l.success ? "Sent" : "Failed";

interface RetryResult { name: string; success: boolean; status_code: number | null; error?: string }

function Outcome({ log }: { log: DeliveryLog }) {
  return (
    <Badge variant="outline" className={log.success ? "gap-1 text-emerald-600 dark:text-emerald-400" : "gap-1 border-destructive/40 text-destructive"}>
      {log.success ? <CheckCircle2 className="size-3" /> : <XCircle className="size-3" />}{result(log)}
    </Badge>
  );
}

/** Where this message was relayed, how the latest attempt went, when the next one is due, and a way to retry now. */
export function DeliveryPanel({ m, log }: { m: MessageRecord; log: DeliveryLog[] }) {
  const { data } = useInbox(m.inbox_id);
  const inbox = data?.inbox;
  const retry = useApiMutation((target_id: string) => api<{ results: RetryResult[] }>(`/messages/${m.id}/replay`, { method: "POST", body: { target_id } }), [...MAIL_KEYS, ["inbox", m.inbox_id]]);
  const spam = m.status !== "received";

  interface Target { key: string; id: string | null; name: string; last?: DeliveryLog; retryAt?: number | null }
  const targets: Target[] = [];
  const emailOn = !!inbox?.forward_enabled && inbox.forward_to.length > 0 && !!inbox.sender_email;
  // The log is newest first, so the first entry found for a target is its latest.
  if (emailOn) targets.push({ key: "email", id: "email", name: `Email to ${inbox.forward_to.join(", ")}`, last: log.find((l) => l.type === "email"), retryAt: m.forward_retry_at });
  for (const d of data?.destinations ?? []) {
    targets.push({ key: d.id, id: d.id, name: d.name, last: log.find((l) => l.target_id === d.id), retryAt: m.deliveries.find((x) => x.relay_id === d.id)?.retry_at });
  }
  for (const l of log) {
    const key = l.target_id ?? "email";
    if (!targets.some((t) => t.key === key)) targets.push({ key, id: null, name: l.type === "email" ? `Email to ${l.name}` : `${l.name} (removed)`, last: l });
  }
  if (!targets.length || (spam && !log.length)) return null;

  const run = async (id: string) => {
    try {
      const [r] = (await retry.mutateAsync(id)).results;
      if (r.success) toast.success(`${r.name}: ${result(r)}`);
      else toast.error(`${r.name}: ${r.error ?? result(r)}`);
    } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <section className="rounded-lg border text-sm" aria-label="Relays">
      <h3 className="border-b px-4 py-2 text-xs font-medium text-muted-foreground">Relays</h3>
      <ul className="divide-y">
        {targets.map((t) => (
          <li key={t.key} className="space-y-1 px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-medium">{t.name}</span>
              {t.last ? <Outcome log={t.last} /> : <span className="text-xs text-muted-foreground">Not sent</span>}
              {t.id && !spam && (
                <Button variant="outline" size="sm" disabled={retry.isPending} onClick={() => void run(t.id!)}>
                  {retry.isPending && retry.variables === t.id ? <Loader2 className="animate-spin" /> : <RotateCw />} {!t.last ? "Send" : t.last.success ? "Send again" : "Retry now"}
                </Button>
              )}
            </div>
            {t.last && !t.last.success && t.last.response_snippet && <p className="line-clamp-3 break-all font-mono text-xs text-muted-foreground">{t.last.response_snippet}</p>}
            {t.retryAt && !spam && <p className="text-xs text-muted-foreground">Retries automatically {fmtTime(t.retryAt)}. Retrying now cancels that.</p>}
          </li>
        ))}
      </ul>
      {log.length > 0 && (
        <details className="border-t">
          <summary className="cursor-pointer select-none px-4 py-2 text-xs text-muted-foreground">{log.length} {log.length === 1 ? "attempt" : "attempts"}</summary>
          <ul className="space-y-2 px-4 pb-3 text-xs">
            {log.map((l) => (
              <li key={l.id} className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2"><span className="tabular-nums text-muted-foreground">{fmtTime(l.created_at)}</span><span>{l.name}</span><Outcome log={l} />{l.attempt_type === "replay" && <span className="text-muted-foreground">by hand</span>}</div>
                {l.response_snippet && <p className="line-clamp-3 break-all font-mono text-muted-foreground">{l.response_snippet}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
