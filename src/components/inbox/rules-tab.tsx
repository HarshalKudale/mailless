import { Fragment, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Segmented } from "@/components/segmented";
import { About, choiceTile, Panel, Row, settingsButton } from "@/components/settings-panel";
import { AccessRule } from "@/components/inbox/access-rule";
import { blankRule, draftOf, RuleDrawer, type RuleDraft } from "@/components/inbox/rule-drawer";
import type { Target } from "@/components/inbox/targets";
import { api, useApiMutation } from "@/lib/api";
import { cn } from "@/lib/utils";
import { OP_LABELS, valued, type Condition, type Rule, type RuleStage } from "@shared/rules";
import type { Inbox } from "@shared/types";

const STAGES: { value: RuleStage; name: string; fact: string; title: string; help: string }[] = [
  { value: "drop", name: "Drop", fact: "Not saved, not counted", title: "Drop before saving", help: "Checked top to bottom. The first match discards the message." },
  { value: "categorize", name: "Spam & archive", fact: "Saved, not relayed", title: "Spam and archive", help: "Checked top to bottom. The first match decides." },
  { value: "relay", name: "Relay", fact: "Saved, then sent on", title: "Relay routing", help: "Every matching rule applies. “Don’t send” wins over “Send to”." },
];

const c = (field: string, op: Condition["op"], value = ""): Condition => ({ field, op, value });

/** Starting points for the rules people most often drop messages with. */
const presets = (inbox: Inbox): [string, Condition[]][] => [
  inbox.mode === "browser"
    ? ["Spam trap", [c(`body.${inbox.honeypot_field || "website"}`, "exists"), c(`body.${inbox.honeypot_field || "website"}`, "not_equals")]]
    : ["Missing header", [c("header.x-webhook-token", "not_exists")]],
  ["A country", [c("meta.country", "equals")]],
  ["A bot’s user agent", [c("header.user-agent", "contains")]],
];

function actionOf(rule: Rule, targets: Target[]): { text: string; bad: boolean } {
  const a = rule.action;
  if (a.type === "drop") return { text: "Drop", bad: true };
  if (a.type === "spam") return { text: "Spam", bad: true };
  if (a.type === "archive") return { text: "Archive", bad: false };
  if (a.type === "suppress" && a.all) return { text: "Send nowhere", bad: false };
  const names = targets.filter((t) => a.target_ids.includes(t.id)).map((t) => t.name).join(", ");
  if (!names) return { text: "No relay chosen", bad: false };
  return { text: a.type === "suppress" ? `Not to ${names}` : `Send to ${names}`, bad: false };
}

const Mono = ({ children }: { children: React.ReactNode }) => <span className="rounded-md bg-muted px-1.5 font-mono text-[12.5px] break-all">{children}</span>;

export function RulesTab({ inbox, rules, targets, onRelays }: { inbox: Inbox; rules: Rule[]; targets: Target[]; onRelays: () => void }) {
  const form = inbox.mode === "browser";
  // A website form opens on Drop, where who can post is.
  const [stage, setStage] = useState<RuleStage>(form ? "drop" : "categorize");
  const [draft, setDraft] = useState<RuleDraft | null>(null);
  const info = STAGES.find((s) => s.value === stage)!;
  const mine = rules.filter((r) => r.stage === stage);
  const usual = targets.filter((t) => t.enabled && t.mode === "all").map((t) => t.name).join(", ");

  const keys = [["rules", inbox.id], ["inbox", inbox.id]];
  const patch = useApiMutation((v: { id: string; body: unknown }) => api(`/inboxes/${inbox.id}/rules/${encodeURIComponent(v.id)}`, { method: "PATCH", body: v.body }), keys);
  const order = useApiMutation((ids: string[]) => api(`/inboxes/${inbox.id}/rules/order`, { method: "PUT", body: { stage, ids } }), keys);
  const settings = useApiMutation((body: unknown) => api(`/inboxes/${inbox.id}`, { method: "PATCH", body }), [["inbox", inbox.id]]);
  const run = (fn: Promise<unknown>) => fn.catch((e: Error) => toast.error(e.message));

  const move = (at: number, by: number) => {
    const ids = mine.map((r) => r.id);
    [ids[at], ids[at + by]] = [ids[at + by], ids[at]];
    void run(order.mutateAsync(ids));
  };

  return (
    <>
      <div className="grid gap-2.5 sm:grid-cols-3" role="tablist" aria-label="Rule stages, in the order they run">
        {STAGES.map((s, i) => (
          <button key={s.value} type="button" role="tab" aria-selected={stage === s.value} onClick={() => setStage(s.value)} className={cn(choiceTile(stage === s.value), "flex items-start gap-3 px-4 py-3.5")}>
            <span className={cn("grid size-[26px] shrink-0 place-items-center rounded-full text-[13px] font-semibold", stage === s.value ? "bg-primary text-primary-foreground" : "bg-muted")}>{i + 1}</span>
            <span className="min-w-0"><span className="block font-semibold">{s.name}</span><span className="block text-[13px] text-muted-foreground">{s.fact}</span></span>
          </button>
        ))}
      </div>

      <Panel key={stage}>
        <Row>
          <About heading title={info.title} className="flex-[1_1_20rem]">{info.help}</About>
          <Button className={settingsButton} onClick={() => setDraft(blankRule(stage))}>Add rule</Button>
        </Row>
        {stage === "drop" && (
          <Row className="gap-y-1 bg-destructive/6 py-3">
            <span className="font-medium text-destructive">Dropped messages are never saved and cannot be recovered.</span>
            <span className="text-[13px] text-muted-foreground">{inbox.dropped_count.toLocaleString()} dropped so far</span>
          </Row>
        )}
        {stage === "drop" && form && <AccessRule inbox={inbox} Mono={Mono} />}
        {mine.length === 0 && !(stage === "drop" && form) && <Row className="text-muted-foreground">No rules in this stage.</Row>}
        {mine.map((r, i) => {
          const action = actionOf(r, targets);
          return (
            <div key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3.5 pr-4 pl-3">
              <div className="flex min-w-0 flex-[1_1_20rem] items-center gap-3">
                {stage === "relay" ? <span className="w-2" /> : (
                  <div className="flex shrink-0 flex-col">
                    <Button variant="ghost" size="icon-xs" aria-label={`Move ${r.name} up`} disabled={i === 0 || order.isPending} onClick={() => move(i, -1)}><ChevronUp /></Button>
                    <Button variant="ghost" size="icon-xs" aria-label={`Move ${r.name} down`} disabled={i === mine.length - 1 || order.isPending} onClick={() => move(i, 1)}><ChevronDown /></Button>
                  </div>
                )}
                <div className={cn("min-w-0 flex-1", !r.enabled && "opacity-50")}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold break-words">{r.name}</span>
                    <span className={cn("rounded-full border px-2.5 py-0.5 text-xs font-medium", action.bad && "text-destructive")}>{action.text}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground">
                    {r.conditions.map((x, j) => (
                      <Fragment key={j}>
                        <span>{j === 0 ? "When" : r.match_type === "any" ? "or" : "and"}</span>
                        <Mono>{x.field}</Mono>
                        <span>{OP_LABELS[x.op]}</span>
                        {valued(x.op) && <Mono>{x.value === "" ? '""' : x.value}</Mono>}
                      </Fragment>
                    ))}
                  </div>
                </div>
              </div>
              <div className="ml-auto flex items-center gap-4">
                <span className="text-[13px] text-muted-foreground tabular-nums">{r.hit_count.toLocaleString()} matched</span>
                <Switch checked={r.enabled} onCheckedChange={(enabled) => void run(patch.mutateAsync({ id: r.id, body: { enabled } }))} aria-label={`${r.name} on or off`} />
                <Button variant="outline" className={settingsButton} onClick={() => setDraft(draftOf(r))}>Edit</Button>
              </div>
            </div>
          );
        })}
        {stage === "drop" && (
          <Row>
            <About title="What a dropped sender sees" className="flex-[1_1_16rem]">200 keeps bots from learning they were caught.</About>
            <Segmented label="Response to dropped messages" value={inbox.drop_response} onChange={(drop_response) => void run(settings.mutateAsync({ drop_response }))} options={[["accept", "200 OK, silently"], ["forbid", "403 Forbidden"]]} />
          </Row>
        )}
        {stage === "relay" && (
          <Row className="rounded-b-2xl bg-muted/50">
            <div className="min-w-0 flex-[1_1_18rem]"><span className="text-muted-foreground">With no matching rule, a message goes to </span><span className="font-semibold break-words">{usual || "no relay"}</span></div>
            <Button variant="ghost" className={settingsButton} onClick={onRelays}>Change in Relays</Button>
          </Row>
        )}
      </Panel>

      {stage === "drop" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Start from</span>
          {presets(inbox).map(([name, conditions]) => <Button key={name} variant="outline" className={settingsButton} onClick={() => setDraft(blankRule("drop", { name, conditions }))}>{name}</Button>)}
        </div>
      )}

      {draft && <RuleDrawer inboxId={inbox.id} initial={draft} targets={targets} onClose={() => setDraft(null)} />}
    </>
  );
}
