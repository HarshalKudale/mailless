import { useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useInboxes } from "@/lib/api";
import { exportMessages, inboxSummary, type ExportFormat } from "@/lib/export";

/**
 * Download messages as CSV (opens in a spreadsheet, one column per field) or JSON. For one inbox, or for everything.
 * The file never contains keys, tokens, secrets or the addresses people post to, so it's safe to pass around.
 */
export function ExportCard({ inboxId, inboxName }: { inboxId?: string; inboxName?: string }) {
  const { data: boxes } = useInboxes();
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [spam, setSpam] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const busy = progress !== null;

  const run = async () => {
    setProgress({ done: 0, total: 0 });
    try {
      const inboxes = (boxes?.inboxes ?? []).filter((i) => !inboxId || i.id === inboxId);
      const r = await exportMessages({
        inbox: inboxId, folder: spam ? "all" : "inbox", format,
        onProgress: (done, total) => setProgress({ done, total }),
        extra: { inbox_name: inboxName, inboxes: inboxes.map(inboxSummary) },
      });
      toast.success(`Downloaded ${r.count.toLocaleString()} ${r.count === 1 ? "message" : "messages"}`, { description: r.filename });
    } catch (e) { toast.error((e as Error).message); }
    finally { setProgress(null); }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Export</CardTitle>
        <CardDescription>Download {inboxName ? <>everything in <b>{inboxName}</b></> : "the messages from every inbox"} to keep, or to open in a spreadsheet. The file has no keys, tokens or secrets.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Select value={format} onValueChange={(v) => setFormat(v as ExportFormat)} disabled={busy}>
            <SelectTrigger className="w-56" aria-label="File format"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="csv">CSV (spreadsheet)</SelectItem>
              <SelectItem value="json">JSON</SelectItem>
            </SelectContent>
          </Select>
          <Button onClick={run} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <Download />} {busy ? "Preparing…" : "Download"}</Button>
          {busy && progress.total > 0 && <span className="text-sm text-muted-foreground" role="status">{progress.done.toLocaleString()} of {progress.total.toLocaleString()} messages…</span>}
        </div>
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={spam} onCheckedChange={(v) => setSpam(v === true)} disabled={busy} /> Include messages blocked as spam</label>
      </CardContent>
    </Card>
  );
}
