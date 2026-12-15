import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SenderSetupRow } from "@/components/cloudflare-prereqs";
import { ConfigureProvider } from "@/components/configure-provider";
import { SenderSection, type Draft } from "@/components/inbox-form";
import { choiceTile } from "@/components/settings-panel";
import { useInstance, useResendDomains } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ForwardProvider } from "@shared/types";

/** Alone, mail goes out through the Worker itself; with accounts, through the account's own Cloudflare. */
export const providerName = (cloudflareMode: "worker" | "oauth" | undefined, p: ForwardProvider) => (p === "resend" ? "Resend" : cloudflareMode === "worker" ? "Cloudflare Worker" : "Cloudflare");

/** Is the chosen provider ready? Cloudflare needs a domain to send from (or a linked account), Resend its API key. */
export function useConnected(provider: ForwardProvider): boolean {
  const { data } = useInstance();
  if (!data) return false;
  return provider === "resend" ? data.instance.resend.configured : data.instance.cloudflare.configured;
}

/** Resend only sends from domains verified in the account; say so when the chosen one isn't. */
function ResendDomainNote({ domain }: { domain: string }) {
  const { data } = useResendDomains();
  if (!domain || !data?.domains_readable || data.domains.some((x) => x.name === domain && x.verified)) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
      <span><b>{domain}</b> isn’t verified in Resend yet. Resend only sends from verified domains.</span>
      <Button asChild size="sm" variant="outline"><a href="https://resend.com/domains" target="_blank" rel="noreferrer">Verify in Resend <ExternalLink /></a></Button>
    </div>
  );
}

/** Who sends the email relay's messages, and from which address. */
export function SenderFields({ d, set }: { d: Draft; set: (patch: Partial<Draft>) => void }) {
  const provider = d.forward_provider;
  const connected = useConnected(provider);
  const { data } = useInstance();
  if (!data) return null;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-2.5 sm:grid-cols-2" role="group" aria-label="Send with">
        {(["cloudflare", "resend"] as const).map((p) => (
          <button key={p} type="button" aria-pressed={provider === p} onClick={() => set({ forward_provider: p })} className={cn(choiceTile(provider === p), "px-3.5 py-3")}>
            <span className="block font-semibold">{p === "cloudflare" ? (data.instance.cloudflare.mode === "worker" ? "Cloudflare Worker" : "Cloudflare Email") : "Resend"}</span>
            <span className="text-[13px] text-muted-foreground">{(p === "resend" ? data.instance.resend.configured : data.instance.cloudflare.configured) ? (p === "cloudflare" && data.instance.cloudflare.mode === "worker" ? "Ready" : "Connected") : p === "cloudflare" && data.instance.cloudflare.mode === "worker" ? "No domain yet" : "Not connected"}</span>
          </button>
        ))}
      </div>
      {!connected ? <ConfigureProvider provider={provider} /> : (
        <>
          <SenderSection d={d} set={set} />
          {provider === "cloudflare" ? <SenderSetupRow domain={d.sender_domain} /> : <ResendDomainNote domain={d.sender_domain} />}
        </>
      )}
    </div>
  );
}
