import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CopyButton } from "@/components/copy-button";
import { ExportRow } from "@/components/export-card";
import { FiltersSection, type Draft } from "@/components/inbox-form";
import { About, Panel, Row, settingsButton, settingsField } from "@/components/settings-panel";
import { useInstance } from "@/lib/api";
import { KINDS } from "@/lib/kinds";
import { cn } from "@/lib/utils";
import type { Filters, Inbox, InboxKind } from "@shared/types";

function Labelled({ label, help, children }: { label: string; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5 font-medium">{label}
      {children}
      {help && <span className="text-[13px] font-normal text-muted-foreground">{help}</span>}
    </label>
  );
}

const columns = "grid items-start gap-4 sm:grid-cols-3";

/** The checks in force, in a few words. */
function checks(f: Filters): string {
  const on = [
    f.requiredFields.length && `requires ${f.requiredFields.join(", ")}`,
    f.maxLinks !== null && `at most ${f.maxLinks} links`,
    f.blockedKeywords.length && `${f.blockedKeywords.length} blocked ${f.blockedKeywords.length === 1 ? "word" : "words"}`,
    (f.blockedEmailDomains.length || f.allowedEmailDomains.length) && "email domain limits",
    f.blockedIps.length && "blocked IP addresses",
    f.allowedFields.length && "keeps only some fields",
    f.requireValidReplyTo && "needs a real sender email",
  ].filter(Boolean).join(", ");
  return on ? `${on[0].toUpperCase()}${on.slice(1)}.` : "Only the length of each field is limited.";
}

export function SettingsTab({ inbox, d, set, onDelete }: { inbox: Inbox; d: Draft; set: (patch: Partial<Draft>) => void; onDelete: () => void }) {
  const instance = useInstance().data?.instance;
  const limit = instance?.usage?.retention_limit_days;
  const [open, setOpen] = useState(false);
  return (
    <>
      <Panel>
        <Row><About heading title="General" /></Row>
        <Row className={columns}>
          <Labelled label="Name"><Input className={settingsField} value={d.name} onChange={(e) => set({ name: e.target.value })} /></Labelled>
          <Labelled label="What is it for?">
            <Select value={d.kind} onValueChange={(v) => set({ kind: v as InboxKind })}>
              <SelectTrigger className={cn(settingsField, "h-11! w-full")}><SelectValue /></SelectTrigger>
              <SelectContent>{KINDS.map((k) => <SelectItem key={k.value} value={k.value}>{k.title}</SelectItem>)}</SelectContent>
            </Select>
          </Labelled>
          <Labelled label="Description"><Input className={settingsField} placeholder="Optional" value={d.description} onChange={(e) => set({ description: e.target.value })} /></Labelled>
        </Row>
        <Row>
          <div className="min-w-0"><span className="font-semibold">Inbox ID</span> <code className="text-[13px] break-all text-muted-foreground">{inbox.slug}</code></div>
          <CopyButton value={inbox.slug} label="Inbox ID" size="sm" />
        </Row>
      </Panel>

      <Panel>
        <Row><About heading title="Messages" /></Row>
        <Row className={columns}>
          <Labelled label="Subject" help={<>Used in the list and in email. <code>{"{{name}}"}</code> inserts that field.</>}><Input className={settingsField} value={d.subject_template} onChange={(e) => set({ subject_template: e.target.value })} /></Labelled>
          <Labelled label="Sender’s email field" help="So Reply reaches them."><Input className={settingsField} placeholder="email" value={d.reply_to_field} onChange={(e) => set({ reply_to_field: e.target.value.replace(/\s/g, "") })} /></Labelled>
          <Labelled label="Keep for (days)" help={limit ? `Your plan keeps up to ${limit}.` : "0 keeps them forever."}><Input className={settingsField} type="number" min={0} placeholder="Account default" value={d.retention_days} onChange={(e) => set({ retention_days: e.target.value })} /></Labelled>
        </Row>
      </Panel>

      <Panel>
        <Row><About heading title="Flood limit">Turns away anyone sending too much, too fast. Not part of rules.</About></Row>
        <Row className={cn(columns, "items-end")}>
          <Labelled label={d.mode === "browser" ? "Messages per visitor" : "Messages per key"}><Input className={settingsField} type="number" min={1} value={d.rate_limit_max} onChange={(e) => set({ rate_limit_max: e.target.value })} /></Labelled>
          <Labelled label="Within (seconds)"><Input className={settingsField} type="number" min={10} value={d.rate_limit_window} onChange={(e) => set({ rate_limit_window: e.target.value })} /></Labelled>
          <Labelled label="Daily cap (0 = none)"><Input className={settingsField} type="number" min={0} value={d.daily_limit} onChange={(e) => set({ daily_limit: e.target.value })} /></Labelled>
        </Row>
      </Panel>

      <Panel>
        <Row>
          <About heading title="Checks" className="flex-[1_1_20rem]">{checks(d.filters)} A message that fails one is turned away and kept in Spam.</About>
          <Button variant="outline" className={settingsButton} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Done" : "Change"}</Button>
        </Row>
        {open && <Row className="block"><FiltersSection d={d} set={set} /></Row>}
      </Panel>

      <Panel>
        <ExportRow inboxId={inbox.id} inboxName={inbox.name} refused={instance?.export_refused} />
        <Row>
          <About heading title={<span className="text-destructive">Delete inbox</span>} className="flex-[1_1_18rem]">Removes the inbox, its keys, its rules and every message.</About>
          <Button variant="outline" className={cn(settingsButton, "text-destructive hover:text-destructive")} onClick={onDelete}>Delete inbox</Button>
        </Row>
      </Panel>
    </>
  );
}
