import { useEffect, useState } from "react";
import { AlertTriangle, BarChart3, CheckCircle2, ExternalLink, Loader2, RefreshCw, Send, X } from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { About, Panel, PanelTable, Row, settingsButton, settingsField } from "@/components/settings-panel";
import { api, fmtTime, useApiMutation, useDestinations, useDomains, useInstanceSoon, useSenderStats } from "@/lib/api";
import { Drawer } from "@/components/inbox/drawer";
import type { DestinationAddress, SendingDomain, TestFailure, TestState } from "@shared/types";
import { cn } from "@/lib/utils";

const SENDING_PAGE = "https://dash.cloudflare.com/?to=/:account/email-service/sending";
const ROUTING_PAGE = "https://dash.cloudflare.com/?to=/:account/email/routing/addresses";

const LINKS = {
  onboard: { href: SENDING_PAGE, label: "Onboard in Cloudflare" },
  verify_email: { href: ROUTING_PAGE, label: "Verify it in Cloudflare" },
} as const;

/** Whether a test has been delivered. Only a tested domain or address can be chosen by an inbox. */
function TestBadge({ test }: { test: TestState }) {
  return test.status === "tested"
    ? <span className="inline-flex items-center gap-1.5 font-semibold text-ok"><CheckCircle2 className="size-4" aria-hidden /> Tested</span>
    : <span className="font-semibold text-muted-foreground">Pending</span>;
}

/** What went wrong with the last test, and the page in Cloudflare that fixes it. */
function Failure({ failure }: { failure: TestFailure }) {
  const link = failure.link ? LINKS[failure.link] : null;
  return (
    <div role="alert" className="mt-1.5 flex flex-col items-start gap-2 text-[13px] text-destructive">
      <span className="flex gap-1.5"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden /><span>{failure.message}</span></span>
      {link && <Button asChild size="sm" variant="outline"><a href={link.href} target="_blank" rel="noreferrer">{link.label} <ExternalLink /></a></Button>}
    </div>
  );
}

/** Asks where to send a test to, then sends it. A failed test is shown on the row it was about, and as a message here. */
function SendTest({ title, text, ask, addresses, onClose, run }: {
  title: string; text: string; ask: boolean; addresses: string[]; onClose: () => void;
  run: (to: string) => Promise<{ tested: boolean; failure?: TestFailure }>;
}) {
  const [to, setTo] = useState(addresses[0] ?? "");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      const r = await run(to.trim().toLowerCase());
      if (r.tested) toast.success("Test email delivered");
      else toast.error(r.failure?.message ?? "The test email couldn't be sent.");
      onClose();
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <AlertDialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        {ask && (
          <label className="flex flex-col gap-1.5 text-sm font-medium">Send it to
            <Input type="email" required list="test-recipients" autoComplete="off" placeholder="you@example.com" className={settingsField} value={to} onChange={(e) => setTo(e.target.value)} />
            <datalist id="test-recipients">{addresses.map((a) => <option key={a} value={a} />)}</datalist>
            <span className="text-[13px] font-normal text-muted-foreground">An address you can read. On Workers Free it has to be verified in Cloudflare.</span>
          </label>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={busy || (ask && !to.trim())} onClick={(e) => { e.preventDefault(); void go(); }}>{busy && <Loader2 className="animate-spin" />}Send test</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A figure and what it counts. */
function Figure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border px-4 py-3">
      <div className="text-2xl font-semibold tabular-nums">{children}</div>
      <div className="text-[13px] text-muted-foreground">{label}</div>
    </div>
  );
}

/**
 * What a domain or an address has done: its test, how many emails went through it, which inboxes use it, and the last thing
 * that went wrong. Counts are emails (one email can go to several addresses).
 */
function StatsDrawer({ kind, name, test, onClose }: { kind: "domain" | "email"; name: string; test: TestState; onClose: () => void }) {
  const { data, isLoading, error } = useSenderStats(kind, name);
  const s = data?.stats;
  const link = test.failure?.link ? LINKS[test.failure.link] : null;
  return (
    <Drawer open onClose={onClose} title={name} footer={<Button variant="outline" className={settingsButton} onClick={onClose}>Close</Button>}>
      <section className="flex flex-col gap-1.5">
        <h3 className="font-semibold">Status</h3>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1"><TestBadge test={test} />{test.at && <span className="text-[13px] text-muted-foreground">{test.status === "tested" ? "Last delivered" : "Last tried"} {fmtTime(test.at)}</span>}</div>
        {test.failure && <Failure failure={test.failure} />}
      </section>
      {isLoading && <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Counting…</p>}
      {error && <p className="flex items-center gap-2 text-destructive"><AlertTriangle className="size-4" /> Couldn't load stats. {(error as Error).message}</p>}
      {s && (
        <>
          <section className="flex flex-col gap-3">
            <h3 className="font-semibold">{kind === "domain" ? "Emails sent from it" : "Emails sent to it"}</h3>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Figure label="Delivered">{s.sent.toLocaleString()}</Figure>
              <Figure label="Failed">{s.failed.toLocaleString()}</Figure>
              <Figure label="Last 30 days">{s.sent_30d.toLocaleString()}</Figure>
              <Figure label="Last delivered">{s.last_sent_at ? <span className="text-base">{fmtTime(s.last_sent_at)}</span> : "Never"}</Figure>
            </div>
            {s.last_failure && (
              <div role="alert" className="flex flex-col gap-1 rounded-xl border border-destructive/40 px-4 py-3 text-[13px]">
                <span className="font-semibold text-destructive">Last failure · {fmtTime(s.last_failure.at)}</span>
                <span className="break-words">{s.last_failure.message || s.last_failure.code || "Cloudflare didn't say why."}</span>
                {s.last_failure.code && s.last_failure.message && <span className="font-mono text-xs text-muted-foreground">{s.last_failure.code}</span>}
              </div>
            )}
          </section>
          <section className="flex flex-col gap-2.5">
            <h3 className="font-semibold">Inboxes using it{s.inboxes.length > 0 && <span className="ml-2 font-normal text-muted-foreground">{s.inboxes.length}</span>}</h3>
            {s.inboxes.length === 0
              ? <p className="text-muted-foreground">{kind === "domain" ? "No inbox sends from this domain." : "No inbox forwards to this address."}</p>
              : (
                <ul className="divide-y rounded-xl border">
                  {s.inboxes.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3">
                      <div className="min-w-0">
                        <Link className="font-medium break-words underline-offset-2 hover:underline" to={`/inboxes/${i.id}?tab=relays`} onClick={onClose}>{i.name}</Link>
                        <div className="text-[13px] text-muted-foreground">{i.forwarding ? "Sending email copies" : "Email copies are off"}{i.last_at ? ` · last ${fmtTime(i.last_at)}` : ""}</div>
                      </div>
                      <div className="text-[13px] tabular-nums text-muted-foreground">{i.sent.toLocaleString()} delivered{i.failed > 0 && <span className="text-destructive"> · {i.failed.toLocaleString()} failed</span>}</div>
                    </li>
                  ))}
                </ul>
              )}
          </section>
          {kind === "domain" && <p className="text-[13px] text-muted-foreground">Counted through the inboxes that send from this domain as they are set up now.</p>}
        </>
      )}
      {link && <Button asChild variant="outline" className={cn(settingsButton, "self-start")}><a href={link.href} target="_blank" rel="noreferrer">{link.label} <ExternalLink /></a></Button>}
    </Drawer>
  );
}

const DNS_LABEL = { ready: "DNS ready", pending: "DNS records missing", unknown: "DNS couldn’t be checked" } as const;

/**
 * The domains email is sent from. On its own you write them down and we look at their DNS; with a linked account they are the
 * account's, and managed there. Either way a domain is pending until a test email from it has been delivered, and only then
 * can an inbox send from it. Whether the domain is yours is Cloudflare's to say, when the test goes out.
 */
export function SendingDomains() {
  const { data, isLoading, error } = useDomains();
  const { data: addressList } = useDestinations();
  const worker = data?.mode !== "oauth";
  const [name, setName] = useState("");
  const [del, setDel] = useState<SendingDomain | null>(null);
  const [testing, setTesting] = useState<SendingDomain | null>(null);
  const [stats, setStats] = useState<SendingDomain | null>(null);
  const add = useApiMutation((domain: string) => api<{ domain: SendingDomain }>("/cloudflare/domains", { method: "POST", body: { domain } }), [["domains"], ["instance"]]);
  const check = useApiMutation((domain: string) => api<{ domain: SendingDomain }>(`/cloudflare/domains/${encodeURIComponent(domain)}/check`, { method: "POST" }), [["domains"]]);
  const remove = useApiMutation((domain: string) => api(`/cloudflare/domains/${encodeURIComponent(domain)}`, { method: "DELETE" }), [["domains"], ["destinations"], ["instance"]]);
  const test = useApiMutation((v: { domain: string; email: string }) => api<{ tested: boolean; failure?: TestFailure }>(`/cloudflare/domains/${encodeURIComponent(v.domain)}/test`, { method: "POST", body: { email: v.email } }), [["domains"], ["destinations"]]);

  const domains = data?.domains ?? [];
  const known = (addressList?.addresses ?? []).slice().sort((a, b) => Number(b.test.status === "tested") - Number(a.test.status === "tested")).map((a) => a.email);
  return (
    <>
      <Panel>
        <Row>
          <About heading title="Domains" className="flex-[1_1_16rem]">
            {worker
              ? <>Domains your Cloudflare account has onboarded for Email Sending. Send a test from each one: an inbox can only use a domain once a test has been delivered. Cloudflare checks the domain is yours when it sends.</>
              : <>Every domain in your Cloudflare account. To add or remove one, do it in Cloudflare and it shows up here. Send a test from each one: if it isn’t set up for Email Sending yet, the test says so and links to where to do it.</>}
          </About>
          {worker && (
            <form className="flex flex-wrap gap-2 max-sm:w-full max-sm:flex-nowrap" onSubmit={async (e) => {
              e.preventDefault();
              try {
                const r = await add.mutateAsync(name.trim().toLowerCase());
                setName("");
                if (r.domain.dns?.state === "ready") toast.success(`${r.domain.name} added. Send a test next.`);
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
          <PanelTable className="max-sm:[&_tbody_th]:col-span-1 max-sm:[&_tbody_th]:self-center" head={[["Domain", "28%"], ["Status", "42%"], ["Stats", "10%"], ["", "20%"]]}>
            {domains.length === 0 && <tr><td colSpan={4} className="text-muted-foreground">{worker ? "No domains yet. Add the domain you send from." : "No domains found in this Cloudflare account."}</td></tr>}
            {domains.map((d) => {
              const missing = d.dns?.records.filter((r) => r.required && r.status !== "ok") ?? [];
              return (
                <tr key={d.name}>
                  <th scope="row" className="font-medium break-all">{d.name}</th>
                  <td data-label="Status">
                    <TestBadge test={d.test} />
                    {worker && d.dns && <span className="ml-2 text-[13px] text-muted-foreground">{DNS_LABEL[d.dns.state]}</span>}
                    {d.test.failure && <Failure failure={d.test.failure} />}
                    {worker && d.dns && d.dns.state !== "ready" && (
                      <details className="mt-1.5 text-[13px] text-muted-foreground">
                        <summary className="cursor-pointer">{d.dns.state === "unknown" ? "DNS couldn’t be asked" : `${missing.length} record${missing.length === 1 ? "" : "s"} to add`}</summary>
                        <ul className="mt-1.5 space-y-1.5 font-mono text-xs">
                          {missing.map((r) => <li key={r.record} className="break-all"><b>{r.record}</b> · TXT · {r.name}<br />{r.status === "wrong" ? <>found <i>{r.found}</i>, needs </> : null}{r.expected}</li>)}
                        </ul>
                        <p className="mt-1.5">Cloudflare adds these when you onboard the domain under Email Sending.</p>
                      </details>
                    )}
                  </td>
                  <td data-label="Stats"><Button variant="outline" className="h-11 rounded-[10px] px-3.5 font-semibold" onClick={() => setStats(d)}><BarChart3 /> Stats</Button></td>
                  <td className="max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-self-end">
                    <div className="flex gap-2">
                      <Button variant="outline" className="h-11 rounded-[10px] px-3.5 font-semibold" onClick={() => setTesting(d)}><Send /> Send test</Button>
                      {worker && <Button variant="outline" className="size-11 rounded-[10px]" aria-label={`Check ${d.name}'s DNS again`} disabled={check.isPending} onClick={async () => {
                        try { const r = await check.mutateAsync(d.name); toast[r.domain.dns?.state === "ready" ? "success" : "message"](r.domain.dns?.state === "ready" ? `${d.name}'s DNS is ready` : `${d.name} still has records to add`); } catch (e) { toast.error((e as Error).message); }
                      }}>{check.isPending && check.variables === d.name ? <Loader2 className="animate-spin" /> : <RefreshCw />}</Button>}
                      {worker && <Button variant="outline" className="size-11 rounded-[10px]" aria-label={`Remove ${d.name}`} onClick={() => setDel(d)}><X /></Button>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </PanelTable>
        )}
      </Panel>

      {stats && <StatsDrawer kind="domain" name={stats.name} test={domains.find((d) => d.name === stats.name)?.test ?? stats.test} onClose={() => setStats(null)} />}
      {testing && (
        <SendTest
          title={`Send a test from ${testing.name}`}
          text={`PostSink sends a short email from postsink@${testing.name}. If it is delivered, the domain and the address it went to are both tested.`}
          ask addresses={known} onClose={() => setTesting(null)}
          run={(email) => test.mutateAsync({ domain: testing.name, email })}
        />
      )}
      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {del?.name}?</AlertDialogTitle>
            <AlertDialogDescription>It leaves this list and has to be tested again if you add it back. Inboxes already sending from it keep their sender, and nothing changes in Cloudflare.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { if (del) { try { await remove.mutateAsync(del.name); toast.success("Domain removed"); } catch (e) { toast.error((e as Error).message); } setDel(null); } }}>Remove</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * The addresses email copies go to. Like a domain, an address is pending until a test email has been delivered to it. A linked
 * account's verified addresses are listed too, and need the same test.
 */
export function SendingAddresses() {
  const { data, isLoading, error, refetch } = useDestinations();
  const { data: domainList } = useDomains();
  const { data: instance } = useInstanceSoon();
  const linked = instance?.instance.cloudflare.mode === "oauth";
  const [email, setEmail] = useState("");
  const [del, setDel] = useState<DestinationAddress | null>(null);
  const [testing, setTesting] = useState<DestinationAddress | null>(null);
  const [stats, setStats] = useState<DestinationAddress | null>(null);
  const add = useApiMutation((e: string) => api("/cloudflare/destinations", { method: "POST", body: { email: e } }), [["destinations"]]);
  const remove = useApiMutation((id: string) => api(`/cloudflare/destinations/${encodeURIComponent(id)}`, { method: "DELETE" }), [["destinations"]]);
  const test = useApiMutation((id: string) => api<{ tested: boolean; failure?: TestFailure }>(`/cloudflare/destinations/${encodeURIComponent(id)}/test`, { method: "POST" }), [["destinations"], ["domains"]]);
  const fromDomain = domainList?.domains.find((d) => d.test.status === "tested")?.name;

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
            Send a test to each one: an inbox can only send to an address once a test has been delivered. On Workers Free, Cloudflare only delivers to addresses verified in its dashboard.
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
          <PanelTable className="max-sm:[&_tbody_th]:col-span-1 max-sm:[&_tbody_th]:self-center" head={[["Address", "30%"], ["Status", "40%"], ["Stats", "10%"], ["", "20%"]]}>
            {data.addresses.length === 0 && <tr><td colSpan={4} className="text-muted-foreground">No addresses yet.</td></tr>}
            {data.addresses.map((a) => (
              <tr key={a.id}>
                <th scope="row" className="font-medium break-all">{a.email}</th>
                <td data-label="Status">
                  <TestBadge test={a.test} />
                  {a.source === "cloudflare" && a.test.status !== "tested" && <span className="ml-2 text-[13px] text-muted-foreground">{a.verified ? "Verified in Cloudflare" : "Waiting for verification"}</span>}
                  {a.test.failure && <Failure failure={a.test.failure} />}
                </td>
                <td data-label="Stats"><Button variant="outline" className="h-11 rounded-[10px] px-3.5 font-semibold" onClick={() => setStats(a)}><BarChart3 /> Stats</Button></td>
                <td className="max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-self-end">
                  <div className="flex gap-2">
                    <Button variant="outline" className="h-11 rounded-[10px] px-3.5 font-semibold" disabled={!fromDomain} title={fromDomain ? undefined : "Send a test from a domain first"} onClick={() => setTesting(a)}><Send /> Send test</Button>
                    {a.source === "added" && <Button variant="outline" className="size-11 rounded-[10px]" aria-label={`Remove ${a.email}`} onClick={() => setDel(a)}><X /></Button>}
                  </div>
                </td>
              </tr>
            ))}
          </PanelTable>
        )}
        {data && data.addresses.length > 0 && !fromDomain && <Row className="text-[13px] text-muted-foreground">An address is tested from a domain that already works. Send a test from a domain above first, to one of these addresses.</Row>}
      </Panel>

      {stats && <StatsDrawer kind="email" name={stats.email} test={data?.addresses.find((x) => x.id === stats.id)?.test ?? stats.test} onClose={() => setStats(null)} />}
      {testing && (
        <SendTest
          title={`Send a test to ${testing.email}`}
          text={`PostSink sends a short email from postsink@${fromDomain} to ${testing.email}. If it is delivered, the address is tested.`}
          ask={false} addresses={[]} onClose={() => setTesting(null)}
          run={() => test.mutateAsync(testing.id)}
        />
      )}
      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {del?.email}?</AlertDialogTitle>
            <AlertDialogDescription>
              It leaves this list and has to be tested again if you add it back. Inboxes already forwarding to it keep doing so, and nothing changes in Cloudflare.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={async () => { if (del) { try { await remove.mutateAsync(del.id); toast.success("Address removed"); } catch (e) { toast.error((e as Error).message); } setDel(null); } }}>Remove</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
