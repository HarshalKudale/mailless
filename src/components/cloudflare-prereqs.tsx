import { CheckCircle2, ExternalLink, Loader2, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, useApiMutation, useDomains, useInstance } from "@/lib/api";
import type { OnboardedDomain } from "@shared/types";

export const SENDING_PAGE = "https://dash.cloudflare.com/?to=/:account/email-service/sending";
const DOMAIN = /^([a-z0-9-]+\.)+[a-z]{2,}$/;

function Row({ title, hint, href }: { title: string; hint: string; href: string }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
      <div className="min-w-0"><div className="text-sm font-medium">{title}</div><div className="text-xs text-muted-foreground">{hint}</div></div>
      <Button asChild size="sm" variant="outline"><a href={href} target="_blank" rel="noreferrer">Open <ExternalLink /></a></Button>
    </div>
  );
}

/**
 * Turns on Email Sending for the chosen domain with the connected token (what "Onboard Domain" does in Cloudflare),
 * so nobody has to leave the dashboard. Without a connected token it falls back to a link.
 */
export function SenderSetupRow({ domain }: { domain: string }) {
  const { data: instance } = useInstance();
  const { data: domains } = useDomains();
  const onboard = useApiMutation((d: string) => api<{ domain: OnboardedDomain }>("/cloudflare/domains", { method: "POST", body: { domain: d } }), [["domains"]]);

  if (!instance) return null;
  if (!instance.instance.cloudflare.token_configured) {
    return <Row title="Set up this domain for sending" hint="Cloudflare → Email Sending → Onboard Domain" href={SENDING_PAGE} />;
  }
  if (!DOMAIN.test(domain)) return null;

  const done = onboard.data?.domain.name === domain ? onboard.data.domain : null;
  const alreadyReady = !!domains?.domains.some((x) => x.name === domain && x.enabled);

  if (done) {
    return (
      <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3 text-sm">
        <div className="flex items-center gap-2 font-medium"><CheckCircle2 className="size-4 text-emerald-500" /> {domain} is onboarded for sending</div>
        <p className="mt-1 text-xs text-muted-foreground">Cloudflare is adding the DNS records. That can take a few minutes; if the test says it isn't ready, wait and try again.</p>
        {done.records.length > 0 && (
          <details className="mt-2 text-xs">
            <summary className="cursor-pointer text-muted-foreground">DNS records Cloudflare expects</summary>
            <ul className="mt-2 space-y-1 font-mono">
              {done.records.map((r, i) => <li key={i} className="break-all"><b>{r.type}</b> {r.name} → {r.content}</li>)}
            </ul>
          </details>
        )}
      </div>
    );
  }
  // Already onboarded (or we can't tell yet): nothing to do, so show nothing.
  if (!domains || alreadyReady) return null;

  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0"><div className="text-sm font-medium">{domain} isn't set up for sending yet</div><div className="text-xs text-muted-foreground">We'll turn it on in your Cloudflare account. This adds a few DNS records.</div></div>
        <Button size="sm" variant="outline" disabled={onboard.isPending} onClick={() => onboard.mutate(domain)}>
          {onboard.isPending ? <Loader2 className="animate-spin" /> : <Send />} Onboard for sending
        </Button>
      </div>
      {onboard.error && (
        <p className="text-xs text-destructive">
          {onboard.error.message}{" "}
          {onboard.error.code !== "domain_not_in_account" && <a className="inline-flex items-center gap-1 underline underline-offset-2" href={SENDING_PAGE} target="_blank" rel="noreferrer">Do it in Cloudflare <ExternalLink className="size-3" /></a>}
        </p>
      )}
    </div>
  );
}
