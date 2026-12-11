import { useEffect, useState } from "react";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { About, choiceTile, Panel, PanelTable, Row, settingsButton, settingsField } from "@/components/settings-panel";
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
    { value: "auto", title: "Automatic", text: f.plan_detected ? `Cloudflare reports ${PLAN_LABEL[f.plan_detected]} for the connected account.` : "Uses what Cloudflare reports. If it can’t tell, we assume Free." },
    { value: "free", title: "Workers Free", text: "Copies go only to verified addresses." },
    { value: "paid", title: "Workers Paid", text: "Copies can go to any address." },
  ];
  return (
    <Panel>
      <Row>
        <About heading title="Your Cloudflare Workers plan">
          {checking && f.plan_setting === "auto"
            ? <span className="flex items-center gap-1.5"><Loader2 className="size-3.5 animate-spin" /> Checking your plan with Cloudflare…</span>
            : f.plan === "paid" ? "Treated as Workers Paid." : "Treated as Workers Free. If you are on Workers Paid, say so here."}
        </About>
      </Row>
      <Row className="items-stretch">
        <RadioGroup.Root value={f.plan_setting} aria-label="Workers plan" onValueChange={async (v) => { try { await save.mutateAsync(v as WorkersPlanSetting); toast.success("Plan saved"); } catch (e) { toast.error((e as Error).message); } }} className="flex w-full flex-wrap gap-3">
          {options.map((o) => (
            <RadioGroup.Item key={o.value} value={o.value} className={cn(choiceTile(f.plan_setting === o.value), "flex-[1_1_11rem] p-3.5")}>
              <span className="block font-semibold">{o.title}</span>
              <span className="text-[13px] text-muted-foreground">{o.text}</span>
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
      </Row>
    </Panel>
  );
}

/** The addresses Cloudflare knows (and has verified) for this account. Only shown once Cloudflare is connected. */
export function VerifiedAddresses() {
  const { data, isLoading, error, refetch } = useDestinations();
  const { data: instance } = useInstanceSoon();
  const needsVerifying = instance?.instance.forwarding.plan !== "paid";
  const [email, setEmail] = useState("");
  const [del, setDel] = useState<DestinationAddress | null>(null);
  const add = useApiMutation((e: string) => api("/cloudflare/destinations", { method: "POST", body: { email: e } }), [["destinations"]]);
  const remove = useApiMutation((id: string) => api(`/cloudflare/destinations/${encodeURIComponent(id)}`, { method: "DELETE" }), [["destinations"]]);

  // An address is confirmed from its owner's mailbox, so look again when they come back from there.
  const waiting = data?.addresses.some((a) => !a.verified);
  useEffect(() => {
    if (!waiting) return;
    const look = () => void refetch();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [waiting, refetch]);

  return (
    <>
      <Panel>
        <Row>
          <About heading title="Verified addresses" className="flex-[1_1_16rem]">{needsVerifying ? "Copies go only to these. Cloudflare emails each new one a link to confirm." : "On Workers Paid you can send to any address. This list matters only on Free."}</About>
          <form className="flex flex-wrap gap-2 max-sm:w-full max-sm:flex-nowrap" onSubmit={async (e) => {
            e.preventDefault();
            try { await add.mutateAsync(email.trim().toLowerCase()); toast.success(`Verification email sent to ${email}`); setEmail(""); } catch (err) { toast.error((err as Error).message); }
          }}>
            <Input type="email" required aria-label="Address to verify" placeholder="you@example.com" className={cn(settingsField, "w-56 max-sm:w-auto max-sm:flex-1")} value={email} onChange={(e) => setEmail(e.target.value)} />
            <Button type="submit" className={settingsButton} disabled={add.isPending}>{add.isPending && <Loader2 className="animate-spin" />} Add</Button>
          </form>
        </Row>
        {isLoading && <Row className="justify-start text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Getting your addresses…</Row>}
        {error && <Row className="justify-start text-destructive"><AlertTriangle className="size-4" /> Couldn't load addresses. {(error as Error).message}</Row>}
        {data?.configured && (
          <PanelTable className="max-sm:[&_tbody_th]:col-span-1 max-sm:[&_tbody_th]:self-center" head={[["Address", "40%"], ["Status", "18%"], ["Used by", "27%"], ["Remove", "15%"]]}>
            {data.addresses.length === 0 && <tr><td colSpan={4} className="text-muted-foreground">No addresses yet.</td></tr>}
            {data.addresses.map((a) => (
              <tr key={a.id}>
                <th scope="row" className="font-medium break-all">{a.email}</th>
                <td data-label="Status" className={cn("font-semibold", a.verified ? "text-ok" : "text-muted-foreground")}>{a.verified ? "Verified" : "Waiting"}</td>
                <td data-label="Used by" className="text-muted-foreground">{a.used_by.length ? a.used_by.join(", ") : "Not used"}</td>
                <td className="max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-self-end"><Button variant="outline" className="size-11 rounded-[10px]" aria-label={`Remove ${a.email}`} onClick={() => setDel(a)}><X /></Button></td>
              </tr>
            ))}
          </PanelTable>
        )}
      </Panel>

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
