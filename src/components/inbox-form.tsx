import { useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { ChevronDown, Globe, KeyRound, Loader2 } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TagInput } from "@/components/tag-input";
import { useDomains, useInstance, useResendDomains } from "@/lib/api";
import { DEFAULT_FILTERS, type Filters, type ForwardProvider, type Inbox, type InboxKind, type InboxMode, type MatchMode, type MatchRule } from "@shared/types";
import { KINDS } from "@/lib/kinds";
import { cn } from "@/lib/utils";

export interface Draft {
  name: string; description: string; mode: InboxMode;
  /** What the inbox is for. Only changes how it is shown. */
  kind: InboxKind;
  /** Optional email forwarding. The addresses are kept while it's off. */
  forward_enabled: boolean; forward_provider: ForwardProvider; forward_to: string[]; forward_rules: MatchRule[]; forward_match: MatchMode;
  sender_local: string; sender_domain: string; sender_name: string;
  subject_template: string; reply_to_field: string;
  allowed_origins: string[]; honeypot_field: string; turnstile_secret: string;
  filters: Filters;
  rate_limit_max: string; rate_limit_window: string; daily_limit: string; retention_days: string;
}

export const emptyDraft = (): Draft => ({
  name: "", description: "", mode: "browser", kind: "form",
  forward_enabled: false, forward_provider: "cloudflare", forward_to: [], forward_rules: [], forward_match: "all",
  sender_local: "contact", sender_domain: "", sender_name: "",
  subject_template: "[{{inbox}}] New message from {{name}}", reply_to_field: "email",
  allowed_origins: [], honeypot_field: "website", turnstile_secret: "",
  filters: { ...DEFAULT_FILTERS, requiredFields: ["email", "message"] },
  rate_limit_max: "5", rate_limit_window: "60", daily_limit: "200", retention_days: "",
});

export function inboxToDraft(m: Inbox): Draft {
  const [local, ...rest] = m.sender_email.split("@");
  return {
    name: m.name, description: m.description, mode: m.mode, kind: m.kind,
    forward_enabled: m.forward_enabled, forward_provider: m.forward_provider, forward_to: m.forward_to, forward_rules: m.forward_rules, forward_match: m.forward_match,
    sender_local: local || "contact", sender_domain: rest.join("@"), sender_name: m.sender_name,
    subject_template: m.subject_template, reply_to_field: m.reply_to_field,
    allowed_origins: m.allowed_origins, honeypot_field: m.honeypot_field, turnstile_secret: m.turnstile_secret,
    filters: m.filters, rate_limit_max: String(m.rate_limit_max), rate_limit_window: String(m.rate_limit_window),
    daily_limit: String(m.daily_limit), retention_days: m.retention_days === null ? "" : String(m.retention_days),
  };
}

/** "" until a domain is chosen, so an inbox that never forwards has no sender at all. */
export const senderEmail = (d: Draft) => (d.sender_domain.trim() ? `${d.sender_local.trim().toLowerCase()}@${d.sender_domain.trim().toLowerCase()}` : "");

export function draftToBody(d: Draft) {
  return {
    name: d.name.trim(), description: d.description.trim(), mode: d.mode, kind: d.kind,
    forward_enabled: d.forward_enabled, forward_provider: d.forward_provider, forward_to: d.forward_to, forward_rules: d.forward_rules.filter((r) => r.field.trim()), forward_match: d.forward_match,
    sender_email: senderEmail(d), sender_name: d.sender_name.trim(),
    subject_template: d.subject_template, reply_to_field: d.reply_to_field.trim(),
    allowed_origins: d.mode === "browser" ? d.allowed_origins : [],
    honeypot_field: d.mode === "browser" ? d.honeypot_field.trim() : "",
    turnstile_secret: d.mode === "browser" ? d.turnstile_secret : "",
    filters: d.filters,
    rate_limit_max: Number(d.rate_limit_max), rate_limit_window: Number(d.rate_limit_window), daily_limit: Number(d.daily_limit),
    retention_days: d.retention_days.trim() === "" ? null : Number(d.retention_days),
  };
}


type SectionProps = { d: Draft; set: (patch: Partial<Draft>) => void };

// ---- sections -----------------------------------------------------------------------------

export function ModeField({ d, set }: SectionProps) {
  return (
      <Field>
        <FieldLabel>Where will messages come from?</FieldLabel>
        <RadioGroup value={d.mode} onValueChange={(v) => set({
          mode: v as InboxMode, rate_limit_max: v === "server" ? "60" : "5",
          // A form needs to be filled in properly; a webhook sends whatever shape it has.
          filters: { ...d.filters, requiredFields: v === "server" ? [] : ["email", "message"] },
        })} className="grid gap-3 sm:grid-cols-2">
          {([
            ["browser", Globe, "A form on my website", "Visitors fill it in on your site"],
            ["server", KeyRound, "A webhook or server", "Posts JSON with a secret key"],
          ] as const).map(([v, Icon, title, text]) => (
            <label key={v} htmlFor={`mode-${v}`} className={cn("flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors", d.mode === v ? "border-primary bg-primary/5" : "hover:bg-muted/50")}>
              <RadioGroupItem value={v} id={`mode-${v}`} className="mt-1" />
              <div className="space-y-1"><div className="flex items-center gap-1.5 text-sm font-medium"><Icon className="size-4" />{title}</div><p className="text-xs text-muted-foreground">{text}</p></div>
            </label>
          ))}
        </RadioGroup>
      </Field>
  );
}

export function BasicsSection({ d, set, formId }: SectionProps & { formId?: string }) {
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="name">Name</FieldLabel>
        <Input id="name" placeholder="Portfolio" value={d.name} onChange={(e) => set({ name: e.target.value })} />
      </Field>
      {formId && (
        <Field>
          <FieldLabel htmlFor="form-id">Inbox ID</FieldLabel>
          <InputGroup>
            <InputGroupInput id="form-id" readOnly value={formId} className="font-mono text-xs" />
            <InputGroupAddon align="inline-end"><CopyButton value={formId} label="Inbox ID" /></InputGroupAddon>
          </InputGroup>
          <FieldDescription>Identifies this inbox. It's part of the web address and can't be changed.</FieldDescription>
        </Field>
      )}
      <Field>
        <FieldLabel htmlFor="description">Description <span className="text-muted-foreground">(optional)</span></FieldLabel>
        <Input id="description" placeholder="Contact form on my portfolio" value={d.description} onChange={(e) => set({ description: e.target.value })} />
      </Field>
      <Field>
        <FieldLabel htmlFor="kind">What is it for?</FieldLabel>
        <Select value={d.kind} onValueChange={(v) => set({ kind: v as InboxKind })}>
          <SelectTrigger id="kind"><SelectValue /></SelectTrigger>
          <SelectContent>{KINDS.map((k) => <SelectItem key={k.value} value={k.value}>{k.title}</SelectItem>)}</SelectContent>
        </Select>
        <FieldDescription>Only changes how messages are shown here. Your filters and other settings stay as they are.</FieldDescription>
      </Field>
    </FieldGroup>
  );
}

const OTHER = "__other__";

/** The domains an inbox can send from, as the chosen provider sees them. */
function useSenderDomains(provider: ForwardProvider) {
  const cf = useDomains();
  const rs = useResendDomains();
  if (provider === "resend") {
    const verified = rs.data?.domains.filter((x) => x.verified).map((x) => x.name) ?? [];
    const others = rs.data?.domains.filter((x) => !x.verified).map((x) => x.name) ?? [];
    return { isLoading: rs.isLoading, ready: verified, others, readableList: !!rs.data?.configured && !!rs.data.domains_readable, readyLabel: "Verified in Resend", othersLabel: "Not verified yet" };
  }
  const ready = cf.data?.domains.filter((x) => x.enabled).map((x) => x.name) ?? [];
  const others = (cf.data?.zones ?? []).filter((z) => !ready.includes(z));
  return { isLoading: cf.isLoading, ready, others, readableList: !!cf.data?.configured, readyLabel: "Ready to send", othersLabel: "Your domains" };
}

/** Where copies come from. The same two fields for every provider; only the list of domains offered depends on who sends. */
export function SenderSection({ d, set }: SectionProps) {
  const { isLoading, ready, others, readableList, readyLabel, othersLabel } = useSenderDomains(d.forward_provider);
  const options = [...ready, ...others];
  const listed = readableList && options.length > 0;
  const known = options.includes(d.sender_domain);
  const [typing, setTyping] = useState(false);
  const showInput = !listed || typing || (!!d.sender_domain && !known);

  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="sender-domain">Send copies from</FieldLabel>
        {isLoading ? <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Loading your domains…</div> : (
          <>
            {listed && (
              <Select value={showInput ? OTHER : d.sender_domain} onValueChange={(v) => { if (v === OTHER) { setTyping(true); set({ sender_domain: "" }); } else { setTyping(false); set({ sender_domain: v }); } }}>
                <SelectTrigger id="sender-domain"><SelectValue placeholder="Choose a domain" /></SelectTrigger>
                <SelectContent>
                  {ready.length > 0 && <SelectGroup><SelectLabel>{readyLabel}</SelectLabel>{ready.map((x) => <SelectItem key={x} value={x}>{x}</SelectItem>)}</SelectGroup>}
                  {others.length > 0 && <SelectGroup><SelectLabel>{othersLabel}</SelectLabel>{others.map((z) => <SelectItem key={z} value={z}>{z}</SelectItem>)}</SelectGroup>}
                  <SelectItem value={OTHER}>Another domain…</SelectItem>
                </SelectContent>
              </Select>
            )}
            {showInput && <Input id={listed ? undefined : "sender-domain"} placeholder="example.com" value={d.sender_domain} onChange={(e) => set({ sender_domain: e.target.value.trim().toLowerCase().replace(/^@/, "") })} className={listed ? "mt-2" : undefined} />}
          </>
        )}
      </Field>
      <Field>
        <FieldLabel htmlFor="sender-local">Sender address</FieldLabel>
        <InputGroup>
          <InputGroupInput id="sender-local" value={d.sender_local} onChange={(e) => set({ sender_local: e.target.value.replace(/[^A-Za-z0-9._+-]/g, "") })} />
          <InputGroupAddon align="inline-end"><InputGroupText>@{d.sender_domain || "your-domain"}</InputGroupText></InputGroupAddon>
        </InputGroup>
        <FieldDescription>Copies come from <b>{senderEmail(d) || `${d.sender_local || "contact"}@your-domain`}</b>. Replying goes to the visitor.</FieldDescription>
      </Field>
    </FieldGroup>
  );
}

/** Website forms only: who may post, and how bots are caught. */
export function WebsiteSection({ d, set }: SectionProps) {
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="origins">Allowed websites</FieldLabel>
        <TagInput id="origins" value={d.allowed_origins} onChange={(v) => set({ allowed_origins: v })} placeholder="https://example.com — press Enter to add"
          validate={(v) => (/^https?:\/\/(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/.test(v) ? null : "Use scheme + host, e.g. https://example.com or https://*.example.com")} />
        <FieldDescription>Only these websites can send messages. <code>https://*.example.com</code> covers subdomains.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="honeypot">Spam trap field</FieldLabel>
        <Input id="honeypot" placeholder="website" value={d.honeypot_field} onChange={(e) => set({ honeypot_field: e.target.value.replace(/\s/g, "") })} />
        <FieldDescription>A hidden field only bots fill in. Those messages are dropped.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="turnstile">Cloudflare Turnstile key <span className="text-muted-foreground">(optional)</span></FieldLabel>
        <Input id="turnstile" type="password" autoComplete="off" placeholder="0x4AAAAAAA…" value={d.turnstile_secret} onChange={(e) => set({ turnstile_secret: e.target.value })} />
        <FieldDescription>Adds a "are you human" check to every message.</FieldDescription>
      </Field>
    </FieldGroup>
  );
}

/** How often, and how big. */
export function LimitsSection({ d, set }: SectionProps) {
  const largest = useInstance().data?.instance.storage.max_message_bytes ?? 0;
  const maxLength = largest > 64 * 1024 ? largest : 20000;
  const f = d.filters;
  const patch = (p: Partial<Filters>) => set({ filters: { ...f, ...p } });
  return (
    <FieldGroup>
      <div className="grid items-end gap-4 sm:grid-cols-3">
        <Field>
          <FieldLabel htmlFor="rl-max">{d.mode === "browser" ? "Messages per visitor" : "Messages per key"}</FieldLabel>
          <Input id="rl-max" type="number" min={1} value={d.rate_limit_max} onChange={(e) => set({ rate_limit_max: e.target.value })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="rl-window">Within (seconds)</FieldLabel>
          <Input id="rl-window" type="number" min={10} value={d.rate_limit_window} onChange={(e) => set({ rate_limit_window: e.target.value })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="daily">Daily cap (0 = none)</FieldLabel>
          <Input id="daily" type="number" min={0} value={d.daily_limit} onChange={(e) => set({ daily_limit: e.target.value })} />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="maxlen">Max length per field</FieldLabel>
          <Input id="maxlen" type="number" min={1} max={maxLength} value={f.maxFieldLength} onChange={(e) => patch({ maxFieldLength: Number(e.target.value) || 5000 })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="maxlinks">Max links in a message</FieldLabel>
          <Input id="maxlinks" type="number" min={0} placeholder="unlimited" value={f.maxLinks ?? ""} onChange={(e) => patch({ maxLinks: e.target.value === "" ? null : Number(e.target.value) })} />
        </Field>
      </div>
      {d.mode === "server" && <FieldDescription>Signed webhooks (GitHub and similar) skip the length and link limits.</FieldDescription>}
    </FieldGroup>
  );
}

export function ContentSection({ d, set }: SectionProps) {
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="subject">Subject</FieldLabel>
        <Input id="subject" value={d.subject_template} onChange={(e) => set({ subject_template: e.target.value })} />
        <FieldDescription>Shown in the message list, and used for the email if you forward. <code>{"{{name}}"}</code> inserts that field from the message, and <code>{"{{inbox}}"}</code> this inbox's name.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="replyto">Sender's email field</FieldLabel>
        <Input id="replyto" value={d.reply_to_field} onChange={(e) => set({ reply_to_field: e.target.value.replace(/\s/g, "") })} placeholder="email" />
        <FieldDescription>The field that holds the sender's email, so “Reply” reaches them.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="ret">Keep messages for (days)</FieldLabel>
        <Input id="ret" type="number" min={0} placeholder="instance default" value={d.retention_days} onChange={(e) => set({ retention_days: e.target.value })} />
        <FieldDescription>0 keeps them forever. Empty uses the default.</FieldDescription>
      </Field>
    </FieldGroup>
  );
}

const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

export function FiltersSection({ d, set }: SectionProps) {
  const f = d.filters;
  const patch = (p: Partial<Filters>) => set({ filters: { ...f, ...p } });
  // Folded away until needed, but never while one of them is doing something.
  const [more, setMore] = useState(() => !!(f.allowedFields.length || f.blockedEmailDomains.length || f.allowedEmailDomains.length || f.blockedIps.length || f.requireValidReplyTo || !f.stripHtml));
  return (
    <FieldGroup>
      <Field>
        <FieldLabel>Required fields</FieldLabel>
        <TagInput value={f.requiredFields} onChange={(v) => patch({ requiredFields: v })} placeholder="e.g. email, message" />
        <FieldDescription>Messages without these are rejected.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="kw">Blocked words</FieldLabel>
        <Textarea id="kw" rows={3} placeholder={"one per line, capitals don't matter\nviagra\ncrypto giveaway"} value={f.blockedKeywords.join("\n")} onChange={(e) => patch({ blockedKeywords: lines(e.target.value) })} />
      </Field>
      <Collapsible open={more} onOpenChange={setMore}>
        <CollapsibleTrigger className="group flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground">
          <ChevronDown className="size-4 transition-transform group-data-[state=closed]:-rotate-90" /> More filters
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-4">
          <FieldGroup>
            <Field>
              <FieldLabel>Only keep these fields</FieldLabel>
              <TagInput value={f.allowedFields} onChange={(v) => patch({ allowedFields: v })} placeholder="empty = keep all" />
              <FieldDescription>Everything else is dropped.</FieldDescription>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="bed">Blocked email domains</FieldLabel>
                <Textarea id="bed" rows={3} placeholder={"mailinator.com\nexample.org"} value={f.blockedEmailDomains.join("\n")} onChange={(e) => patch({ blockedEmailDomains: lines(e.target.value) })} />
              </Field>
              <Field>
                <FieldLabel htmlFor="aed">Only allow email domains</FieldLabel>
                <Textarea id="aed" rows={3} placeholder="empty = any domain" value={f.allowedEmailDomains.join("\n")} onChange={(e) => patch({ allowedEmailDomains: lines(e.target.value) })} />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="bip">Blocked IP addresses</FieldLabel>
              <Textarea id="bip" rows={2} placeholder="one per line" value={f.blockedIps.join("\n")} onChange={(e) => patch({ blockedIps: lines(e.target.value) })} />
            </Field>
            <div className="space-y-3 rounded-lg border p-3">
              <label className="flex items-center justify-between gap-4 text-sm"><span><b>Remove formatting</b><span className="block text-xs text-muted-foreground">Strip HTML tags from messages.</span></span><Switch checked={f.stripHtml} onCheckedChange={(v) => patch({ stripHtml: v })} /></label>
              <label className="flex items-center justify-between gap-4 text-sm"><span><b>Require a real sender email</b><span className="block text-xs text-muted-foreground">Reject messages without one.</span></span><Switch checked={f.requireValidReplyTo} onCheckedChange={(v) => patch({ requireValidReplyTo: v })} /></label>
            </div>
          </FieldGroup>
        </CollapsibleContent>
      </Collapsible>
    </FieldGroup>
  );
}
