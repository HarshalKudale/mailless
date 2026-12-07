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
import { api, useApiMutation, useInstance } from "@/lib/api";
import { ChangePasswordCard } from "@/components/change-password-card";
import { CloudflareConnect } from "@/components/cloudflare-connect";
import { ResendConnect } from "@/components/resend-connect";
import { PlanCard, VerifiedAddresses } from "@/components/cloudflare-account";
import { safeReturn } from "@/lib/nav";
import { ExportCard } from "@/components/export-card";

function RetentionSetting({ days }: { days: number }) {
  const [value, setValue] = useState(String(days));
  useEffect(() => setValue(String(days)), [days]);
  const save = useApiMutation((d: number) => api("/settings", { method: "PUT", body: { default_retention_days: d } }), [["instance"]]);
  const n = Number(value);
  const valid = value.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= 3650;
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
      <p className="text-xs text-muted-foreground">Use 0 to keep them forever. An inbox can override this in its own settings.</p>
    </form>
  );
}

type Tab = "general" | "access" | "cloudflare" | "resend";

export default function SettingsPage() {
  const { data } = useInstance();
  const [params, setParams] = useSearchParams();
  const t = params.get("tab");
  const tab: Tab = t === "cloudflare" || t === "access" || t === "resend" ? t : "general";
  const returnTo = safeReturn(params.get("return"));
  const i = data?.instance;
  if (!i) return <Skeleton className="h-96" />;
  return (
    <>
      <PageHeader title="Account settings" description={`Applies to the whole MailLess instance (v${data?.version}). Each inbox has its own settings.`} />
      <Tabs value={tab} onValueChange={(v) => setParams(v === "general" ? {} : { tab: v }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="general" className="gap-1.5"><SlidersHorizontal className="size-3.5" /> General</TabsTrigger>
          <TabsTrigger value="access" className="gap-1.5"><KeyRound className="size-3.5" /> Dashboard access</TabsTrigger>
          <TabsTrigger value="cloudflare" className="gap-1.5"><PlugZap className="size-3.5" /> Cloudflare</TabsTrigger>
          <TabsTrigger value="resend" className="gap-1.5"><Send className="size-3.5" /> Resend</TabsTrigger>
        </TabsList>

        {/* Every tab is a stack of cards: a title, one line saying what it does, then the controls. */}
        <TabsContent value="general" className="space-y-6 pt-4">
          <Card>
            <CardHeader><CardTitle className="text-base">Message retention</CardTitle><CardDescription>How long messages are kept before they're deleted automatically.</CardDescription></CardHeader>
            <CardContent><RetentionSetting days={i.default_retention_days} /></CardContent>
          </Card>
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
                <CardHeader><CardTitle className="flex items-center gap-2 text-base">Sign-in <Badge variant="secondary">Password</Badge></CardTitle><CardDescription>You sign in with a password. For single sign-on, put the dashboard behind Cloudflare Access (see “Zero Trust” in the README).</CardDescription></CardHeader>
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
            <CardContent><CloudflareConnect returnTo={returnTo} /></CardContent>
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
