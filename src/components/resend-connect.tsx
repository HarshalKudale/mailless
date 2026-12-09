import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, CheckCircle2, ExternalLink, Globe, Loader2, Unplug } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError, useApiMutation, useInstanceSoon, useResendDomains } from "@/lib/api";
import type { ResendDomain } from "@shared/types";

const KEYS_PAGE = "https://resend.com/api-keys";
/** Resend keys are "re_" plus about thirty characters, so the check starts by itself once that much is pasted. */
const looksWhole = (k: string) => k.startsWith("re_") && k.length >= 30;

function Domains({ list, readable }: { list: ResendDomain[]; readable: boolean }) {
  if (!readable) return <p className="text-sm text-muted-foreground">This key can only send email, so MailLess can't list your domains. You'll type the sender domain when you set up an inbox, which works fine.</p>;
  if (list.length === 0) return <p className="text-sm text-muted-foreground">No domains yet. Add and verify one in <a className="underline underline-offset-4" href="https://resend.com/domains" target="_blank" rel="noreferrer">Resend</a>; you can only send from verified domains.</p>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {list.map((d) => <span key={d.name} className="rounded-md border bg-muted px-2 py-0.5 text-xs font-medium">{d.name}{!d.verified && <span className="ml-1 text-amber-600 dark:text-amber-400">not verified</span>}</span>)}
    </div>
  );
}

function Connected({ returnTo, onChange }: { returnTo: string | null; onChange: () => void }) {
  const navigate = useNavigate();
  const { data: instance } = useInstanceSoon();
  const domains = useResendDomains();
  const disconnect = useApiMutation(() => api("/resend/key", { method: "DELETE" }), [["instance"], ["resend-domains"]]);
  const fromEnv = instance?.instance.resend.source === "env";
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-sm"><CheckCircle2 className="size-5 text-emerald-500" /><span className="font-medium">Connected</span></div>
      <div className="flex gap-4 rounded-xl border p-4">
        <Globe className="mt-0.5 size-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1 space-y-2"><div className="font-medium">Sending domains</div>
          {domains.isLoading ? <div className="text-sm text-muted-foreground">Loading…</div>
            : domains.error ? <div className="text-sm text-destructive">{(domains.error as Error).message}</div>
            : <Domains list={domains.data?.domains ?? []} readable={!!domains.data?.domains_readable} />}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {returnTo && <Button onClick={() => navigate(returnTo)}>Continue <ArrowRight /></Button>}
        {!fromEnv && <Button variant="outline" onClick={onChange}>Use a different key</Button>}
        {!fromEnv && (
          <Button variant="outline" disabled={disconnect.isPending} onClick={async () => { try { await disconnect.mutateAsync(undefined as never); toast.success("Disconnected"); } catch (e) { toast.error((e as Error).message); } }}>
            {disconnect.isPending ? <Loader2 className="animate-spin" /> : <Unplug />} Disconnect
          </Button>
        )}
      </div>
      {fromEnv && <p className="text-xs text-muted-foreground">This key comes from the <code>RESEND_API_KEY</code> Worker secret, so it can only be changed there.</p>}
    </div>
  );
}

/**
 * Connect Resend: click "Create API key" (Resend opens in a new tab), paste the key, and it's checked by itself. With `returnTo`,
 * a working key sends you straight back to the page that asked for it.
 */
export function ResendConnect({ returnTo }: { returnTo: string | null }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: instance } = useInstanceSoon();
  const connected = !!instance?.instance.resend.configured;
  const [replacing, setReplacing] = useState(false);
  const [opened, setOpened] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useRef(0);

  const submit = async (value: string) => {
    const k = value.trim();
    if (busy || !k) return;
    const id = ++run.current;
    setBusy(true); setError(null);
    try {
      await api("/resend/key", { method: "PUT", body: { key: k } });
      if (run.current !== id) return;
      setKey(""); setDone(true);
      await Promise.all(["instance", "resend-domains"].map((x) => qc.invalidateQueries({ queryKey: [x] })));
    } catch (e) {
      if (run.current === id) setError(e instanceof ApiError ? e.message : (e as Error).message);
    } finally { if (run.current === id) setBusy(false); }
  };

  useEffect(() => {
    if (busy || done || error || !looksWhole(key.trim())) return;
    const t = setTimeout(() => void submit(key), 700);
    return () => clearTimeout(t);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!done || !returnTo) return;
    const t = setTimeout(() => navigate(returnTo), 1800);
    return () => clearTimeout(t);
  }, [done, returnTo, navigate]);

  if (done) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/5 p-4">
        <CheckCircle2 className="size-5 text-emerald-500" />
        <div className="min-w-0 flex-1 font-medium">{returnTo ? "Connected. Taking you back…" : "Connected."}</div>
        {returnTo && <Button size="sm" onClick={() => navigate(returnTo)}>Go now <ArrowRight /></Button>}
      </div>
    );
  }
  if (connected && !replacing) return <Connected returnTo={returnTo} onChange={() => { setReplacing(true); setOpened(true); }} />;

  return (
    <div className="space-y-5">
      {instance?.instance.resend.unreadable && <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">The saved key can't be read any more. Create a new one.</div>}
      <ol className="space-y-2 text-sm">
        {["Click Create API key. Resend opens in a new tab.", "Name it, choose Full access (so MailLess can list your domains) or Sending access, and create it.", "Copy the key and paste it here."].map((t, i) => (
          <li key={t} className="flex items-start gap-3"><span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">{i + 1}</span><span className="pt-0.5">{t}</span></li>
        ))}
      </ol>
      {!opened ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild size="lg"><a href={KEYS_PAGE} target="_blank" rel="noreferrer" onClick={() => setOpened(true)}>Create API key on Resend <ExternalLink /></a></Button>
          <button type="button" className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground" onClick={() => setOpened(true)}>I already have a key</button>
        </div>
      ) : (
        <div className="space-y-2 animate-in fade-in-0 slide-in-from-bottom-1 duration-300">
          <label htmlFor="resend-key" className="text-sm font-medium">Paste your API key</label>
          <div className="relative">
            <Input id="resend-key" type="password" autoFocus autoComplete="off" spellCheck={false} placeholder="re_…" className="h-11 font-mono" aria-invalid={!!error}
              value={key} disabled={busy} onChange={(e) => { setKey(e.target.value); setError(null); }}
              onPaste={(e) => { const t = e.clipboardData.getData("text").trim(); if (looksWhole(t)) { e.preventDefault(); setKey(t); void submit(t); } }}
              onKeyDown={(e) => { if (e.key === "Enter") void submit(key); }} />
            {busy && <Loader2 className="absolute right-3 top-3 size-5 animate-spin text-primary" />}
          </div>
          {error && <p className="flex items-center gap-1.5 text-sm text-destructive"><AlertTriangle className="size-4" />{error}</p>}
          <p className="text-sm text-muted-foreground">
            Closed the Resend tab? <a className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4" href={KEYS_PAGE} target="_blank" rel="noreferrer">Create API key <ExternalLink className="size-3" /></a>
          </p>
          <p className="text-xs text-muted-foreground">Your key is stored encrypted and never shown again.</p>
        </div>
      )}
    </div>
  );
}
