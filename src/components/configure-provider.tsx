import { Link, useLocation } from "react-router-dom";
import { Cloud, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useInstance } from "@/lib/api";
import { providerSetupLink } from "@/lib/nav";

const COPY = {
  cloudflare: { name: "Cloudflare", icon: Cloud, note: "Requires a domain on Cloudflare." },
  worker: { name: "Cloudflare Worker", icon: Cloud, note: "Add a domain that is onboarded for Email Sending in your Cloudflare account." },
  resend: { name: "Resend", icon: Send, note: "Requires a Resend API key and a domain verified in Resend." },
} as const;

/**
 * Shown wherever something needs a provider that isn't connected yet. The button goes to Account settings and remembers
 * this page, so once the connection works you land right back here.
 */
export function ConfigureProvider({ provider }: { provider: "cloudflare" | "resend" }) {
  const { pathname, search } = useLocation();
  const { data } = useInstance();
  const c = COPY[provider === "cloudflare" && data?.instance.cloudflare.mode === "worker" ? "worker" : provider];
  // Come back with the same provider chosen, or the page would forget what you picked while you were away.
  const back = new URLSearchParams(search);
  back.set("provider", provider);
  const returnTo = `${pathname}?${back.toString()}`;
  const reconnect = provider === "cloudflare" ? !!data?.instance.cloudflare.unreadable : !!data?.instance.resend.unreadable;
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-dashed p-5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><c.icon className="size-5" /></span>
        <div>
          <div className="font-medium">{reconnect ? `Reconnect ${c.name}` : `Set up ${c.name}`}</div>
          <p className="text-sm text-muted-foreground">{reconnect ? "The saved credentials can't be read any more." : c.note}</p>
        </div>
      </div>
      <Button asChild className="shrink-0"><Link to={providerSetupLink(provider, returnTo)}>Set up {c.name}</Link></Button>
    </div>
  );
}
