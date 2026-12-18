// What belongs to this device rather than the account, kept at the foot of the sidebar so that each is one tap away: the
// theme, notifications in this browser, and installing PostSink as an app.

import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { Bell, BellOff, ChevronRight, Download, Loader2, Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { InboxDot } from "@/components/inbox-dot";
import { useInboxes } from "@/lib/api";
import { INSTALL_STEPS, isPhone, promptInstall, useInstallWay } from "@/lib/install";
import { currentSubscription, prefetchKey, pushSupport, savedChoices, sendTest, turnOff, turnOn, updateChoices, type PushChoices } from "@/lib/push";
import { cn } from "@/lib/utils";

/** Where a popover opens from the sidebar: beside it on a computer, above the control on a phone. */
type Side = "top" | "right";

// ---- theme -----------------------------------------------------------------------------------

const THEMES = [["light", "Light", Sun], ["dark", "Dark", Moon], ["system", "System", Monitor]] as const;

/** Light, dark or the system's choice, on this device: all three in view, one tap each. */
export function ThemeSwitch({ className }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  return (
    <div role="radiogroup" aria-label="Theme" className={cn("flex h-11 items-center gap-0.5 rounded-[10px] border bg-card p-[3px]", className)}>
      {THEMES.map(([value, name, Icon]) => {
        const on = (theme ?? "system") === value;
        return (
          <button key={value} type="button" role="radio" aria-checked={on} aria-label={`${name} theme`} title={`${name} theme`} onClick={() => setTheme(value)}
            className={cn("grid h-full min-w-0 flex-1 cursor-pointer place-items-center rounded-[7px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50", on && "bg-muted text-foreground")}>
            <Icon className="size-4" />
          </button>
        );
      })}
    </div>
  );
}

/** One button that flips between light and dark, for where three don't fit (the sidebar as a rail, the phone's top bar). */
export function ThemeFlip({ className, variant = "ghost" }: { className?: string; variant?: "ghost" | "outline" }) {
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const label = dark ? "Switch to light theme" : "Switch to dark theme";
  return (
    <Button variant={variant} size="icon" className={className} onClick={() => setTheme(dark ? "light" : "dark")} aria-label={label} title={label}>
      <Sun className="size-4 scale-100 rotate-0 transition-all dark:scale-0 dark:-rotate-90" />
      <Moon className="absolute size-4 scale-0 rotate-90 transition-all dark:scale-100 dark:rotate-0" />
    </Button>
  );
}

// ---- notifications ---------------------------------------------------------------------------

const WHY_NOT: Record<"install" | "insecure" | "unsupported" | "denied", string> = {
  install: "On an iPhone or iPad, install PostSink first, then open it from the Home Screen and turn them on there.",
  insecure: "Notifications need the dashboard to be opened over https.",
  unsupported: "This browser can't show notifications from websites.",
  denied: "Notifications are blocked for this site. Allow them in your browser's site settings, then come back.",
};

/** Notifications in this browser: whether they are on, what they are about, and turning them on and off. */
function useNotifications() {
  const support = pushSupport();
  const [on, setOn] = useState<boolean | null>(null);
  const [denied, setDenied] = useState(support === "ready" && Notification.permission === "denied");
  const [choices, setChoices] = useState<PushChoices>(savedChoices);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (support !== "ready") return;
    // Asked for before the switch is tapped: Safari wants `subscribe` to follow the tap with no network wait between.
    void prefetchKey().catch(() => {});
    void currentSubscription().then((s) => setOn(!!s && Notification.permission === "granted")).catch(() => setOn(false));
  }, [support]);

  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    try { await job(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const toggle = (want: boolean) => run(async () => {
    if (!want) { await turnOff(); setOn(false); return; }
    const ok = await turnOn();
    setOn(ok);
    if (!ok) setDenied(Notification.permission === "denied");
  });
  const choose = (next: PushChoices) => { setChoices(next); void run(() => updateChoices(next)); };
  const test = () => run(async () => { await sendTest(); toast.success("Sent. It should show in a moment."); });
  const why = support !== "ready" ? WHY_NOT[support] : denied ? WHY_NOT.denied : null;
  return { why, on, busy, choices, toggle, choose, test };
}

type Notifications = ReturnType<typeof useNotifications>;

/** The on/off switch, or a spinner while it is still being read. Nothing where they can't be turned on. */
function MainSwitch({ n }: { n: Notifications }) {
  if (n.why) return null;
  if (n.on === null) return <Loader2 className="mx-1.5 size-4 shrink-0 animate-spin text-muted-foreground" />;
  return <Switch checked={n.on} disabled={n.busy} onCheckedChange={(v) => void n.toggle(v)} aria-label="Notifications in this browser" />;
}

/** What the notifications are about, for the popover: one switch each, and a test. */
function NotificationOptions({ n }: { n: Notifications }) {
  const { data } = useInboxes();
  const inboxes = data?.inboxes ?? [];
  const line = (key: "new_messages" | "relay_failures" | "previews", title: string, text: string) => (
    <label key={key} className="flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2">
      <span className="min-w-0 flex-1"><span className="block font-medium">{title}</span><span className="block text-xs text-muted-foreground">{text}</span></span>
      <Switch checked={n.choices[key]} disabled={n.busy} onCheckedChange={(v) => n.choose({ ...n.choices, [key]: v })} aria-label={title} />
    </label>
  );
  return (
    <div className="flex max-h-[min(32rem,var(--radix-popover-content-available-height))] flex-col divide-y overflow-y-auto text-sm">
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">Notifications in this browser</span>
          <span className="block text-xs text-muted-foreground">{n.why ?? (n.on ? "On. Each device you use has its own switch." : "Hear about new messages here, even with PostSink closed.")}</span>
        </span>
        <MainSwitch n={n} />
      </div>
      {n.on && (
        <>
          <div className="py-1">
            {line("new_messages", "New messages", "When a message arrives in an inbox.")}
            {line("relay_failures", "Relay failures", "When a relay has failed for good.")}
            {line("previews", "Show sender and subject", "Off: it only says there's a new message.")}
          </div>
          {inboxes.length > 1 && (
            <div className="py-2">
              <div className="px-4 pb-1 text-xs font-semibold text-muted-foreground">From these inboxes</div>
              {inboxes.map((i) => {
                const heard = !n.choices.muted.includes(i.id);
                return (
                  <label key={i.id} className="flex min-h-11 cursor-pointer items-center gap-2.5 px-4">
                    <InboxDot id={i.id} paused={i.status === "paused"} />
                    <span className="min-w-0 flex-1 truncate">{i.name}</span>
                    <Switch checked={heard} disabled={n.busy} aria-label={`Notifications from ${i.name}`}
                      onCheckedChange={(v) => n.choose({ ...n.choices, muted: v ? n.choices.muted.filter((id) => id !== i.id) : [...n.choices.muted, i.id] })} />
                  </label>
                );
              })}
            </div>
          )}
          <div className="p-2">
            <Button variant="ghost" className="h-11 w-full justify-start rounded-[10px] px-2" disabled={n.busy} onClick={() => void n.test()}>Send a test notification</Button>
          </div>
        </>
      )}
    </div>
  );
}

/** A row of the sidebar's foot: 44px high, like the rows above it. */
const footRow = "flex h-11 w-full min-w-0 cursor-pointer items-center gap-3 rounded-[10px] px-[13px] text-left outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 [&_svg]:size-4 [&_svg]:shrink-0";
/** The same as a square, for the sidebar as a rail. */
const footSquare = "size-11 w-full shrink-0 rounded-[10px] text-muted-foreground hover:text-foreground";

/**
 * Notifications in the sidebar. Spread out: the switch beside the name (one tap), and the name opens what they are about.
 * As a rail: a bell that opens the same, switch included.
 */
export function NotificationsControl({ rail, side }: { rail: boolean; side: Side }) {
  const n = useNotifications();
  const Icon = n.on ? Bell : BellOff;
  const options = <PopoverContent side={side} align="end" sideOffset={8} className="w-80 gap-0 rounded-xl p-0"><NotificationOptions n={n} /></PopoverContent>;
  if (rail) {
    return (
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="ghost" className={footSquare} aria-label="Notifications" title="Notifications"><Icon /></Button>
        </PopoverTrigger>
        {options}
      </Popover>
    );
  }
  return (
    <div className="flex items-center gap-2 pr-1.5">
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className={cn(footRow, "flex-1 pr-2")} aria-label="Notification choices">
            <Icon className="text-muted-foreground" />
            <span className="min-w-0 truncate">Notifications</span>
            <ChevronRight className="-ml-1.5 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        {options}
      </Popover>
      <MainSwitch n={n} />
    </div>
  );
}

// ---- installing ------------------------------------------------------------------------------

/**
 * "Install app", until PostSink is open as the app (then it isn't shown at all), or where this browser can't install it.
 * Where the browser has its own install dialog, one tap opens it; elsewhere the tap shows the steps.
 */
export function InstallControl({ rail, side }: { rail: boolean; side: Side }) {
  const way = useInstallWay();
  if (way === "installed" || way === "none") return null;
  const look = (props: ComponentProps<"button">): ReactNode => rail
    ? <Button variant="ghost" className={footSquare} aria-label="Install app" title="Install app" {...props}><Download /></Button>
    : <button type="button" className={footRow} {...props}><Download className="text-muted-foreground" /><span className="min-w-0 truncate">Install app</span></button>;
  if (way === "prompt") return look({ onClick: () => void promptInstall() });
  const where = isPhone() ? "your Home Screen" : "your Dock";
  return (
    <Popover>
      <PopoverTrigger asChild>{look({})}</PopoverTrigger>
      <PopoverContent side={side} align="end" sideOffset={8} className="w-72 rounded-xl p-4 text-sm">
        <div className="flex items-start gap-3">
          <img src="/icon-192.png" alt="" className="size-10 shrink-0 rounded-[9px]" />
          <div className="min-w-0">
            <div className="font-semibold">Install PostSink</div>
            <p className="text-muted-foreground">Open it from {where} like any app.</p>
          </div>
        </div>
        <p>{INSTALL_STEPS[way]}</p>
      </PopoverContent>
    </Popover>
  );
}
