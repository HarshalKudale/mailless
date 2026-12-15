import { useEffect, useState } from "react";
import { AlertTriangle, ExternalLink, Loader2, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { About, Panel, PanelTable, Row, settingsButton, settingsField } from "@/components/settings-panel";
import { api, useApiMutation, useDestinations, useDomains, useInstanceSoon } from "@/lib/api";
import type { DestinationAddress, SendingDomain } from "@shared/types";
import { cn } from "@/lib/utils";

const SENDING_PAGE = "https://dash.cloudflare.com/?to=/:account/email-service/sending";
const ROUTING_PAGE = "https://dash.cloudflare.com/?to=/:account/email/routing/addresses";

const DNS_LABEL = { ready: "Ready", pending: "Waiting for DNS", unknown: "Couldn’t check" } as const;

/** What a domain's status says, from what is known about it. */
function domainStatus(d: SendingDomain): { text: string; tone: "ok" | "wait" } {
  if (d.source === "cloudflare") return d.enabled ? { text: "Ready to send", tone: "ok" } : { text: "Not set up for sending", tone: "wait" };
  const state = d.dns?.state ?? "unknown";
  return { text: DNS_LABEL[state], tone: state === "ready" ? "ok" : "wait" };
}

/**
 * The domains email is sent from. On its own you write them down and we look at their DNS; whether the domain is yours is
 * Cloudflare's to say when the first message goes out. With a linked account they are the account's, and managed there.
 */
export function SendingDomains() {
  const { data, isLoading, error } = useDomains();
  const worker = data?.mode !== "oauth";
  const [name, setName] = useState("");
  const [del, setDel] = useState<SendingDomain | null>(null);
  const add = useApiMutation((domain: string) => api<{ domain: SendingDomain }>("/cloudflare/domains", { method: "POST", body: { domain } }), [["domains"], ["instance"]]);
  const check = useApiMutation((domain: string) => api<{ domain: SendingDomain }>(`/cloudflare/domains/${encodeURIComponent(domain)}/check`, { method: "POST" }), [["domains"]]);
  const remove = useApiMutation((domain: string) => api(`/cloudflare/domains/${encodeURIComponent(domain)}`, { method: "DELETE" }), [["domains"], ["instance"]]);

  const domains = data?.domains ?? [];
  return (
    <>
      <Panel>
        <Row>
          <About heading title="Domains" className="flex-[1_1_16rem]">
            {worker
              ? <>Domains your Cloudflare account has onboarded for Email Sending. We look at their DNS; Cloudflare checks the domain is yours when a message is sent.</>
              : <>The domains in your Cloudflare account. To add or remove one, do it in Cloudflare and it shows up here.</>}
          </About>
          {worker && (
            <form className="flex flex-wrap gap-2 max-sm:w-full max-sm:flex-nowrap" onSubmit={async (e) => {
              e.preventDefault();
              try {
                const r = await add.mutateAsync(name.trim().toLowerCase());
                setName("");
                if (r.domain.dns?.state === "ready") toast.success(`${r.domain.name} is ready`);
                else toast.message(`${r.domain.name} added`, { description: "Its DNS records weren’t all found yet. See what’s missing below." });
              } catch (err) { toast.error((err as Error).message); }
            }}>
              <Input required aria-label="Domain to add" placeholder="example.com" autoCapitalize="none" spellCheck={false} className={cn(settingsField, "w-56 max-sm:w-auto max-sm:flex-1")} value={name} onChange={(e) => setName(e.target.value)} />
              <Button type="submit" className={settingsButton} disabled={add.isPending}>{add.isPending && <Loader2 className="animate-spin" />} Add</Button>
            </form>
          )}
        </Row>
        {isLoading && <Row className="justify-start text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Getting your domains…</Row>}
        {error && <Row className="justify-start text-destructive"><AlertTriangle className="size-4" /> Couldn't load domains. {(error as Error).message}</Row>}
        {data && (
          <PanelTable className="max-sm:[&_tbody_th]:col-span-1 max-sm:[&_tbody_th]:self-center" head={worker ? [["Domain", "38%"], ["DNS", "42%"], ["", "20%"]] : [["Domain", "55%"], ["Status", "45%"]]}>
            {domains.length === 0 && <tr><td colSpan={worker ? 3 : 2} className="text-muted-foreground">{worker ? "No domains yet. Add the domain you send from." : "No domains found in this Cloudflare account."}</td></tr>}
            {domains.map((d) => {
              const s = domainStatus(d);
              const missing = d.dns?.records.filter((r) => r.required && r.status !== "ok") ?? [];
              return (
                <tr key={d.name}>
                  <th scope="row" className="font-medium break-all">{d.name}</th>
                  <td data-label={worker ? "DNS" : "Status"}>
                    <span className={cn("font-semibold", s.tone === "ok" ? "text-ok" : "text-muted-foreground")}>{s.text}</span>
                    {worker && d.dns && d.dns.state !== "ready" && (
                      <details className="mt-1 text-[13px] text-muted-foreground">
                        <summary className="cursor-pointer">{d.dns.state === "unknown" ? "DNS couldn’t be asked" : `${missing.length} record${missing.length === 1 ? "" : "s"} to add`}</summary>
                        <ul className="mt-1.5 space-y-1.5 font-mono text-xs">
                          {missing.map((r) => <li key={r.record} className="break-all"><b>{r.record}</b> · TXT · {r.name}<br />{r.status === "wrong" ? <>found <i>{r.found}</i>, needs </> : null}{r.expected}</li>)}
                        </ul>
                        <p className="mt-1.5">Cloudflare adds these when you onboard the domain under Email Sending. <a className="inline-flex items-center gap-1 underline underline-offset-2" href={SENDING_PAGE} target="_blank" rel="noreferrer">Open Email Sending <ExternalLink className="size-3" /></a></p>
                      </details>
                    )}
                  </td>
                  {worker && (
                    <td className="max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-self-end">
                      <div className="flex gap-2">
                        <Button variant="outline" className="size-11 rounded-[10px]" aria-label={`Check ${d.name} again`} disabled={check.isPending} onClick={async () => {
                          try { const r = await check.mutateAsync(d.name); toast[r.domain.dns?.state === "ready" ? "success" : "message"](r.domain.dns?.state === "ready" ? `${d.name} is ready` : `${d.name} still has records to add`); } catch (e) { toast.error((e as Error).message); }
                        }}>{check.isPending && check.variables === d.name ? <Loader2 className="animate-spin" /> : <RefreshCw />}</Button>
                        <Button variant="outline" className="size-11 rounded-[10px]" aria-label={`Remove ${d.name}`} onClick={() => setDel(d)}><X /></Button>
                      </div>
                    </td>
                  )}
                </tr>
              );
            })}
          </PanelTable>
        )}
      </Panel>

      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {del?.name}?</AlertDialogTitle>
            <AlertDialogDescription>It leaves this list. Inboxes already sending from it keep their sender, and nothing changes in Cloudflare.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { if (del) { try { await remove.mutateAsync(del.name); toast.success("Domain removed"); } catch (e) { toast.error((e as Error).message); } setDel(null); } }}>Remove</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * The addresses email copies go to. Nothing here is checked: on Workers Free, Cloudflare only sends to addresses verified in
 * its dashboard, and when a copy is refused for that the failed copy says so. A linked account's verified addresses are listed too.
 */
export function SendingAddresses() {
  const { data, isLoading, error, refetch } = useDestinations();
  const { data: instance } = useInstanceSoon();
  const linked = instance?.instance.cloudflare.mode === "oauth";
  const [email, setEmail] = useState("");
  const [del, setDel] = useState<DestinationAddress | null>(null);
  const add = useApiMutation((e: string) => api("/cloudflare/destinations", { method: "POST", body: { email: e } }), [["destinations"]]);
  const remove = useApiMutation((id: string) => api(`/cloudflare/destinations/${encodeURIComponent(id)}`, { method: "DELETE" }), [["destinations"]]);

  // An address is confirmed from its owner's mailbox, so look again when they come back from there.
  const waiting = data?.addresses.some((a) => a.verified === false);
  useEffect(() => {
    if (!waiting) return;
    const look = () => void refetch();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [waiting, refetch]);

  return (
    <>
      <Panel>
        <Row>
          <About heading title="Emails" className="flex-[1_1_16rem]">
            {linked ? "Verified addresses from your Cloudflare account, and any you add here." : "The addresses copies go to."}{" "}
            Added ones aren’t checked. On Workers Free, Cloudflare only sends to addresses verified in its dashboard, and a copy to any other fails with a message saying so.{" "}
            <a className="inline-flex items-center gap-1 underline underline-offset-2" href={ROUTING_PAGE} target="_blank" rel="noreferrer">Verify one in Cloudflare <ExternalLink className="size-3" /></a>
          </About>
          <form className="flex flex-wrap gap-2 max-sm:w-full max-sm:flex-nowrap" onSubmit={async (e) => {
            e.preventDefault();
            try { await add.mutateAsync(email.trim().toLowerCase()); toast.success(`${email} added`); setEmail(""); } catch (err) { toast.error((err as Error).message); }
          }}>
            <Input type="email" required aria-label="Address to add" placeholder="you@example.com" className={cn(settingsField, "w-56 max-sm:w-auto max-sm:flex-1")} value={email} onChange={(e) => setEmail(e.target.value)} />
            <Button type="submit" className={settingsButton} disabled={add.isPending}>{add.isPending && <Loader2 className="animate-spin" />} Add</Button>
          </form>
        </Row>
        {isLoading && <Row className="justify-start text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Getting your addresses…</Row>}
        {error && <Row className="justify-start text-destructive"><AlertTriangle className="size-4" /> Couldn't load addresses. {(error as Error).message}</Row>}
        {data && (
          <PanelTable className="max-sm:[&_tbody_th]:col-span-1 max-sm:[&_tbody_th]:self-center" head={[["Address", "40%"], ["Status", "18%"], ["Used by", "27%"], ["Remove", "15%"]]}>
            {data.addresses.length === 0 && <tr><td colSpan={4} className="text-muted-foreground">No addresses yet.</td></tr>}
            {data.addresses.map((a) => (
              <tr key={a.id}>
                <th scope="row" className="font-medium break-all">{a.email}</th>
                <td data-label="Status" className={cn("font-semibold", a.verified ? "text-ok" : "text-muted-foreground")}>{a.verified === null ? "Not checked" : a.verified ? "Verified" : "Waiting"}</td>
                <td data-label="Used by" className="text-muted-foreground">{a.used_by.length ? a.used_by.join(", ") : "Not used"}</td>
                <td className="max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-self-end">
                  {a.source === "added" ? <Button variant="outline" className="size-11 rounded-[10px]" aria-label={`Remove ${a.email}`} onClick={() => setDel(a)}><X /></Button> : <span className="text-[13px] text-muted-foreground">In Cloudflare</span>}
                </td>
              </tr>
            ))}
          </PanelTable>
        )}
      </Panel>

      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {del?.email}?</AlertDialogTitle>
            <AlertDialogDescription>
              {del?.used_by.length ? <>Inboxes <b>{del.used_by.join(", ")}</b> still forward to it. Taking it off this list changes nothing for them. </> : "It leaves this list. Nothing changes in Cloudflare."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { if (del) { try { await remove.mutateAsync(del.id); toast.success("Address removed"); } catch (e) { toast.error((e as Error).message); } setDel(null); } }}>Remove</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
