import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { KeyRound, Loader2, PlugZap, Send, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/page-header";
import { api, useApiMutation, useInstanceSoon } from "@/lib/api";
import { ChangePasswordCard } from "@/components/change-password-card";
import { CloudflareConnect } from "@/components/cloudflare-connect";
import { useUiExtension, type PlanProps } from "@/lib/extension";
import { UsageCard } from "@/components/usage-card";
import { ThemeToggle } from "@/components/theme-toggle";
import { StorageCard } from "@/components/storage-card";
import { ResendConnect } from "@/components/resend-connect";
import { PlanCard, VerifiedAddresses } from "@/components/cloudflare-account";
import { safeReturn } from "@/lib/nav";
import { ExportCard } from "@/components/export-card";

/** How long messages are kept: a slider up to what a plan allows, otherwise any number of days. */
function RetentionCard({ days, max }: { days: number; max: number | null }) {
  const [value, setValue] = useState(String(days));
  const [saved, setSaved] = useState(false);
  useEffect(() => setValue(String(days)), [days]);
  useEffect(() => { if (!saved) return; const t = setTimeout(() => setSaved(false), 1800); return () => clearTimeout(t); }, [saved]);
  const save = useApiMutation((d: number) => api("/settings", { method: "PUT", body: { default_retention_days: d } }), [["instance"]]);
  const n = Number(value);
  const valid = value.trim() !== "" && Number.isInteger(n) && n >= (max ? 1 : 0) && n <= (max ?? 3650);
  const change = (v: string) => { setValue(v); setSaved(false); };
  return (
    <Card className="rise [--card-spacing:--spacing(5)]" style={{ animationDelay: "180ms" }}>
      <CardContent>
        <form className="flex flex-wrap items-center justify-between gap-4" onSubmit={async (e) => {
          e.preventDefault();
          try { await save.mutateAsync(n); setSaved(true); } catch (err) { toast.error((err as Error).message); }
        }}>
          <div className="min-w-0">
            <h2 className="text-base font-semibold">Message retention</h2>
            <p className="mt-1 text-muted-foreground">{max ? `Your plan keeps messages for up to ${max} days.` : "How long messages are kept. Use 0 to keep them forever."} An inbox can override this.</p>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            {max ? (
              <label className="flex items-center gap-3">
                <span className="w-16 font-semibold tabular-nums">{n} {n === 1 ? "day" : "days"}</span>
                <input type="range" min={1} max={max} value={n} onChange={(e) => change(e.target.value)} aria-label="Keep messages for, in days" className="h-11 w-48 accent-primary" />
              </label>
            ) : (
              <label className="flex items-center gap-2">
                <Input inputMode="numeric" value={value} onChange={(e) => change(e.target.value)} aria-label="Keep messages for, in days" className="h-10 w-24" />
                <span className="text-muted-foreground">days</span>
              </label>
            )}
            <Button type="submit" variant={saved || n !== days ? "default" : "secondary"} className="h-11 min-w-28" disabled={!saved && (!valid || save.isPending || n === days)}>
              {save.isPending && <Loader2 className="animate-spin" />}<span key={String(saved)} className="rise">{saved ? "✓ Saved" : "Save"}</span>
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** With accounts: the plan and what has been used of it. An extension that sells plans shows this itself. */
function PlanUsageCard({ usage, inboxes, maxBytes }: PlanProps) {
  const Plan = useUiExtension()?.Plan;
  if (Plan) return <Plan usage={usage} inboxes={inboxes} maxBytes={maxBytes} />;
  return (
    <UsageCard
      title={<>Usage this month <Badge variant="secondary" className="capitalize">{usage.name}</Badge></>}
      messages={{ used: usage.messages_used, limit: usage.messages_limit }}
      inboxes={{ used: inboxes, limit: usage.inboxes_limit }}
      keptDays={usage.retention_limit_days}
      maxBytes={maxBytes}
    />
  );
}

type Tab = "general" | "access" | "cloudflare" | "resend";

export default function SettingsPage() {
  const { data } = useInstanceSoon();
  const [params, setParams] = useSearchParams();
  const t = params.get("tab");
  const asked: Tab = t === "cloudflare" || t === "access" || t === "resend" ? t : "general";
  const returnTo = safeReturn(params.get("return"));
  const LinkCloudflare = useUiExtension()?.CloudflareConnect;
  const i = data?.instance;
  if (!i) return <Skeleton className="h-96" />;
  // With accounts there is no dashboard password to look after, even for someone who types the tab into the address.
  const tab: Tab = asked === "access" && i.auth_mode === "accounts" ? "general" : asked;
  return (
    <>
      <PageHeader title="Account settings" description={`${i.auth_mode === "accounts" ? "Applies to your account" : "Applies to the whole MailLess instance"} (v${data?.version}). Each inbox has its own settings.`} actions={<ThemeToggle />} beside />
      <Tabs value={tab} onValueChange={(v) => setParams(v === "general" ? {} : { tab: v }, { replace: true })}>
        <TabsList className="max-w-full justify-start overflow-x-auto">
          <TabsTrigger value="general" className="gap-1.5"><SlidersHorizontal className="size-3.5" /> General</TabsTrigger>
          {i.auth_mode !== "accounts" && <TabsTrigger value="access" className="gap-1.5"><KeyRound className="size-3.5" /> Dashboard access</TabsTrigger>}
          <TabsTrigger value="cloudflare" className="gap-1.5"><PlugZap className="size-3.5" /> Cloudflare</TabsTrigger>
          <TabsTrigger value="resend" className="gap-1.5"><Send className="size-3.5" /> Resend</TabsTrigger>
        </TabsList>

        {/* Every tab is a stack of cards: a title, one line saying what it does, then the controls. */}
        <TabsContent value="general" className="space-y-6 pt-4">
          {i.usage && <PlanUsageCard usage={i.usage} inboxes={i.inboxes} maxBytes={i.storage.max_message_bytes} />}
          <RetentionCard days={i.default_retention_days} max={i.usage?.retention_limit_days ?? null} />
          {i.auth_mode !== "accounts" && <StorageCard storage={i.storage} />}
          <ExportCard />
        </TabsContent>

        <TabsContent value="access" className="space-y-6 pt-4">
          {i.auth_mode === "access" ? (
            <Card>
              <CardHeader><CardTitle className="flex items-center gap-2 text-base">Sign-in <Badge>Cloudflare Access</Badge></CardTitle><CardDescription>This dashboard is protected by Cloudflare Access, so password sign-in is turned off.</CardDescription></CardHeader>
            </Card>
          ) : (
            <>
              <Card>
                <CardHeader><CardTitle className="flex items-center gap-2 text-base">Sign-in <Badge variant="secondary">Password</Badge></CardTitle><CardDescription>{i.admin_password === "set" ? <>You can sign in with your saved password or with the <code>ADMIN_PASSWORD</code> secret on your Worker.</> : <>You sign in with a password. If you forget it, set an <code>ADMIN_PASSWORD</code> secret on your Worker and sign in with that.</>} For single sign-on, put the dashboard behind Cloudflare Access (see “Zero Trust” in the README).</CardDescription></CardHeader>
                {i.admin_password === "ignored" && <CardContent><p className="text-sm text-destructive">Your <code>ADMIN_PASSWORD</code> secret is shorter than 12 characters or looks like a placeholder, so it isn't used.</p></CardContent>}
              </Card>
              <ChangePasswordCard />
            </>
          )}
        </TabsContent>

        <TabsContent value="cloudflare" className="space-y-6 pt-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">Cloudflare connection <Badge variant="outline" className="font-normal">optional</Badge></CardTitle>
              <CardDescription>Only needed for email copies. It lets MailLess see your domains, send from one of them, and verify the addresses that receive copies. Inboxes work without it.</CardDescription>
            </CardHeader>
            <CardContent>{i.cloudflare.oauth_available && LinkCloudflare ? <LinkCloudflare returnTo={returnTo} /> : <CloudflareConnect returnTo={returnTo} />}</CardContent>
          </Card>
          {i.cloudflare.token_configured && <><PlanCard /><VerifiedAddresses /></>}
        </TabsContent>

        <TabsContent value="resend" className="space-y-6 pt-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">Resend connection <Badge variant="outline" className="font-normal">optional</Badge></CardTitle>
              <CardDescription>An alternative way to send email copies. Resend sends to any address from a domain you've verified with them, so there are no addresses to verify one by one.</CardDescription>
            </CardHeader>
            <CardContent><ResendConnect returnTo={returnTo} /></CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </>
  );
}
