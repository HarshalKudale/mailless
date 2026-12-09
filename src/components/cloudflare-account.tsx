import { useState } from "react";
import { AlertTriangle, Loader2, MailPlus, RefreshCw, ShieldCheck, Clock, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { api, useApiMutation, useDestinations, useInstanceSoon } from "@/lib/api";
import type { DestinationAddress, WorkersPlan, WorkersPlanSetting } from "@shared/types";
import { cn } from "@/lib/utils";

const PLAN_LABEL: Record<WorkersPlan, string> = { free: "Workers Free", paid: "Workers Paid" };

/**
 * Which Cloudflare plan the account is on decides whether copies can go to any address (Paid) or only to verified ones (Free).
 * Cloudflare doesn't publish a reliable way to read this, so "Automatic" is a best guess from the connected token and the
 * choice here always wins.
 */
export function PlanCard() {
  const { data, checking } = useInstanceSoon();
  const f = data?.instance.forwarding;
  const save = useApiMutation((plan: WorkersPlanSetting) => api("/settings", { method: "PUT", body: { workers_plan: plan } }), [["instance"]]);
  if (!data || !f) return null;
  const options: { value: WorkersPlanSetting; title: string; text: string }[] = [
    { value: "auto", title: "Automatic", text: f.plan_detected ? `Cloudflare reports ${PLAN_LABEL[f.plan_detected]} for the connected account.` : "Uses what Cloudflare reports for the connected account. When it can't tell, we assume Free." },
    { value: "free", title: "Workers Free", text: "Copies only go to verified addresses. Each one gets a verification link from Cloudflare." },
    { value: "paid", title: "Workers Paid", text: "Copies can go to any address. Nothing to verify." },
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Your Cloudflare plan</CardTitle>
        {checking && f.plan_setting === "auto"
          ? <CardDescription className="flex items-center gap-1.5"><Loader2 className="size-3.5 animate-spin" /> Checking your plan with Cloudflare…</CardDescription>
          : <CardDescription>Currently treated as <b>{PLAN_LABEL[f.plan]}</b>. If this is wrong, choose the right one below.{data.instance.cloudflare.oauth_available && " We can't read your plan through this connection, so if you're on Workers Paid, say so here."}</CardDescription>}
      </CardHeader>
      <CardContent>
        <RadioGroup value={f.plan_setting} onValueChange={async (v) => { try { await save.mutateAsync(v as WorkersPlanSetting); toast.success("Plan saved"); } catch (e) { toast.error((e as Error).message); } }} className="gap-2">
          {options.map((o) => (
            <label key={o.value} htmlFor={`plan-${o.value}`} className={cn("flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors", f.plan_setting === o.value ? "border-primary bg-primary/5" : "hover:bg-muted/50")}>
              <RadioGroupItem value={o.value} id={`plan-${o.value}`} className="mt-1" />
              <span className="space-y-0.5"><span className="block text-sm font-medium">{o.title}</span><span className="block text-xs text-muted-foreground">{o.text}</span></span>
            </label>
          ))}
        </RadioGroup>
      </CardContent>
    </Card>
  );
}

/** The addresses Cloudflare knows (and has verified) for this account. Only shown once Cloudflare is connected. */
export function VerifiedAddresses() {
  const { data, isLoading, isFetching, error, refetch } = useDestinations();
  const { data: instance } = useInstanceSoon();
  const needsVerifying = instance?.instance.forwarding.plan !== "paid";
  const [email, setEmail] = useState("");
  const [del, setDel] = useState<DestinationAddress | null>(null);
  const add = useApiMutation((e: string) => api("/cloudflare/destinations", { method: "POST", body: { email: e } }), [["destinations"]]);
  const remove = useApiMutation((id: string) => api(`/cloudflare/destinations/${encodeURIComponent(id)}`, { method: "DELETE" }), [["destinations"]]);

  return (
    <>
      {error && <Alert variant="destructive"><AlertTriangle /><AlertTitle>Couldn't load addresses</AlertTitle><AlertDescription>{(error as Error).message}</AlertDescription></Alert>}

      {isLoading && <Card><CardContent className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Getting your addresses…</CardContent></Card>}

      {data?.configured && (
        <>
          <Card>
            <CardHeader className="flex flex-row items-start justify-between gap-3"><div><CardTitle className="text-base">Addresses</CardTitle><CardDescription>{needsVerifying ? "On the Free plan copies only go to addresses on this list. Add one and Cloudflare emails it a link to confirm." : "On Workers Paid you can forward to any address; this list is only needed if you switch back to Free."}</CardDescription></div><Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}><RefreshCw className={cn(isFetching && "animate-spin")} /> Refresh</Button></CardHeader>
            <CardContent>
              <form className="flex max-w-lg gap-2" onSubmit={async (e) => {
                e.preventDefault();
                try { await add.mutateAsync(email.trim().toLowerCase()); toast.success(`Verification email sent to ${email}`); setEmail(""); } catch (err) { toast.error((err as Error).message); }
              }}>
                <Input type="email" required placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
                <Button type="submit" disabled={add.isPending}>{add.isPending ? <Loader2 className="animate-spin" /> : <MailPlus />} Add</Button>
              </form>
            </CardContent>
          </Card>
          <Card>
            <CardContent>
              <Table>
                <TableHeader><TableRow><TableHead>Address</TableHead><TableHead>Status</TableHead><TableHead>Used by inboxes</TableHead><TableHead className="w-10" /></TableRow></TableHeader>
                <TableBody>
                  {data.addresses.length === 0 && <TableRow><TableCell colSpan={4} className="h-20 text-center text-muted-foreground">No addresses yet.</TableCell></TableRow>}
                  {data.addresses.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="font-medium">{a.email}</TableCell>
                      <TableCell>{a.verified ? <Badge variant="outline" className="gap-1 text-emerald-600 dark:text-emerald-400"><ShieldCheck className="size-3" />verified</Badge> : <Badge variant="outline" className="gap-1"><Clock className="size-3" />pending</Badge>}</TableCell>
                      <TableCell className="text-muted-foreground">{a.used_by.length ? a.used_by.join(", ") : "—"}</TableCell>
                      <TableCell><Button variant="ghost" size="icon-sm" aria-label={`Delete ${a.email}`} onClick={() => setDel(a)}><Trash2 /></Button></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}

      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {del?.email}?</AlertDialogTitle>
            <AlertDialogDescription>
              {del?.used_by.length ? <>Inboxes <b>{del.used_by.join(", ")}</b> still forward to it, and on the Free plan those copies will fail until it's verified again. The messages themselves are never affected. </> : "It will no longer be a verified destination."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { if (del) { try { await remove.mutateAsync(del.id); toast.success("Address removed"); } catch (e) { toast.error((e as Error).message); } setDel(null); } }}>Remove</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
