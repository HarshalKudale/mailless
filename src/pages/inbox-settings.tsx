import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FlaskConical, Globe, Inbox as InboxIcon, KeyRound, Loader2, Pause, Play, Plus, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { CopyButton } from "@/components/copy-button";
import { EmailCopies, useEmailProblem } from "@/components/forwarding-section";
import { IntegrationGuide } from "@/components/integration-guide";
import { PageHeader } from "@/components/page-header";
import { BasicsSection, ContentSection, FiltersSection, SecuritySection, draftToBody, inboxToDraft, type Draft } from "@/components/inbox-form";
import { api, MAIL_KEYS, timeAgo, useApiMutation, useInbox, useInstance } from "@/lib/api";
import { ExportCard } from "@/components/export-card";
import { SigningCard } from "@/components/signing-card";
import { DestinationsSection } from "@/components/destinations-section";
import { kindMeta } from "@/lib/kinds";
import type { KeyScope } from "@shared/types";

const emptyForProblem = { forward_enabled: false, forward_provider: "cloudflare", forward_to: [], sender_domain: "", sender_local: "" } as unknown as Draft;

export default function InboxSettings() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const rawTab = params.get("tab");
  const tab = rawTab === "forwarding" || rawTab === "email" ? "forward" : (rawTab ?? "connect"); // (this tab used to be called Email Copies, then Email)
  const { data, isLoading } = useInbox(id);
  const { data: instance } = useInstance();
  const [d, setD] = useState<Draft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newKey, setNewKey] = useState<{ value: string; scope: KeyScope } | null>(null);
  const [revoke, setRevoke] = useState<string | null>(null);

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
  const addKey = useApiMutation((v: { name: string; scope: KeyScope }) => api<{ api_key: string }>(`/inboxes/${id}/keys`, { method: "POST", body: v }), refresh);
  const delKey = useApiMutation((keyId: string) => api(`/inboxes/${id}/keys/${keyId}`, { method: "DELETE" }), refresh);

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
  const createKey = async (scope: KeyScope) => {
    try { const r = await addKey.mutateAsync({ name: `${scope === "read" ? "Read" : scope === "hook" ? "URL" : "Send"} key ${(data?.keys.filter((k) => k.scope === scope).length ?? 0) + 1}`, scope }); setNewKey({ value: r.api_key, scope }); }
    catch (e) { toast.error((e as Error).message); }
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
          <Badge variant="outline" className="gap-1">{m.mode === "server" ? <KeyRound className="size-3" /> : <Globe className="size-3" />}{m.mode === "server" ? "uses keys" : "from the browser"}</Badge></span>}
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
          <TabsTrigger value="forward">Forward</TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
        </TabsList>

        <TabsContent value="connect" className="space-y-6 pt-4">
          <Card><CardHeader><CardTitle className="text-base">Add it to your site</CardTitle><CardDescription>Post to this address and the message shows up in the inbox.</CardDescription></CardHeader>
            <CardContent><IntegrationGuide inbox={m} baseUrl={baseUrl} apiKey={newKey?.scope === "send" ? newKey.value : null} /></CardContent></Card>

          <Card>
            <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle className="text-base">Secret keys</CardTitle>
                <CardDescription>Shown once when created. A <b>send</b> key posts messages in{m.mode === "browser" ? " (not used for website inboxes)" : ""}; a <b>read</b> key lets a script list this inbox over REST.{m.mode === "server" && <> A <b>URL key</b> goes in the address (<code>?key=</code>) for services that can't set headers.</>}</CardDescription>
              </div>
              <div className="flex gap-2">
                {m.mode === "server" && <Button size="sm" onClick={() => createKey("send")} disabled={addKey.isPending}><Plus /> Send key</Button>}
                {m.mode === "server" && <Button size="sm" variant="outline" onClick={() => createKey("hook")} disabled={addKey.isPending}><Plus /> URL key</Button>}
                <Button size="sm" variant="outline" onClick={() => createKey("read")} disabled={addKey.isPending}><Plus /> Read key</Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {newKey && (
                <Alert className="border-amber-500/40 bg-amber-500/5"><KeyRound /><AlertTitle>New {newKey.scope} key — copy it now, it won't be shown again</AlertTitle>
                  <AlertDescription>
                    <div className="mt-1 flex items-center gap-2 rounded-md border bg-background px-3 py-2 font-mono text-sm"><span className="min-w-0 flex-1 break-all">{newKey.value}</span><CopyButton value={newKey.value} label="key" /></div>
                    {newKey.scope === "hook" && <p className="mt-2 text-xs">Use it as <code className="break-all">{baseUrl}/v1/send/{m.slug}?key={newKey.value}</code>. Web addresses end up in logs and dashboards, so use a URL key only where a header isn't possible. It can post but not read, and you can revoke it on its own.</p>}
                    {newKey.scope === "read" && <p className="mt-2 text-xs">Anyone with this key can read every message in this inbox, including senders' contact details. Keep it on a server.</p>}
                  </AlertDescription></Alert>
              )}
              {data!.keys.length === 0 ? <p className="text-sm text-muted-foreground">No keys yet.</p> : (
                <Table>
                  <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Can</TableHead><TableHead>Key</TableHead><TableHead>Last used</TableHead><TableHead className="w-10" /></TableRow></TableHeader>
                  <TableBody>
                    {data!.keys.map((k) => (
                      <TableRow key={k.id} className={k.revoked_at ? "opacity-50" : ""}>
                        <TableCell>{k.name} {k.revoked_at && <Badge variant="outline">revoked</Badge>}</TableCell>
                        <TableCell><Badge variant="secondary">{k.scope === "read" ? "read" : k.scope === "hook" ? "URL" : "send"}</Badge></TableCell>
                        <TableCell className="font-mono text-xs">{k.prefix}…</TableCell>
                        <TableCell className="text-muted-foreground">{timeAgo(k.last_used_at)}</TableCell>
                        <TableCell>{!k.revoked_at && <Button variant="ghost" size="icon-sm" aria-label="Revoke key" onClick={() => setRevoke(k.id)}><Trash2 /></Button>}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {data!.keys.some((k) => k.scope === "read" && !k.revoked_at) && (
                <div className="space-y-1.5 text-sm">
                  <div className="font-medium">Reading this inbox from a script</div>
                  <pre className="overflow-x-auto rounded-md border bg-muted/40 p-3 text-xs">{`curl '${baseUrl}/v1/inbox/${m.slug}/messages?unread=1' \\\n  -H 'Authorization: Bearer YOUR_READ_KEY'\n\n# then mark one as read:\ncurl -X PATCH '${baseUrl}/v1/inbox/${m.slug}/messages/MESSAGE_ID' \\\n  -H 'Authorization: Bearer YOUR_READ_KEY' -H 'Content-Type: application/json' -d '{"read":true}'`}</pre>
                </div>
              )}
            </CardContent>
          </Card>
          {m.mode === "server" && <SigningCard inbox={m} baseUrl={baseUrl} />}
        </TabsContent>

        <TabsContent value="forward" className="space-y-6 pt-4">
          <Card>
            <CardHeader><CardTitle className="text-base">Email</CardTitle><CardDescription>Optional. The inbox keeps every message; this also emails a copy of new ones, all of them or only those that match your conditions. Changes here are saved with “Save changes”.</CardDescription></CardHeader>
            <CardContent><EmailCopies d={d} set={set} /></CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Chat and push</CardTitle><CardDescription>Optional. Also send new messages to Discord, Slack, Telegram or your phone (ntfy); each destination can have its own conditions. Spam and rejected requests are never sent.</CardDescription></CardHeader>
            <CardContent><DestinationsSection inboxId={m.id} destinations={data!.destinations ?? []} /></CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="settings" className="space-y-6 pt-4">
          <Card><CardHeader><CardTitle className="text-base">General</CardTitle></CardHeader><CardContent><BasicsSection d={d} set={set} modeLocked formId={m.slug} /></CardContent></Card>
          <Card><CardHeader><CardTitle className="text-base">Spam protection</CardTitle></CardHeader><CardContent><SecuritySection d={d} set={set} /></CardContent></Card>
          <Card><CardHeader><CardTitle className="text-base">Subject and replies</CardTitle></CardHeader><CardContent><ContentSection d={d} set={set} /></CardContent></Card>
          <Card><CardHeader><CardTitle className="text-base">Filters</CardTitle></CardHeader><CardContent><FiltersSection d={d} set={set} /></CardContent></Card>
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
      <AlertDialog open={!!revoke} onOpenChange={(o) => !o && setRevoke(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Revoke this key?</AlertDialogTitle><AlertDialogDescription>Backends using it will immediately start getting 401.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { if (revoke) { await delKey.mutateAsync(revoke); toast.success("Key revoked"); setRevoke(null); } }}>Revoke</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
