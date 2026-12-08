import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { api, useApiMutation } from "@/lib/api";
import type { InstanceInfo } from "@shared/types";

/** Self-hosted: whether large messages are accepted and kept in R2. */
export function StorageCard({ storage }: { storage: InstanceInfo["storage"] }) {
  const save = useApiMutation((use_r2: boolean) => api("/settings", { method: "PUT", body: { use_r2 } }), [["instance"]]);
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Large messages</CardTitle><CardDescription>Messages are kept in your database, up to 64 KB (512 KB when signed). With R2, server inboxes take up to 1 MB and the large ones are kept in your bucket.</CardDescription></CardHeader>
      <CardContent>
        {storage.r2_available ? (
          <label className="flex items-center gap-3 text-sm font-medium">
            <Switch checked={storage.r2_enabled} disabled={save.isPending} onCheckedChange={async (v) => { try { await save.mutateAsync(v); toast.success(v ? "Large messages are on" : "Large messages are off"); } catch (e) { toast.error((e as Error).message); } }} />
            Use R2 for large messages
          </label>
        ) : (
          <p className="text-sm text-muted-foreground">To switch this on, add an R2 bucket bound as <code>BUCKET</code> in <code>wrangler.jsonc</code> and redeploy (see “Large messages” in the README).</p>
        )}
      </CardContent>
    </Card>
  );
}
