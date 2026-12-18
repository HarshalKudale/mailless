// Account settings, "App and notifications": installing PostSink as an app, and notifications in this browser.

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { InboxDot } from "@/components/inbox-dot";
import { About, Panel, phoneSwitch, Row, settingsButton } from "@/components/settings-panel";
import { useInboxes } from "@/lib/api";
import { INSTALL_STEPS, isPhone, promptInstall, useInstallWay } from "@/lib/install";
import { currentSubscription, prefetchKey, pushSupport, savedChoices, sendTest, turnOff, turnOn, updateChoices, type PushChoices } from "@/lib/push";

function Install() {
  const way = useInstallWay();
  const where = isPhone() ? "your Home Screen" : "your Dock, taskbar or Start menu";
  const text = way === "installed" ? "You're using the installed app." : way === "none" ? "This browser can't install apps. Chrome, Edge and Safari can." : (INSTALL_STEPS[way] ?? `Open PostSink from ${where} like any other app.`);
  return (
    <Panel>
      <Row>
        <About heading title="Install the app" className="flex-[1_1_18rem]">{text}</About>
        {way === "prompt" && <Button className={settingsButton} onClick={() => void promptInstall()}>Install</Button>}
      </Row>
    </Panel>
  );
}

const WHY_NOT: Record<"install" | "insecure" | "unsupported" | "denied", string> = {
  install: "On an iPhone or iPad, install PostSink first (above), then open it from the Home Screen and turn them on there.",
  insecure: "Notifications need the dashboard to be opened over https.",
  unsupported: "This browser can't show notifications from websites.",
  denied: "Notifications are blocked for this site. Allow them in your browser's site settings, then come back.",
};

function Notifications() {
  const { data } = useInboxes();
  const support = pushSupport();
  const [on, setOn] = useState<boolean | null>(null);
  const [denied, setDenied] = useState(support === "ready" && Notification.permission === "denied");
  const [choices, setChoices] = useState<PushChoices>(savedChoices);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (support !== "ready") return;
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

  const why = support !== "ready" ? WHY_NOT[support] : denied ? WHY_NOT.denied : null;
  const inboxes = data?.inboxes ?? [];
  const row = (key: "new_messages" | "relay_failures" | "previews", title: string, text: string) => (
    <Row key={key} className="flex-nowrap">
      <About title={title}>{text}</About>
      <Switch className={phoneSwitch} checked={choices[key]} disabled={busy} onCheckedChange={(v) => choose({ ...choices, [key]: v })} aria-label={title} />
    </Row>
  );

  return (
    <Panel>
      <Row className="flex-nowrap">
        <About heading title="Notifications in this browser">
          {why ?? (on ? "On. Each device you use has its own switch." : "Hear about new messages here, even with PostSink closed.")}
        </About>
        {!why && (on === null ? <Loader2 className="size-5 animate-spin text-muted-foreground" /> : <Switch className={phoneSwitch} checked={on} disabled={busy} onCheckedChange={(v) => void toggle(v)} aria-label="Notifications in this browser" />)}
      </Row>
      {on && (
        <>
          {row("new_messages", "New messages", "When a message arrives in an inbox.")}
          {row("relay_failures", "Relay failures", "When a relay has failed and won't be tried again by itself.")}
          {row("previews", "Show sender and subject", "Off: the notification only says there's a new message.")}
          {inboxes.length > 1 && (
            <div className="px-6 py-5">
              <About title="Inboxes">Notifications come from the inboxes that are on.</About>
              <div className="mt-3 flex flex-col">
                {inboxes.map((i) => {
                  const heard = !choices.muted.includes(i.id);
                  return (
                    <label key={i.id} className="flex min-h-11 cursor-pointer items-center gap-2.5">
                      <InboxDot id={i.id} paused={i.status === "paused"} />
                      <span className="min-w-0 flex-1 truncate">{i.name}</span>
                      <Switch className={phoneSwitch} checked={heard} disabled={busy} aria-label={`Notifications from ${i.name}`}
                        onCheckedChange={(v) => choose({ ...choices, muted: v ? choices.muted.filter((id) => id !== i.id) : [...choices.muted, i.id] })} />
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          <Row>
            <About title="Try it">Sends one notification to this browser.</About>
            <Button variant="outline" className={settingsButton} disabled={busy} onClick={() => void run(async () => { await sendTest(); toast.success("Sent. It should show in a moment."); })}>Send a test</Button>
          </Row>
        </>
      )}
    </Panel>
  );
}

export function AppAndNotifications() {
  return <><Install /><Notifications /></>;
}
