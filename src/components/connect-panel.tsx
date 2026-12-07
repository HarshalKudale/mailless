import { useState } from "react";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { CopyButton } from "@/components/copy-button";
import { Endpoint, IntegrationGuide } from "@/components/integration-guide";
import { SigningSetup } from "@/components/signing-setup";
import { api, MAIL_KEYS, timeAgo, useApiMutation } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ApiKey, Inbox, KeyScope } from "@shared/types";

/** Things shown once. The page holds them, so switching tabs or views doesn't lose one before it is copied. */
export interface Fresh { key: { value: string; scope: KeyScope } | null; secret: string | null }

type Method = "key" | "signed" | "url";
const METHODS: { value: Method; title: string; text: string }[] = [
  { value: "key", title: "My own code", text: "A script, CI job or server that can set a header." },
  { value: "signed", title: "GitHub or similar", text: "A service that asks for a webhook secret." },
  { value: "url", title: "Only a URL", text: "A service with nowhere to put a key or secret." },
];
const KEY_NAMES: Record<KeyScope, string> = { send: "Send", hook: "URL", read: "Read" };

/**
 * The Connect tab. Website forms just get their snippet. Otherwise one question, "what is sending?", picks which of the
 * three ways in to show; it only changes what is on screen, since all three work at the same time.
 */
export function ConnectPanel({ inbox, keys, baseUrl, fresh, setFresh }: { inbox: Inbox; keys: ApiKey[]; baseUrl: string; fresh: Fresh; setFresh: (p: Partial<Fresh>) => void }) {
  const url = `${baseUrl}/v1/send/${inbox.slug}`;
  const live = (scope: KeyScope) => keys.some((k) => k.scope === scope && !k.revoked_at);
  const [method, setMethod] = useState<Method>(() => (inbox.signing_configured ? "signed" : live("hook") ? "url" : "key"));
  const [revoke, setRevoke] = useState<string | null>(null);

  const refresh = [["inbox", inbox.id], ...MAIL_KEYS];
  const addKey = useApiMutation((v: { name: string; scope: KeyScope }) => api<{ api_key: string }>(`/inboxes/${inbox.id}/keys`, { method: "POST", body: v }), refresh);
  const delKey = useApiMutation((keyId: string) => api(`/inboxes/${inbox.id}/keys/${keyId}`, { method: "DELETE" }), refresh);
  const createKey = async (scope: KeyScope) => {
    try {
      const r = await addKey.mutateAsync({ name: `${KEY_NAMES[scope]} key ${keys.filter((k) => k.scope === scope).length + 1}`, scope });
      setFresh({ key: { value: r.api_key, scope } });
    } catch (e) { toast.error((e as Error).message); }
  };

  /** One kind of key: the new one (shown once), the existing ones, and a button for another. */
  const keyBlock = (scope: KeyScope, note?: React.ReactNode) => {
    const mine = keys.filter((k) => k.scope === scope);
    const shown = fresh.key?.scope === scope ? fresh.key.value : null;
    const value = shown && scope === "hook" ? `${url}?key=${shown}` : shown;
    return (
      <div className="space-y-2">
        {value && (
          <Alert className="border-amber-500/40 bg-amber-500/5"><KeyRound /><AlertTitle>{scope === "hook" ? "Your new address: copy it now" : `New ${KEY_NAMES[scope].toLowerCase()} key: copy it now`}, it won't be shown again</AlertTitle>
            <AlertDescription>
              <div className="mt-1 flex items-center gap-2 rounded-md border bg-background px-3 py-2 font-mono text-sm"><span className="min-w-0 flex-1 break-all">{value}</span><CopyButton value={value} label={scope === "hook" ? "address" : "key"} /></div>
            </AlertDescription></Alert>
        )}
        {mine.length > 0 && (
          <ul className="divide-y rounded-lg border text-sm">
            {mine.map((k) => (
              <li key={k.id} className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2", k.revoked_at && "opacity-50")}>
                <span className="font-medium">{k.name}</span>
                <code className="text-xs text-muted-foreground">{k.prefix}…</code>
                <span className="ml-auto text-xs text-muted-foreground">{k.revoked_at ? "revoked" : `last used ${timeAgo(k.last_used_at)}`}</span>
                {!k.revoked_at && <Button variant="ghost" size="icon-sm" aria-label={`Revoke ${k.name}`} onClick={() => setRevoke(k.id)}><Trash2 /></Button>}
              </li>
            ))}
          </ul>
        )}
        <Button size="sm" variant="outline" onClick={() => void createKey(scope)} disabled={addKey.isPending}><Plus /> New {scope === "hook" ? "URL" : KEY_NAMES[scope].toLowerCase()} key</Button>
        {note && <p className="text-xs text-muted-foreground">{note}</p>}
      </div>
    );
  };

  return (
    <>
      {inbox.mode === "browser" ? (
        <Card>
          <CardHeader><CardTitle className="text-base">Add it to your site</CardTitle><CardDescription>Post to this address and the message shows up in the inbox. No key needed: only your websites are allowed.</CardDescription></CardHeader>
          <CardContent><IntegrationGuide inbox={inbox} baseUrl={baseUrl} /></CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader><CardTitle className="text-base">Send messages to this inbox</CardTitle><CardDescription>Pick what is sending. All three ways use this address and work at the same time.</CardDescription></CardHeader>
          <CardContent className="space-y-5">
            <Endpoint url={url} />
            <RadioGroup value={method} onValueChange={(v) => setMethod(v as Method)} className="grid gap-3 sm:grid-cols-3" aria-label="What is sending?">
              {METHODS.map((o) => (
                <label key={o.value} htmlFor={`method-${o.value}`} className={cn("flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors", method === o.value ? "border-primary bg-primary/5" : "hover:bg-muted/50")}>
                  <RadioGroupItem value={o.value} id={`method-${o.value}`} className="mt-1" />
                  <div className="space-y-1"><div className="text-sm font-medium">{o.title}</div><p className="text-xs text-muted-foreground">{o.text}</p></div>
                </label>
              ))}
            </RadioGroup>

            {method === "key" && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">A <b>send key</b> works like a password: your code sends it with every request, in the <code>Authorization</code> header.</p>
                {keyBlock("send")}
                <IntegrationGuide inbox={inbox} baseUrl={baseUrl} apiKey={fresh.key?.scope === "send" ? fresh.key.value : null} hideUrl />
              </div>
            )}
            {method === "signed" && <SigningSetup inbox={inbox} url={url} secret={fresh.secret} onSecret={(secret) => setFresh({ secret })} />}
            {method === "url" && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">A <b>URL key</b> is part of the address you paste into the service. Web addresses end up in logs, so use this only when the other two won't work.</p>
                {keyBlock("hook")}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle className="text-base">Read messages from a script</CardTitle><CardDescription>Optional. A <b>read key</b> lets a script take messages out of this inbox. It can't send any.</CardDescription></CardHeader>
        <CardContent className="space-y-4">
          {keyBlock("read", "Anyone with a read key can see every message here, including senders' contact details. Keep it on a server.")}
          {live("read") && (
            <pre className="overflow-x-auto rounded-md border bg-muted/40 p-3 text-xs">{`curl '${baseUrl}/v1/inbox/${inbox.slug}/messages?unread=1' \\\n  -H 'Authorization: Bearer YOUR_READ_KEY'\n\n# then mark one as read:\ncurl -X PATCH '${baseUrl}/v1/inbox/${inbox.slug}/messages/MESSAGE_ID' \\\n  -H 'Authorization: Bearer YOUR_READ_KEY' -H 'Content-Type: application/json' -d '{"read":true}'`}</pre>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={!!revoke} onOpenChange={(o) => !o && setRevoke(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Revoke this key?</AlertDialogTitle><AlertDialogDescription>Anything using it will immediately start getting 401.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { if (!revoke) return; try { await delKey.mutateAsync(revoke); toast.success("Key revoked"); } catch (e) { toast.error((e as Error).message); } setRevoke(null); }}>Revoke</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
