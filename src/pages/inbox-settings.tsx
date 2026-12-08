import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FlaskConical, Globe, Inbox as InboxIcon, KeyRound, Loader2, Pause, Play, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { ConnectPanel, type Fresh } from "@/components/connect-panel";
import { EmailCopies, useEmailProblem } from "@/components/forwarding-section";
import { PageHeader } from "@/components/page-header";
import { BasicsSection, ContentSection, FiltersSection, LimitsSection, WebsiteSection, draftToBody, inboxToDraft, type Draft } from "@/components/inbox-form";
import { api, MAIL_KEYS, useApiMutation, useInbox, useInstance } from "@/lib/api";
import { ExportCard } from "@/components/export-card";
import { DestinationsSection } from "@/components/destinations-section";
import { kindMeta } from "@/lib/kinds";

const emptyForProblem = { forward_enabled: false, forward_provider: "cloudflare", forward_to: [], sender_domain: "", sender_local: "" } as unknown as Draft;

export default function InboxSettings() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const rawTab = params.get("tab");
  const tab = rawTab === "forwarding" || rawTab === "email" || rawTab === "forward" ? "relay" : (rawTab ?? "connect"); // (earlier names of this tab)
  const { data, isLoading } = useInbox(id);
  const { data: instance } = useInstance();
  const [d, setD] = useState<Draft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [fresh, setFresh] = useState<Fresh>({ key: null, secret: null });
  useEffect(() => setFresh({ key: null, secret: null }), [id]); // never show one inbox's new key on another

  const m = data?.inbox;
  useEffect(() => {
    if (!m) return;
    const d0 = inboxToDraft(m);
    const chosen = params.get("provider"); // set when coming back from connecting a provider
    setD(chosen === "cloudflare" || chosen === "resend" ? { ...d0, forward_provider: chosen } : d0);
  }, [m?.updated_at, m?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = [["inbox", id], ...MAIL_KEYS, ["instance"]];
  const patch = useApiMutation((body: unknown) => api(`/inboxes/${id}`, { method: "PATCH", body }), refresh);
  const remove = useApiMutation(() => api(`/inboxes/${id}`, { method: "DELETE" }), refresh);
  const sendTest = useApiMutation(() => api<{ forwarded: boolean }>(`/inboxes/${id}/send-test`, { method: "POST" }), refresh);

  const emailProblem = useEmailProblem(d ?? emptyForProblem, { enabled: !!m?.forward_enabled, to: m?.forward_to ?? [], provider: m?.forward_provider ?? "cloudflare" });

  if (isLoading || !m || !d) return <div className="space-y-4"><Skeleton className="h-10 w-64" /><Skeleton className="h-96" /></div>;

  const set = (p: Partial<Draft>) => setD((x) => ({ ...x!, ...p }));
  const baseUrl = instance?.instance.base_url ?? location.origin;
  const dirty = JSON.stringify(draftToBody(d)) !== JSON.stringify(draftToBody(inboxToDraft(m)));

  const save = async () => {
    try {
      await patch.mutateAsync({ ...draftToBody(d), turnstile_secret: d.turnstile_secret === m.turnstile_secret ? undefined : d.turnstile_secret });
      toast.success("Saved");
    } catch (e) { toast.error((e as Error).message); }
  };
  const toggleStatus = async () => {
    try { await patch.mutateAsync({ status: m.status === "active" ? "paused" : "active" }); toast.success(m.status === "active" ? "Inbox paused" : "Inbox resumed"); }
    catch (e) { toast.error((e as Error).message); }
  };
  const runTest = async () => {
    try {
      const r = await sendTest.mutateAsync(undefined as never);
      toast.success(r.forwarded ? "Test message added, and a copy was emailed" : "Test message added to the inbox");
    } catch (e) { toast.warning("The test message is in the inbox, but the email copy failed", { description: (e as Error).message }); }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-2">{m.name}
          <Badge variant={m.status === "active" ? "secondary" : "outline"}>{m.status}</Badge>
          <Badge variant="outline" className="gap-1">{(() => { const k = kindMeta(m.kind); return <><k.icon className="size-3" />{k.title}</>; })()}</Badge>
          <Badge variant="outline" className="gap-1">{m.mode === "server" ? <KeyRound className="size-3" /> : <Globe className="size-3" />}{m.mode === "server" ? "from a service" : "from the browser"}</Badge></span>}
        description={m.forward_enabled && m.forward_to.length ? <span className="text-xs">{m.forward_rules.length ? "Emails matching messages to" : "Also emails a copy to"} {m.forward_to.join(", ")}</span> : <span className="text-xs">Messages stay in this inbox. No email copies.</span>}
        actions={<>
          <Button asChild size="sm"><Link to={`/mail/inbox/${id}`}><InboxIcon /> Open inbox</Link></Button>
          <Button variant="outline" size="sm" onClick={runTest} disabled={sendTest.isPending}>{sendTest.isPending ? <Loader2 className="animate-spin" /> : <FlaskConical />} Send a test message</Button>
          <Button variant="outline" size="sm" onClick={toggleStatus} disabled={patch.isPending}>{m.status === "active" ? <><Pause /> Pause</> : <><Play /> Resume</>}</Button>
        </>}
      />

      <Tabs value={tab} onValueChange={(v) => setParams({ tab: v }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="connect">Connect</TabsTrigger>
          <TabsTrigger value="relay">Relay</TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
        </TabsList>

        <TabsContent value="connect" className="space-y-6 pt-4">
          <ConnectPanel key={m.id} inbox={m} keys={data!.keys} baseUrl={baseUrl} fresh={fresh} setFresh={(p) => setFresh((f) => ({ ...f, ...p }))} />
        </TabsContent>

        <TabsContent value="relay" className="space-y-6 pt-4">
          <p className="text-sm text-muted-foreground">The inbox keeps every message. A relay also sends new ones on, all of them or only those matching its conditions. Spam is never relayed. If a relay fails it is tried again at once, after 5 minutes and after 30 more; after that, retry it from the message.</p>
          <Card>
            <CardHeader><CardTitle className="text-base">Email</CardTitle><CardDescription>Emails a copy through Cloudflare or Resend. Changes here are saved with “Save changes”.</CardDescription></CardHeader>
            <CardContent><EmailCopies d={d} set={set} /></CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Chat, push and webhooks</CardTitle><CardDescription>Discord, Slack, Telegram, your phone (ntfy) or your own HTTPS endpoint. Each can have its own conditions.</CardDescription></CardHeader>
            <CardContent><DestinationsSection inboxId={m.id} destinations={data!.destinations ?? []} /></CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="settings" className="space-y-6 pt-4">
          <Card><CardHeader><CardTitle className="text-base">General</CardTitle></CardHeader><CardContent><BasicsSection d={d} set={set} formId={m.slug} /></CardContent></Card>
          {m.mode === "browser" && <Card><CardHeader><CardTitle className="text-base">Spam protection</CardTitle><CardDescription>Keeps bots and other websites out of your form.</CardDescription></CardHeader><CardContent><WebsiteSection d={d} set={set} /></CardContent></Card>}
          <Card><CardHeader><CardTitle className="text-base">Limits</CardTitle><CardDescription>Stops floods and oversized messages.</CardDescription></CardHeader><CardContent><LimitsSection d={d} set={set} /></CardContent></Card>
          <Card><CardHeader><CardTitle className="text-base">Filters</CardTitle><CardDescription>Messages these reject go to Spam. Which messages get relayed is set on the Relay tab.</CardDescription></CardHeader><CardContent><FiltersSection d={d} set={set} /></CardContent></Card>
          <Card><CardHeader><CardTitle className="text-base">Subject, replies and storage</CardTitle></CardHeader><CardContent><ContentSection d={d} set={set} /></CardContent></Card>
          <ExportCard inboxId={m.id} inboxName={m.name} />
          <Card className="border-destructive/40">
            <CardHeader><CardTitle className="text-base text-destructive">Danger zone</CardTitle><CardDescription>Removes the inbox, its keys and every stored message.</CardDescription></CardHeader>
            <CardContent><Button variant="destructive" onClick={() => setConfirmDelete(true)}><Trash2 /> Delete inbox</Button></CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {tab !== "connect" && (
        <div className="sticky bottom-4 z-10 flex items-center justify-between gap-3 rounded-lg border bg-background/95 p-3 shadow-lg backdrop-blur">
          <span className="text-sm text-muted-foreground">{emailProblem ?? (dirty ? "You have unsaved changes." : "All changes saved.")}</span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => setD(inboxToDraft(m))} disabled={!dirty}>Discard</Button>
            <Button onClick={save} disabled={!dirty || patch.isPending || !!emailProblem}>{patch.isPending ? <Loader2 className="animate-spin" /> : <Save />} Save changes</Button>
          </div>
        </div>
      )}

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Delete “{m.name}”?</AlertDialogTitle><AlertDialogDescription>This deletes the inbox, its keys and all its messages. Forms posting to it will get a “not found”.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { await remove.mutateAsync(undefined as never); qc.removeQueries({ queryKey: ["inbox", id] }); toast.success("Inbox deleted"); navigate("/mail"); }}>Delete</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
