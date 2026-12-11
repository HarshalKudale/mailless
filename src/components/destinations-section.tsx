import { useState } from "react";
import { AlertTriangle, BellRing, CheckCircle2, Loader2, MessageSquare, Plus, Send, Trash2, Webhook } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { MatchRulesEditor } from "@/components/match-rules";
import { ApiError, api, MAIL_KEYS, timeAgo, useApiMutation } from "@/lib/api";
import type { Destination, DestinationType, MatchRule } from "@shared/types";

const TYPES: { value: DestinationType; title: string; hint: string }[] = [
  { value: "discord", title: "Discord", hint: "A channel's webhook" },
  { value: "slack", title: "Slack", hint: "An incoming webhook" },
  { value: "telegram", title: "Telegram", hint: "A bot and a chat" },
  { value: "ntfy", title: "ntfy", hint: "Push to your phone" },
  { value: "webhook", title: "Webhook", hint: "Any HTTPS endpoint" },
];
const TYPE_ICON: Record<DestinationType, typeof Send> = { discord: MessageSquare, slack: MessageSquare, telegram: Send, ntfy: BellRing, webhook: Webhook };

/** An ntfy.sh topic is public: anyone who knows the name can read it, so the name is the password. */
const newTopic = () => "mailless-" + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");

function AddDialog({ inboxId, open, onOpenChange }: { inboxId: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [type, setType] = useState<DestinationType>("discord");
  const [name, setName] = useState("");
  const [cfg, setCfg] = useState<Record<string, string>>({});
  const [rules, setRules] = useState<MatchRule[]>([]);
  const [error, setError] = useState<{ field?: string; message: string } | null>(null);
  const create = useApiMutation((body: unknown) => api(`/inboxes/${inboxId}/destinations`, { method: "POST", body }), [["inbox", inboxId], ...MAIL_KEYS]);
  const set = (k: string, v: string) => { setCfg((c) => ({ ...c, [k]: v })); setError(null); };
  const reset = () => { setCfg({}); setName(""); setRules([]); setError(null); setType("discord"); };
  const bad = (f: string) => error?.field === f;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await create.mutateAsync({ type, name, config: cfg, rules });
      toast.success("Relay added");
      reset();
      onOpenChange(false);
    } catch (err) {
      setError({ field: err instanceof ApiError ? err.field : undefined, message: (err as Error).message });
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); onOpenChange(o); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Add a relay</DialogTitle>
            <DialogDescription>New messages are sent here as they arrive. The inbox keeps every message either way.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="dest-type">Where to?</FieldLabel>
              <Select value={type} onValueChange={(v) => { setType(v as DestinationType); setCfg({}); setError(null); }}>
                <SelectTrigger id="dest-type"><SelectValue /></SelectTrigger>
                <SelectContent>{TYPES.map((t) => <SelectItem key={t.value} value={t.value}>{t.title} · {t.hint}</SelectItem>)}</SelectContent>
              </Select>
            </Field>

            {(type === "discord" || type === "slack") && (
              <Field data-invalid={bad("url")}>
                <FieldLabel htmlFor="dest-url">{type === "discord" ? "Webhook URL" : "Incoming webhook URL"}</FieldLabel>
                <Input id="dest-url" type="password" autoComplete="off" spellCheck={false} placeholder={type === "discord" ? "https://discord.com/api/webhooks/…" : "https://hooks.slack.com/services/…"} value={cfg.url ?? ""} onChange={(e) => set("url", e.target.value)} aria-invalid={bad("url")} />
                {bad("url") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>{type === "discord" ? "Channel settings → Integrations → Webhooks → New webhook → Copy URL." : "In your Slack app: Incoming Webhooks → Add New Webhook to Workspace → copy the URL."} It's a secret: it's stored encrypted and can't be shown again.</FieldDescription>}
              </Field>
            )}

            {type === "webhook" && (
              <>
                <Field data-invalid={bad("url")}>
                  <FieldLabel htmlFor="dest-hook">Endpoint URL</FieldLabel>
                  <Input id="dest-hook" autoComplete="off" spellCheck={false} placeholder="https://api.example.com/hooks/mailless" value={cfg.url ?? ""} onChange={(e) => set("url", e.target.value)} aria-invalid={bad("url")} />
                  {bad("url") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>Each message is POSTed here as it arrived: the same body and headers (never your keys or cookies). If the inbox only allows some fields, just those are sent, as JSON. Stored encrypted.</FieldDescription>}
                </Field>
                <Field data-invalid={bad("secret")}>
                  <FieldLabel htmlFor="dest-secret">Signing secret <span className="text-muted-foreground">(optional)</span></FieldLabel>
                  <Input id="dest-secret" type="password" autoComplete="off" spellCheck={false} value={cfg.secret ?? ""} onChange={(e) => set("secret", e.target.value)} aria-invalid={bad("secret")} />
                  {bad("secret") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>Adds <code>X-MailLess-Signature: sha256=…</code>, an HMAC-SHA256 of the body, so your endpoint can check it came from here.</FieldDescription>}
                </Field>
              </>
            )}

            {type === "telegram" && (
              <>
                <Field data-invalid={bad("token")}>
                  <FieldLabel htmlFor="dest-token">Bot token</FieldLabel>
                  <Input id="dest-token" type="password" autoComplete="off" spellCheck={false} placeholder="123456789:AA…" value={cfg.token ?? ""} onChange={(e) => set("token", e.target.value)} aria-invalid={bad("token")} />
                  {bad("token") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>Create a bot with @BotFather and paste its token. Stored encrypted.</FieldDescription>}
                </Field>
                <Field data-invalid={bad("chat_id")}>
                  <FieldLabel htmlFor="dest-chat">Chat ID</FieldLabel>
                  <Input id="dest-chat" autoComplete="off" placeholder="-1001234567890 or @mychannel" value={cfg.chat_id ?? ""} onChange={(e) => set("chat_id", e.target.value)} aria-invalid={bad("chat_id")} />
                  {bad("chat_id") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>Add the bot to the chat first, then send it a message so it can reply there.</FieldDescription>}
                </Field>
              </>
            )}

            {type === "ntfy" && (
              <>
                <Field data-invalid={bad("topic")}>
                  <FieldLabel htmlFor="dest-topic">Topic</FieldLabel>
                  <div className="flex gap-2">
                    <Input id="dest-topic" autoComplete="off" spellCheck={false} placeholder="a long, hard-to-guess name" value={cfg.topic ?? ""} onChange={(e) => set("topic", e.target.value)} aria-invalid={bad("topic")} />
                    <Button type="button" variant="outline" onClick={() => set("topic", newTopic())}>Generate</Button>
                  </div>
                  {bad("topic") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>On ntfy.sh topics are public: anyone who knows the name can read it, so use a long random one, then subscribe to it in the ntfy app.</FieldDescription>}
                </Field>
                <Field data-invalid={bad("server")}>
                  <FieldLabel htmlFor="dest-server">Server <span className="text-muted-foreground">(optional)</span></FieldLabel>
                  <Input id="dest-server" autoComplete="off" placeholder="https://ntfy.sh" value={cfg.server ?? ""} onChange={(e) => set("server", e.target.value)} aria-invalid={bad("server")} />
                  {bad("server") ? <FieldError>{error!.message}</FieldError> : <FieldDescription>Leave empty for ntfy.sh, or give your own server's https address.</FieldDescription>}
                </Field>
                <Field data-invalid={bad("token")}>
                  <FieldLabel htmlFor="dest-ntoken">Access token <span className="text-muted-foreground">(optional)</span></FieldLabel>
                  <Input id="dest-ntoken" type="password" autoComplete="off" placeholder="tk_…" value={cfg.token ?? ""} onChange={(e) => set("token", e.target.value)} aria-invalid={bad("token")} />
                  {bad("token") && <FieldError>{error!.message}</FieldError>}
                </Field>
              </>
            )}

            <Field>
              <FieldLabel htmlFor="dest-name">Name <span className="text-muted-foreground">(optional)</span></FieldLabel>
              <Input id="dest-name" placeholder={TYPES.find((t) => t.value === type)!.title} value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field>
              <FieldLabel>Send only when</FieldLabel>
              <MatchRulesEditor rules={rules} onChange={setRules} label="Send only when" />
            </Field>
          </FieldGroup>
          {error && !error.field && <p className="text-sm text-destructive">{error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={create.isPending}>{create.isPending && <Loader2 className="animate-spin" />} Add relay</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Row({ d, inboxId }: { d: Destination; inboxId: string }) {
  const [editing, setEditing] = useState(false);
  const [rules, setRules] = useState<MatchRule[]>(d.rules);
  const keys = [["inbox", inboxId], ...MAIL_KEYS];
  const patch = useApiMutation((body: unknown) => api(`/inboxes/${inboxId}/destinations/${d.id}`, { method: "PATCH", body }), keys);
  const remove = useApiMutation(() => api(`/inboxes/${inboxId}/destinations/${d.id}`, { method: "DELETE" }), keys);
  const test = useApiMutation(() => api(`/inboxes/${inboxId}/destinations/${d.id}/test`, { method: "POST" }), keys);
  const Icon = TYPE_ICON[d.type];
  const run = async (fn: () => Promise<unknown>, ok?: string) => { try { await fn(); if (ok) toast.success(ok); } catch (e) { toast.error((e as Error).message); } };

  return (
    <li className="space-y-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-3">
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        {/* On a phone the buttons go on the next line, rather than squeezing the name to nothing. */}
        <div className="min-w-0 flex-1 basis-[calc(100%-2rem)] sm:basis-0">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
            {d.name}
            {d.last_status === "failed" && <Badge variant="outline" className="gap-1 border-destructive/40 text-destructive"><AlertTriangle className="size-3" />failed</Badge>}
            {d.last_status === "ok" && d.enabled && <Badge variant="outline" className="gap-1 text-emerald-600 dark:text-emerald-400"><CheckCircle2 className="size-3" />working</Badge>}
            {d.rules.length > 0 && <Badge variant="secondary">{d.rules.length} {d.rules.length === 1 ? "condition" : "conditions"}</Badge>}
          </div>
          <div className="text-xs text-muted-foreground">{d.summary}{d.last_at && <> · last tried {timeAgo(d.last_at)}</>}</div>
        </div>
        <Button variant="outline" size="sm" disabled={test.isPending} onClick={() => run(() => test.mutateAsync(undefined as never), "Test sent")}>{test.isPending ? <Loader2 className="animate-spin" /> : <Send />} Test</Button>
        <Button variant="ghost" size="sm" onClick={() => setEditing((v) => !v)} aria-expanded={editing}>Conditions</Button>
        <Switch checked={d.enabled} onCheckedChange={(v) => run(() => patch.mutateAsync({ enabled: v }))} aria-label={`${d.name} on or off`} />
        <Button variant="ghost" size="icon-sm" aria-label={`Remove ${d.name}`} disabled={remove.isPending} onClick={() => run(() => remove.mutateAsync(undefined as never), "Removed")}><Trash2 /></Button>
      </div>
      {d.last_status === "failed" && d.last_error && <p className="text-xs text-destructive">{d.last_error}</p>}
      {editing && (
        <div className="space-y-3 border-t pt-3">
          <MatchRulesEditor rules={rules} onChange={setRules} label={`Send to ${d.name} only when`} />
          <Button size="sm" disabled={patch.isPending || JSON.stringify(rules) === JSON.stringify(d.rules)} onClick={() => run(() => patch.mutateAsync({ rules }), "Conditions saved")}>{patch.isPending && <Loader2 className="animate-spin" />} Save conditions</Button>
        </div>
      )}
    </li>
  );
}

/** Chat and push services. Unlike the email settings, each change here is saved straight away (there is nothing to "Save"). */
export function DestinationsSection({ inboxId, destinations }: { inboxId: string; destinations: Destination[] }) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-4">
      {destinations.length === 0 ? (
        <p className="text-sm text-muted-foreground">None yet. Add one to get each new message in Discord, Slack, Telegram, as a push notification, or POSTed to your own endpoint.</p>
      ) : (
        <ul className="space-y-3">{destinations.map((d) => <Row key={d.id} d={d} inboxId={inboxId} />)}</ul>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" onClick={() => setAdding(true)} disabled={destinations.length >= 5}><Plus /> Add relay</Button>
        <span className="text-xs text-muted-foreground">Saved as soon as you add or change one: no need for “Save changes”.{destinations.length >= 5 && " (5 is the most per inbox.)"}</span>
      </div>
      <AddDialog inboxId={inboxId} open={adding} onOpenChange={setAdding} />
    </div>
  );
}
