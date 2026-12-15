import { useState } from "react";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { choiceTile, settingsButton, settingsField } from "@/components/settings-panel";
import { ConfigureProvider } from "@/components/configure-provider";
import { Drawer, drawerActions } from "@/components/inbox/drawer";
import { SenderFields } from "@/components/inbox/sender-fields";
import { inboxToDraft, senderEmail } from "@/components/inbox-form";
import { api, ApiError, MAIL_KEYS, useApiMutation, useDestinations, useInstance } from "@/lib/api";
import { useUiExtension } from "@/lib/extension";
import { cn } from "@/lib/utils";
import type { DestinationType, Inbox } from "@shared/types";

type Type = "email" | DestinationType;
const TYPES: [Type, string, string][] = [
  ["email", "Email", "An address"], ["discord", "Discord", "Channel webhook"], ["slack", "Slack", "Incoming webhook"],
  ["telegram", "Telegram", "Bot and chat"], ["ntfy", "ntfy", "Phone push"], ["webhook", "Webhook", "Any HTTPS URL"],
];

/** An ntfy.sh topic is public: anyone who knows the name can read it, so the name is the password. */
const newTopic = () => "postsink-" + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");

type Problem = { field?: string; code?: string; message: string };

export function AddRelay({ inbox, emails, destinations, onClose }: { inbox: Inbox; emails: number; destinations: number; onClose: () => void }) {
  const refused = useInstance().data?.instance.refused ?? {};
  const note = useUiExtension()?.paidNote ?? "Not on your plan";
  const [type, setType] = useState<Type>("email");
  const [cfg, setCfg] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [sender, setSender] = useState(() => inboxToDraft(inbox));
  const [problem, setProblem] = useState<Problem | null>(null);

  const keys = [["inbox", inbox.id], ["destinations"], ...MAIL_KEYS];
  const create = useApiMutation(() => type === "email"
    ? api(`/inboxes/${inbox.id}/addresses`, { method: "POST", body: { address: cfg.address, mode: "rule_only", ...(inbox.sender_email ? {} : { sender_email: senderEmail(sender), forward_provider: sender.forward_provider }) } })
    : api(`/inboxes/${inbox.id}/destinations`, { method: "POST", body: { type, name, mode: "rule_only", config: cfg } }), keys);
  // Through Cloudflare an address has to have had a test delivered; Resend sends to any address.
  const provider = inbox.sender_email ? inbox.forward_provider : sender.forward_provider;
  const { data: known } = useDestinations();
  const tested = (known?.addresses ?? []).filter((a) => a.test.status === "tested").map((a) => a.email);

  const set = (k: string, v: string) => { setCfg((c) => ({ ...c, [k]: v })); setProblem(null); };
  const full = type === "email" ? emails >= 10 : destinations >= 5;
  const filled = type === "email" ? !!cfg.address?.trim() && (!!inbox.sender_email || !!senderEmail(sender))
    : type === "telegram" ? !!cfg.token && !!cfg.chat_id : type === "ntfy" ? !!cfg.topic : !!cfg.url;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await create.mutateAsync(undefined as never);
      toast.success("Relay added");
      onClose();
    } catch (err) {
      setProblem({ message: (err as Error).message, ...(err instanceof ApiError ? { field: err.field, code: err.code } : {}) });
    }
  };

  const text = (key: string, label: string, props: React.ComponentProps<typeof Input> = {}, help?: React.ReactNode, after?: React.ReactNode) => (
    <label className="flex flex-col gap-1.5 font-medium">{label}
      <span className="flex gap-2">
        <Input className={settingsField} autoComplete="off" spellCheck={false} value={cfg[key] ?? ""} onChange={(e) => set(key, e.target.value)} aria-invalid={problem?.field === key} {...props} />
        {after}
      </span>
      {problem?.field === key ? <span className="text-[13px] font-normal text-destructive">{problem.message}</span> : help && <span className="text-[13px] font-normal text-muted-foreground">{help}</span>}
    </label>
  );
  const shown = problem && !["url", "token", "chat_id", "topic", "server", "secret", "address"].includes(problem.field ?? "") ? problem : null;
  const why = Object.entries(refused).find(([k]) => k.startsWith("relay:"))?.[1];

  return (
    <Drawer open onClose={onClose} title="Add a relay"
      footer={<div className={cn(drawerActions, "ml-auto")}>
        <Button variant="outline" className={settingsButton} onClick={onClose}>Cancel</Button>
        <Button type="submit" form="add-relay" className={settingsButton} disabled={!filled || full || create.isPending}>{create.isPending && <Loader2 className="animate-spin" />}Add relay</Button>
      </div>}>
      <form id="add-relay" onSubmit={submit} className="flex flex-col gap-6">
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3" role="group" aria-label="Type">
          {TYPES.map(([id, title, hint]) => {
            const off = !!refused[`relay:${id}`];
            return (
              <button key={id} type="button" aria-pressed={type === id} disabled={off} onClick={() => { setType(id); setCfg({}); setName(""); setProblem(null); }} className={cn(choiceTile(type === id), "px-3.5 py-3 disabled:cursor-default disabled:opacity-45")}>
                <span className="block font-semibold">{title}</span><span className="text-[13px] text-muted-foreground">{off ? note : hint}</span>
              </button>
            );
          })}
        </div>
        {why && <p className="-mt-3 text-[13px] text-muted-foreground">{why}</p>}

        {type === "email" && provider === "resend" && text("address", "Send to", { type: "email", placeholder: "you@example.com" })}
        {type === "email" && provider !== "resend" && (
          <div className="flex flex-col gap-2">
            <span className="font-medium">Send to</span>
            {tested.length > 0 ? (
              <div className="flex flex-wrap gap-2" role="group" aria-label="Send to">
                {tested.map((a) => (
                  <button key={a} type="button" aria-pressed={cfg.address === a} disabled={inbox.forward_to.includes(a)} onClick={() => set("address", a)} className={cn(choiceTile(cfg.address === a), "px-3.5 py-2.5 break-all disabled:cursor-default disabled:opacity-45")}>{a}</button>
                ))}
              </div>
            ) : (
              <p className="text-[13px] text-muted-foreground">No address has had a test delivered yet.</p>
            )}
            <span className="text-[13px] text-muted-foreground">Only addresses that have had a test email delivered are listed. <Link className="underline underline-offset-2" to="/settings?tab=cloudflare">Add or test one in Account settings</Link>.</span>
          </div>
        )}
        {(type === "discord" || type === "slack") && text("url", type === "discord" ? "Webhook URL" : "Incoming webhook URL",
          { type: "password", placeholder: type === "discord" ? "https://discord.com/api/webhooks/…" : "https://hooks.slack.com/services/…" }, "Stored encrypted and never shown again.")}
        {type === "webhook" && <>
          {text("url", "Endpoint URL", { placeholder: "https://api.example.com/hooks" }, "Each message is posted as it arrived, never with your keys or cookies. Stored encrypted.")}
          {text("secret", "Signing secret (optional)", { type: "password" }, <>Adds <code>X-PostSink-Signature-V2</code>, a timestamped HMAC-SHA256 of the body.</>)}
        </>}
        {type === "telegram" && <>
          {text("token", "Bot token", { type: "password", placeholder: "123456789:AA…" }, "Create a bot with @BotFather and paste its token. Stored encrypted.")}
          {text("chat_id", "Chat ID", { placeholder: "-1001234567890 or @mychannel" }, "Add the bot to the chat first, then send it a message so it can reply there.")}
        </>}
        {type === "ntfy" && <>
          {text("topic", "Topic", { placeholder: "a long, hard-to-guess name" }, "Anyone who knows the topic can read it.",
            <Button type="button" variant="outline" className={settingsButton} onClick={() => set("topic", newTopic())}>Generate</Button>)}
          {text("server", "Server (optional)", { placeholder: "https://ntfy.sh" }, "Leave empty for ntfy.sh.")}
          {text("token", "Access token (optional)", { type: "password", placeholder: "tk_…" })}
        </>}
        {type !== "email" && (
          <label className="flex flex-col gap-1.5 font-medium">Name (optional)
            <Input className={settingsField} value={name} onChange={(e) => setName(e.target.value)} placeholder={TYPES.find((t) => t[0] === type)![1]} />
          </label>
        )}

        {type === "email" && !inbox.sender_email && (
          <div className="flex flex-col gap-2.5">
            <h3 className="font-semibold">Sent from</h3>
            <SenderFields d={sender} set={(p) => { setSender((s) => ({ ...s, ...p })); setProblem(null); }} />
          </div>
        )}

        <p className="text-[13px] text-muted-foreground">A new relay receives nothing until a relay rule sends messages to it. Add one under <Link className="underline underline-offset-2" to={`?tab=rules`} onClick={onClose}>Rules</Link>.</p>

        {full && <p className="text-[13px] text-muted-foreground">{type === "email" ? "10 addresses is the most per inbox." : "5 chat, push and webhook relays is the most per inbox."}</p>}
        {shown && <p className="text-[13px] text-destructive" role="alert">{shown.message}</p>}
        {(problem?.code === "forwarding_needs_cloudflare" || problem?.code === "forwarding_needs_resend") && <ConfigureProvider provider={problem.code === "forwarding_needs_resend" ? "resend" : "cloudflare"} />}
        {(problem?.code === "sender_untested" || problem?.code === "recipient_untested") && <Button asChild variant="outline" className={cn(settingsButton, "self-start")}><Link to="/settings?tab=cloudflare">Open Account settings to send a test</Link></Button>}
      </form>
    </Drawer>
  );
}
