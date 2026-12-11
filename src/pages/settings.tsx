import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useTheme } from "next-themes";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { About, Panel, PanelTable, Row, settingsButton, settingsField, Title } from "@/components/settings-panel";
import { CloudflareConnect } from "@/components/cloudflare-connect";
import { PlanCard, VerifiedAddresses } from "@/components/cloudflare-account";
import { ResendConnect } from "@/components/resend-connect";
import { StorageCard } from "@/components/storage-card";
import { ExportPanel } from "@/components/export-card";
import { Identicon } from "@/components/identicon";
import { useTween } from "@/hooks/use-tween";
import { api, useApiMutation, useInboxes, useInstanceSoon, useSession } from "@/lib/api";
import { useUiExtension } from "@/lib/extension";
import { keptText, sizeText } from "@/lib/limits";
import { safeReturn } from "@/lib/nav";
import { useSignOut } from "@/lib/session";
import { cn } from "@/lib/utils";
import type { InstanceInfo, PlanUsage } from "@shared/types";

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const daysText = (n: number) => (n === 0 ? "Forever" : `${n} ${n === 1 ? "day" : "days"}`);

// ---- profile and sign-in ---------------------------------------------------------------------

function Profile({ plan }: { plan?: string }) {
  const { data: session } = useSession();
  const signOut = useSignOut();
  const Methods = useUiExtension()?.SignInMethods;
  return (
    <>
      <Panel>
        <Row className="justify-start">
          <Identicon seed={session?.email ?? window.location.host} className="size-16" />
          <div className="min-w-48 flex-1">
            <div className="text-lg font-semibold break-all">{session?.email}</div>
            {plan && <div className="text-muted-foreground">{capital(plan)} plan</div>}
          </div>
          <Button variant="outline" className={settingsButton} onClick={signOut}>Sign out</Button>
        </Row>
      </Panel>
      {Methods && <Methods />}
    </>
  );
}

/** One owner: how they get into this instance. */
function Access({ instance }: { instance: InstanceInfo }) {
  const state = "font-semibold";
  if (instance.auth_mode === "access") {
    return (
      <Panel>
        <Row>
          <About heading title="Cloudflare Access" className="flex-[1_1_18rem]">This dashboard is protected by Cloudflare Access, so password sign-in is turned off.</About>
          <span className={cn(state, "text-ok")}>In use</span>
        </Row>
      </Panel>
    );
  }
  const secret = {
    set: ["Set on your Worker. It also signs you in, so you can't be locked out.", "Set", "text-ok"],
    ignored: ["It is shorter than 12 characters or looks like a placeholder, so it isn't used.", "Not used", "text-destructive"],
    none: ["Add it on your Worker and it signs you in too, so you can't be locked out.", "Not set", "text-muted-foreground"],
  }[instance.admin_password ?? "none"];
  return (
    <Panel>
      <Row>
        <About heading title="Password" className="flex-[1_1_18rem]">To change it, sign out and choose “Forgot password?” on the sign-in page.</About>
        <span className={cn(state, "text-ok")}>In use</span>
      </Row>
      <Row>
        <About title={<><code className="font-mono text-[13px]">ADMIN_PASSWORD</code> secret</>} className="flex-[1_1_18rem]">{secret[0]}</About>
        <span className={cn(state, secret[2])}>{secret[1]}</span>
      </Row>
      <Row>
        <About title="Single sign-on" className="flex-[1_1_18rem]">Put the dashboard behind Cloudflare Access and password sign-in turns off.</About>
        <Button asChild variant="outline" className={settingsButton}><a href="https://github.com/HarshalKudale/mailless#gate-the-dashboard-with-zero-trust" target="_blank" rel="noreferrer">Read how</a></Button>
      </Row>
    </Panel>
  );
}

const THEMES = [["light", "Light", "#fbfaf8", "#fbfaf8"], ["dark", "Dark", "#1c1b1a", "#1c1b1a"], ["system", "System", "#fbfaf8", "#1c1b1a"]] as const;

function Appearance() {
  const { theme, setTheme } = useTheme();
  return (
    <Panel>
      <Row>
        <About heading title="Appearance">Only on this device.</About>
        <div role="group" aria-label="Theme" className="flex gap-2.5">
          {THEMES.map(([id, label, left, right]) => (
            <button key={id} type="button" aria-pressed={theme === id} onClick={() => setTheme(id)} className={cn("flex cursor-pointer flex-col items-center gap-1.5 rounded-xl border-2 p-1.5 text-[13px] font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50", theme === id ? "border-primary" : "border-transparent")}>
              <span aria-hidden className="flex h-12 w-[68px] overflow-hidden rounded-[7px] border @[720px]:w-[76px]">
                <span className="flex-1" style={{ background: left }} /><span className="flex-1" style={{ background: right }} />
              </span>
              {label}
            </button>
          ))}
        </div>
      </Row>
    </Panel>
  );
}

// ---- usage -----------------------------------------------------------------------------------

/** When something last arrived: the time today, otherwise the day. */
function when(ms: number | null): string {
  if (!ms) return "Never";
  const day = (d: Date) => d.toDateString();
  const at = new Date(ms);
  if (day(at) === day(new Date())) return at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (day(at) === day(new Date(Date.now() - 86_400_000))) return "Yesterday";
  return at.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function Usage({ usage, inboxes: count, maxBytes }: { usage: PlanUsage; inboxes: number; maxBytes: number }) {
  const { data } = useInboxes();
  const used = useTween(usage.messages_used);
  const limit = usage.messages_limit;
  const share = limit ? Math.min(1, usage.messages_used / limit) : 0;
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
  const full = usage.inboxes_limit !== null && count >= usage.inboxes_limit;
  const figures: [string, string, string?][] = [
    ["Inboxes", usage.inboxes_limit === null ? `${count}, no limit` : `${count} of ${usage.inboxes_limit}`, full ? "All in use" : undefined],
    ["Messages kept for", keptText(usage.retention_limit_days)],
    ["Largest message", sizeText(maxBytes)],
  ];
  return (
    <>
      <Panel>
        <div className="px-6 py-[22px]">
          <div className="flex flex-wrap justify-between gap-2"><Title>Messages this month</Title><span className="text-muted-foreground">Starts again {next} (UTC)</span></div>
          <p className="mt-2.5 mb-3"><span className="text-[42px] font-extrabold tracking-[-0.04em] tabular-nums">{used.toLocaleString("en-US")}</span> <span className="text-base text-muted-foreground">{limit === null ? "messages, no limit" : `of ${limit.toLocaleString("en-US")}`}</span></p>
          {limit !== null && (
            <>
              <div role="img" aria-label={`${Math.round(share * 100)} percent used`} className="h-3.5 overflow-hidden rounded-full bg-muted">
                <div className={cn("h-full rounded-full transition-[width] duration-800 ease-fluid starting:w-0!", share >= 1 ? "bg-destructive" : "bg-primary")} style={{ width: `${usage.messages_used ? Math.max(1.5, share * 100) : 0}%` }} />
              </div>
              <p className="mt-2.5 text-[13px] text-muted-foreground">Spam is counted apart, up to the same number.</p>
            </>
          )}
        </div>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))]">
          {figures.map(([name, value, note]) => (
            <div key={name} className="px-6 py-[18px]">
              <dt className="text-muted-foreground">{name}</dt>
              <dd className="text-[22px] font-bold">{value}</dd>
              {note && <dd className="text-[13px] text-destructive">{note}</dd>}
            </div>
          ))}
        </dl>
      </Panel>
      <Panel>
        <Row><Title>What's in each inbox now</Title></Row>
        <PanelTable head={[["Inbox", "34%"], ["Messages", "18%"], ["Spam", "14%"], ["Relay failed", "16%"], ["Last message", "18%"]]}>
          {data?.inboxes.map((i) => (
            <tr key={i.id}>
              <th scope="row">{i.name}</th>
              <td>{i.stats.total.toLocaleString("en-US")}</td>
              <td>{i.stats.spam.toLocaleString("en-US")}</td>
              <td className={cn(i.stats.relay_failed > 0 && "text-destructive")}>{i.stats.relay_failed}</td>
              <td>{when(i.stats.last_at)}</td>
            </tr>
          ))}
          {data?.inboxes.length === 0 && <tr><td colSpan={5} className="text-muted-foreground">No inboxes yet.</td></tr>}
        </PanelTable>
      </Panel>
    </>
  );
}

// ---- inbox defaults --------------------------------------------------------------------------

/** How long messages are kept: a slider up to what a plan allows, otherwise any number of days. */
function Retention({ days, max }: { days: number; max: number | null }) {
  const [value, setValue] = useState(String(days));
  const [saved, setSaved] = useState(false);
  useEffect(() => setValue(String(days)), [days]);
  useEffect(() => { if (!saved) return; const t = setTimeout(() => setSaved(false), 1800); return () => clearTimeout(t); }, [saved]);
  const save = useApiMutation((d: number) => api("/settings", { method: "PUT", body: { default_retention_days: d } }), [["instance"]]);
  const n = Number(value);
  const valid = value.trim() !== "" && Number.isInteger(n) && n >= (max ? 1 : 0) && n <= (max ?? 3650);
  const change = (v: string) => { setValue(v); setSaved(false); };
  const lit = saved || n !== days;
  return (
    <Panel>
      <Row>
        <About heading title="Keep messages for" className="flex-[1_1_18rem]">Older messages are deleted. {max ? `Your plan allows up to ${max} days.` : "Use 0 to keep them forever."}</About>
        <output className="text-[30px] font-extrabold tracking-[-0.03em] tabular-nums">{valid ? daysText(n) : "–"}</output>
      </Row>
      <form onSubmit={async (e) => {
        e.preventDefault();
        if (!valid || n === days) return;
        try { await save.mutateAsync(n); setSaved(true); } catch (err) { toast.error((err as Error).message); }
      }}>
        <Row>
          {max ? (
            <input type="range" min={1} max={max} value={n} onChange={(e) => change(e.target.value)} aria-label="Keep messages for, in days" className="h-11 flex-[1_1_17rem] accent-primary" />
          ) : (
            <label className="flex items-center gap-2.5">
              <Input type="number" min={0} max={3650} value={value} onChange={(e) => change(e.target.value)} aria-label="Keep messages for, in days" className={cn(settingsField, "w-28")} />
              days
            </label>
          )}
          <Button type="submit" variant={lit ? "default" : "secondary"} className={cn(settingsButton, "min-w-30")} disabled={!saved && (!valid || save.isPending || n === days)}>
            {save.isPending && <Loader2 className="animate-spin" />}<span key={String(saved)} className="rise">{saved ? "Saved" : "Save"}</span>
          </Button>
        </Row>
      </form>
    </Panel>
  );
}

function Defaults({ instance }: { instance: InstanceInfo }) {
  const { data } = useInboxes();
  const max = instance.usage?.retention_limit_days ?? null;
  const fallback = instance.default_retention_days;
  return (
    <>
      <Retention days={fallback} max={max} />
      <Panel>
        <Row><About heading title="What each inbox does">An inbox can override the default in its own settings.</About></Row>
        <PanelTable head={[["Inbox", "40%"], ["Keeps messages", "30%"], ["Set by", "30%"]]}>
          {data?.inboxes.map((i) => (
            <tr key={i.id}>
              <th scope="row"><Link to={`/inboxes/${i.id}`} className="rounded-sm hover:text-primary">{i.name}</Link></th>
              {/* A plan's limit applies over whatever an inbox says. */}
              <td>{daysText(i.retention_days === null ? fallback : max ? Math.min(i.retention_days || max, max) : i.retention_days)}</td>
              <td>{i.retention_days === null ? "Default" : "Its own setting"}</td>
            </tr>
          ))}
          {data?.inboxes.length === 0 && <tr><td colSpan={3} className="text-muted-foreground">No inboxes yet.</td></tr>}
        </PanelTable>
      </Panel>
      {instance.auth_mode !== "accounts" && <StorageCard storage={instance.storage} />}
      <p className="text-muted-foreground">Spam filters, keys and relays to Discord, Slack, Telegram or your own server are set on each inbox.</p>
    </>
  );
}

// ---- the page --------------------------------------------------------------------------------

type Section = "account" | "plan" | "usage" | "defaults" | "export" | "cloudflare" | "resend";

interface Item { id: Section; label: string; note?: string; connected?: boolean }

/** The sections, grouped. A column beside the page where there is room, otherwise one row that scrolls sideways. */
function SectionNav({ groups, current }: { groups: [string, Item[]][]; current: Section }) {
  const here = useRef<HTMLAnchorElement>(null);
  // Braces matter: newer browsers return a promise from scrollIntoView, which React would call as the cleanup.
  useEffect(() => { here.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [current]);
  return (
    <nav aria-label="Settings" className="relative flex shrink-0 gap-0.5 overflow-x-auto border-b px-3 py-2 @[720px]:w-60 @[720px]:flex-col @[720px]:gap-[22px] @[720px]:border-r @[720px]:border-b-0 @[720px]:px-3.5 @[720px]:py-[22px]">
      <h2 className="hidden px-2.5 text-xl font-bold tracking-[-0.02em] @[720px]:block">Settings</h2>
      {groups.map(([name, items]) => (
        <div key={name} role="group" aria-label={name} className="flex shrink-0 gap-0.5 @[720px]:flex-col">
          <div aria-hidden className="hidden px-2.5 pb-1.5 text-xs font-semibold text-muted-foreground @[720px]:block">{name}</div>
          {items.map((item) => (
            <Link key={item.id} ref={item.id === current ? here : undefined} to={item.id === "account" ? "/settings" : `/settings?tab=${item.id}`} replace aria-current={item.id === current ? "page" : undefined}
              className={cn("flex min-h-11 items-center justify-between gap-2 rounded-[10px] px-2.5 whitespace-nowrap outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50", item.id === current && "bg-muted font-semibold")}>
              <span>{item.label}</span>
              {(item.note || item.connected !== undefined) && (
                <span className="flex items-center gap-[5px] text-[11.5px] font-medium text-muted-foreground">
                  {item.connected !== undefined && <span className={cn("size-[7px] rounded-full", item.connected ? "bg-ok" : "bg-border")} />}
                  {item.connected !== undefined ? <span className="sr-only @[720px]:not-sr-only">{item.connected ? "Connected" : "Off"}</span> : item.note}
                </span>
              )}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}

export default function SettingsPage() {
  const { data } = useInstanceSoon();
  const [params] = useSearchParams();
  const extension = useUiExtension();
  const returnTo = safeReturn(params.get("return"));
  const i = data?.instance;
  if (!i) return <div className="p-7"><Skeleton className="h-96" /></div>;

  const accounts = i.auth_mode === "accounts";
  const usage = i.usage;
  const Plan = usage ? extension?.Plan : undefined;
  const LinkCloudflare = extension?.CloudflareConnect;

  const groups: [string, Item[]][] = [
    ["Your account", [
      { id: "account", label: accounts ? "Profile and sign-in" : "Dashboard access" },
      ...(Plan ? [{ id: "plan", label: "Plan and billing", note: capital(usage!.name) } as Item] : []),
      ...(usage ? [{ id: "usage", label: "Usage" } as Item] : []),
    ]],
    ["All inboxes", [
      { id: "defaults", label: "Inbox defaults" },
      { id: "export", label: "Data export", note: i.export_refused ? extension?.paidNote : undefined },
    ]],
    ["Relay connectors", [
      { id: "cloudflare", label: "Cloudflare", connected: i.cloudflare.token_configured },
      { id: "resend", label: "Resend", connected: i.resend.configured },
    ]],
  ];
  // Coming back from paying lands on the plan. A section that doesn't exist here (or an old link) shows the first one.
  const asked = params.get("tab") ?? (params.has("billing") ? "plan" : "account");
  const section = groups.flatMap(([, items]) => items).find((item) => item.id === asked)?.id ?? "account";

  const heads: Record<Section, [string, string, string]> = {
    account: accounts ? ["Just you", "Profile and sign-in", "Who you are here and how you get in."] : ["This instance", "Dashboard access", "How you get into this MailLess."],
    plan: ["Your account", "Plan and billing", "What you pay for, and where your receipts are."],
    usage: ["Your account", "Usage", `What you have used of your ${capital(usage?.name ?? "")} plan.`],
    defaults: ["Every inbox", "Inbox defaults", "Applies to all inboxes unless one says otherwise."],
    export: ["Every inbox", "Data export", "Download your messages to keep, or to open in a spreadsheet."],
    cloudflare: ["Shared by all inboxes", "Cloudflare", "Connect once here. Only needed for email copies; inboxes work without it."],
    resend: ["Shared by all inboxes", "Resend", "Another way to send email copies. Connect once here, optional."],
  };
  const [scope, title, lead] = heads[section];

  const body: Record<Section, () => ReactNode> = {
    account: () => <>{accounts ? <Profile plan={usage?.name} /> : <Access instance={i} />}<Appearance /></>,
    plan: () => Plan && <Plan usage={usage!} inboxes={i.inboxes} maxBytes={i.storage.max_message_bytes} />,
    usage: () => <Usage usage={usage!} inboxes={i.inboxes} maxBytes={i.storage.max_message_bytes} />,
    defaults: () => <Defaults instance={i} />,
    export: () => <ExportPanel refused={i.export_refused} />,
    cloudflare: () => (
      <>
        {i.cloudflare.oauth_available && LinkCloudflare ? <LinkCloudflare returnTo={returnTo} /> : <CloudflareConnect returnTo={returnTo} />}
        {i.cloudflare.token_configured && <><PlanCard /><VerifiedAddresses /></>}
      </>
    ),
    resend: () => <ResendConnect returnTo={returnTo} />,
  };

  return (
    <div className="@container flex-1 text-sm">
      <div className="flex h-full flex-col @[720px]:flex-row">
        <SectionNav groups={groups} current={section} />
        <div className="min-w-0 flex-1 px-4 pt-5 pb-10 @[720px]:px-10 @[720px]:pt-7 @[720px]:pb-14">
          <div key={section} className="flex max-w-[760px] flex-col gap-5 leading-normal">
            <header className="rise flex flex-col gap-1.5">
              <span className="self-start rounded-full bg-tint px-2.5 py-0.5 text-xs font-semibold">{scope}</span>
              <h1 className="text-[28px] leading-tight font-bold tracking-[-0.025em]">{title}</h1>
              <p className="text-[15px] text-muted-foreground">{lead}</p>
            </header>
            {body[section]()}
          </div>
        </div>
      </div>
    </div>
  );
}
