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
import { useUiExtension } from "@/lib/extension";
import { StorageCard } from "@/components/storage-card";
import { ResendConnect } from "@/components/resend-connect";
import { PlanCard, VerifiedAddresses } from "@/components/cloudflare-account";
import { safeReturn } from "@/lib/nav";
import { ExportCard } from "@/components/export-card";
import type { PlanUsage } from "@shared/types";

function RetentionSetting({ days, max }: { days: number; max: number | null }) {
  const [value, setValue] = useState(String(days));
  useEffect(() => setValue(String(days)), [days]);
  const save = useApiMutation((d: number) => api("/settings", { method: "PUT", body: { default_retention_days: d } }), [["instance"]]);
  const n = Number(value);
  const valid = value.trim() !== "" && Number.isInteger(n) && n >= (max ? 1 : 0) && n <= (max ?? 3650);
  return (
    <form className="space-y-2" onSubmit={async (e) => {
      e.preventDefault();
      try { await save.mutateAsync(n); toast.success("Retention saved"); } catch (err) { toast.error((err as Error).message); }
    }}>
      <label className="text-sm font-medium" htmlFor="retention">Keep messages for (days)</label>
      <div className="flex max-w-xs gap-2">
        <Input id="retention" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} />
        <Button type="submit" variant="outline" disabled={!valid || save.isPending || n === days}>{save.isPending && <Loader2 className="animate-spin" />} Save</Button>
      </div>
      <p className="text-xs text-muted-foreground">{max ? `Your plan keeps messages for up to ${max} days.` : "Use 0 to keep them forever."} An inbox can override this in its own settings.</p>
    </form>
  );
}

function PlanUsageCard({ usage, inboxes, maxBytes }: { usage: PlanUsage; inboxes: number; maxBytes: number }) {
  const Actions = useUiExtension()?.PlanActions;
  const of = (used: number, limit: number | null) => (limit === null ? used.toLocaleString() : `${used.toLocaleString()} of ${limit.toLocaleString()}`);
  return (
    <Card>
      <CardHeader><CardTitle className="flex items-center gap-2 text-base">Plan <Badge variant="secondary" className="capitalize">{usage.name}</Badge></CardTitle></CardHeader>
      <CardContent>
        <dl className="grid max-w-md grid-cols-2 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Messages this month</dt><dd className="tabular-nums">{of(usage.messages_used, usage.messages_limit)}</dd>
          <dt className="text-muted-foreground">Inboxes</dt><dd className="tabular-nums">{of(inboxes, usage.inboxes_limit)}</dd>
          <dt className="text-muted-foreground">Largest message</dt><dd className="tabular-nums">{maxBytes >= 1024 * 1024 ? `${maxBytes / 1024 / 1024} MB` : `${maxBytes / 1024} KB`}</dd>
        </dl>
        {Actions && <Actions usage={usage} />}
      </CardContent>
    </Card>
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
      <PageHeader title="Account settings" description={`${i.auth_mode === "accounts" ? "Applies to your account" : "Applies to the whole MailLess instance"} (v${data?.version}). Each inbox has its own settings.`} />
      <Tabs value={tab} onValueChange={(v) => setParams(v === "general" ? {} : { tab: v }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="general" className="gap-1.5"><SlidersHorizontal className="size-3.5" /> General</TabsTrigger>
          {i.auth_mode !== "accounts" && <TabsTrigger value="access" className="gap-1.5"><KeyRound className="size-3.5" /> Dashboard access</TabsTrigger>}
          <TabsTrigger value="cloudflare" className="gap-1.5"><PlugZap className="size-3.5" /> Cloudflare</TabsTrigger>
          <TabsTrigger value="resend" className="gap-1.5"><Send className="size-3.5" /> Resend</TabsTrigger>
        </TabsList>

        {/* Every tab is a stack of cards: a title, one line saying what it does, then the controls. */}
        <TabsContent value="general" className="space-y-6 pt-4">
          {i.usage && <PlanUsageCard usage={i.usage} inboxes={i.inboxes} maxBytes={i.storage.max_message_bytes} />}
          <Card>
            <CardHeader><CardTitle className="text-base">Message retention</CardTitle><CardDescription>How long messages are kept before they're deleted automatically.</CardDescription></CardHeader>
            <CardContent><RetentionSetting days={i.default_retention_days} max={i.usage?.retention_limit_days ?? null} /></CardContent>
          </Card>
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
