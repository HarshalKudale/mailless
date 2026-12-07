import { useState } from "react";
import { Loader2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CopyButton } from "@/components/copy-button";
import { api, MAIL_KEYS, useApiMutation } from "@/lib/api";
import type { Inbox, SigningScheme } from "@shared/types";

const SCHEMES: { value: Exclude<SigningScheme, "">; title: string }[] = [
  { value: "github", title: "GitHub (X-Hub-Signature-256)" },
  { value: "standard", title: "Standard Webhooks (Svix and others)" },
];

/**
 * Lets services that sign their requests (instead of sending a key) post to a server inbox. The scheme is chosen here, not by
 * the sender. The secret is stored encrypted and shown only when it is generated.
 */
export function SigningCard({ inbox, baseUrl }: { inbox: Inbox; baseUrl: string }) {
  const [scheme, setScheme] = useState<Exclude<SigningScheme, "">>("github");
  const [pasted, setPasted] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const refresh = [["inbox", inbox.id], ...MAIL_KEYS];
  const save = useApiMutation((v: { scheme: string; secret?: string }) => api<{ secret?: string }>(`/inboxes/${inbox.id}/signing`, { method: "PUT", body: v }), refresh);
  const off = useApiMutation(() => api(`/inboxes/${inbox.id}/signing`, { method: "DELETE" }), refresh);
  const url = `${baseUrl}/v1/send/${inbox.slug}`;
  const active = inbox.signing_configured ? inbox.signing_scheme : "";

  const turnOn = async (s: Exclude<SigningScheme, "">, secret?: string) => {
    try {
      const r = await save.mutateAsync({ scheme: s, secret: secret || undefined });
      setFresh(r.secret ?? null);
      setPasted("");
      toast.success(r.secret ? "Signing secret created" : "Signing secret saved");
    } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">Signed webhooks {active && <Badge variant="secondary" className="gap-1"><ShieldCheck className="size-3" />{active === "github" ? "GitHub" : "Standard Webhooks"}</Badge>}</CardTitle>
        <CardDescription>For services that sign what they send instead of sending a key, like GitHub. Requests with a valid signature are accepted; a wrong signature is always refused.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {fresh && (
          <Alert className="border-amber-500/40 bg-amber-500/5"><ShieldCheck /><AlertTitle>Signing secret: copy it now, it won't be shown again</AlertTitle>
            <AlertDescription>
              <div className="mt-1 flex items-center gap-2 rounded-md border bg-background px-3 py-2 font-mono text-sm"><span className="min-w-0 flex-1 break-all">{fresh}</span><CopyButton value={fresh} label="secret" /></div>
            </AlertDescription></Alert>
        )}

        {!active ? (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void turnOn(scheme, pasted.trim()); }}>
            <Field>
              <FieldLabel htmlFor="signing-scheme">Who signs the requests?</FieldLabel>
              <Select value={scheme} onValueChange={(v) => setScheme(v as typeof scheme)}>
                <SelectTrigger id="signing-scheme" className="max-w-sm"><SelectValue /></SelectTrigger>
                <SelectContent>{SCHEMES.map((s) => <SelectItem key={s.value} value={s.value}>{s.title}</SelectItem>)}</SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="signing-secret">Secret <span className="text-muted-foreground">(optional)</span></FieldLabel>
              <Input id="signing-secret" className="max-w-sm font-mono text-xs" autoComplete="off" spellCheck={false} placeholder={scheme === "standard" ? "whsec_…" : ""} value={pasted} onChange={(e) => setPasted(e.target.value)} />
              <FieldDescription>{scheme === "standard" ? "Paste the secret your provider gave you (it starts with whsec_), or leave empty to create one." : "Leave empty to create one, then paste it into GitHub's Secret field."}</FieldDescription>
            </Field>
            <Button type="submit" disabled={save.isPending}>{save.isPending && <Loader2 className="animate-spin" />} Turn on signed webhooks</Button>
          </form>
        ) : (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">The secret is stored encrypted and can't be shown again. Create a new one to replace it, and update the sender.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={save.isPending} onClick={() => void turnOn(active)}>{save.isPending && <Loader2 className="animate-spin" />} Create a new secret</Button>
              <Button variant="ghost" size="sm" disabled={off.isPending} onClick={async () => { try { await off.mutateAsync(undefined as never); setFresh(null); toast.success("Signed webhooks turned off"); } catch (e) { toast.error((e as Error).message); } }}>Turn off</Button>
            </div>
          </div>
        )}

        {(active || !fresh) && (
          <div className="space-y-1.5 text-sm">
            <div className="font-medium">{(active || scheme) === "github" ? "In GitHub: Settings → Webhooks → Add webhook" : "What the sender must send"}</div>
            {(active || scheme) === "github" ? (
              <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                <li>Payload URL: <code className="break-all text-foreground">{url}</code></li>
                <li>Content type: <b>application/json</b></li>
                <li>Secret: the one above</li>
                <li>GitHub's signature has no timestamp, so someone who captured a request could replay it. Payloads up to 512 KB are accepted.</li>
              </ul>
            ) : (
              <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                <li>POST to <code className="break-all text-foreground">{url}</code></li>
                <li>Headers <code className="text-foreground">webhook-id</code>, <code className="text-foreground">webhook-timestamp</code> (unix seconds) and <code className="text-foreground">webhook-signature</code> (<code className="text-foreground">v1,&lt;base64&gt;</code>)</li>
                <li>Requests more than 5 minutes old are refused. Payloads up to 512 KB are accepted.</li>
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
