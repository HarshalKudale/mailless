import { ExternalLink } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useDomains, useInstance } from "@/lib/api";

export const SENDING_PAGE = "https://dash.cloudflare.com/?to=/:account/email-service/sending";

/**
 * Says what is still missing for the chosen sender domain. Nothing here blocks saving: Cloudflare is the one to say whether a
 * domain can send, and does, on the first message. This only points at what is likely to be wrong.
 */
export function SenderSetupRow({ domain }: { domain: string }) {
  const { data: instance } = useInstance();
  const { data } = useDomains();
  if (!instance || !data || !domain) return null;
  const worker = instance.instance.cloudflare.mode === "worker";
  const listed = data.domains.find((x) => x.name === domain);

  // Not in the list yet: on its own, that's one step away in settings; with a linked account, it isn't in the account.
  if (!listed) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
        <span className="min-w-0 text-sm"><b>{domain}</b> {worker ? "isn’t in your list of domains yet." : "isn’t one of the domains in your Cloudflare account."}</span>
        {worker
          ? <Button asChild size="sm" variant="outline"><Link to="/settings?tab=cloudflare">Add it in settings</Link></Button>
          : <Button asChild size="sm" variant="outline"><a href={SENDING_PAGE} target="_blank" rel="noreferrer">Open Cloudflare <ExternalLink /></a></Button>}
      </div>
    );
  }
  if (listed.enabled) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
      <span className="min-w-0 text-sm"><b>{domain}</b> {worker ? "doesn’t have all its DNS records yet." : "isn’t set up for Email Sending yet."} Cloudflare only sends from a domain onboarded under Email Sending.</span>
      <Button asChild size="sm" variant="outline"><a href={SENDING_PAGE} target="_blank" rel="noreferrer">Onboard in Cloudflare <ExternalLink /></a></Button>
    </div>
  );
}
