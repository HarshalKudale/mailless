import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { About, ConnectorHead, Panel, Row, settingsButton, settingsField } from "@/components/settings-panel";
import { api, ApiError, useApiMutation, useInstanceSoon, useResendDomains } from "@/lib/api";
import { cn } from "@/lib/utils";

const KEYS_PAGE = "https://resend.com/api-keys";
/** Resend keys are "re_" plus about thirty characters, so the check starts by itself once that much is pasted. */
const looksWhole = (k: string) => k.startsWith("re_") && k.length >= 30;

function SendingDomains() {
  const { data, isLoading, error } = useResendDomains();
  const list = data?.domains ?? [];
  const note = isLoading ? "Loading…"
    : error ? <span className="text-destructive">{(error as Error).message}</span>
    : !data?.domains_readable ? "This key can only send email, so MailLess can't list your domains. You'll type the sender domain when you set up an inbox."
    : list.length === 0 ? <>No domains yet. Add and verify one in <a className="underline underline-offset-4" href="https://resend.com/domains" target="_blank" rel="noreferrer">Resend</a>.</>
    : "You can only send from verified ones.";
  return (
    <Row>
      <About title="Sending domains" className="flex-[1_1_14rem]">{note}</About>
      {list.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {list.map((d) => <code key={d.name} className={cn("rounded-lg border px-2.5 py-1 font-mono text-[12.5px]", !d.verified && "border-dashed text-muted-foreground")}>{d.name}{!d.verified && ", not verified"}</code>)}
        </div>
      )}
    </Row>
  );
}

function Step({ n, title, text, children }: { n: number; title: ReactNode; text?: string; children?: ReactNode }) {
  return (
    <Row className="justify-start">
      <span aria-hidden className="grid size-[30px] shrink-0 place-items-center rounded-full bg-foreground font-bold text-card">{n}</span>
      <div className="flex-[1_1_9rem]"><div className="font-semibold">{title}</div>{text && <div className="text-muted-foreground">{text}</div>}</div>
      {children}
    </Row>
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
  const fromEnv = instance?.instance.resend.source === "env";
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useRef(0);
  const disconnect = useApiMutation(() => api("/resend/key", { method: "DELETE" }), [["instance"], ["resend-domains"]]);

  const submit = async (value: string) => {
    const k = value.trim();
    if (busy || !k) return;
    const id = ++run.current;
    setBusy(true); setError(null);
    try {
      await api("/resend/key", { method: "PUT", body: { key: k } });
      if (run.current !== id) return;
      setKey(""); setDone(!!returnTo);
      await Promise.all(["instance", "resend-domains"].map((x) => qc.invalidateQueries({ queryKey: [x] })));
      setReplacing(false);
      if (!returnTo) toast.success("Connected");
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

  const showConnected = done || (connected && !replacing);
  return (
    <>
      <Panel>
        <ConnectorHead mark="Re" name="Resend" connected={showConnected || connected} status={done ? (returnTo ? "Connected. Taking you back…" : "Connected") : connected ? "Connected" : "Not connected"}>
          {showConnected && (
            <>
              {returnTo && <Button className={settingsButton} onClick={() => navigate(returnTo)}>Continue <ArrowRight /></Button>}
              {!fromEnv && <Button variant="outline" className={settingsButton} onClick={() => { setDone(false); setReplacing(true); }}>Use a different key</Button>}
              {!fromEnv && (
                <Button variant="outline" className={settingsButton} disabled={disconnect.isPending} onClick={async () => { try { await disconnect.mutateAsync(undefined as never); setDone(false); toast.success("Disconnected"); } catch (e) { toast.error((e as Error).message); } }}>
                  {disconnect.isPending && <Loader2 className="animate-spin" />} Disconnect
                </Button>
              )}
            </>
          )}
          {!showConnected && connected && <Button variant="outline" className={settingsButton} onClick={() => { run.current++; setReplacing(false); setBusy(false); setError(null); setKey(""); }}>Cancel</Button>}
        </ConnectorHead>

        {showConnected ? (
          <>
            <SendingDomains />
            {fromEnv && <Row className="bg-muted/60 text-muted-foreground"><p>This key comes from the <code className="font-mono text-[13px]">RESEND_API_KEY</code> Worker secret, so it can only be changed there.</p></Row>}
          </>
        ) : (
          <>
            {instance?.instance.resend.unreadable && <Row className="bg-amber-500/10"><p>The saved key can't be read any more. Create a new one.</p></Row>}
            <Step n={1} title="Create an API key" text="Resend opens in a new tab.">
              <Button asChild variant="outline" className={settingsButton}><a href={KEYS_PAGE} target="_blank" rel="noreferrer">Create API key on Resend <ExternalLink /></a></Button>
            </Step>
            <Step n={2} title="Choose its access" text="Full access lets MailLess list your domains. Sending access works too." />
            <form onSubmit={(e) => { e.preventDefault(); void submit(key); }}>
              <Step n={3} title={<label htmlFor="resend-key">Paste it here</label>}>
                <Input id="resend-key" type="password" required autoComplete="off" spellCheck={false} placeholder="re_…" aria-invalid={!!error} className={cn(settingsField, "flex-[3_1_16rem] font-mono")}
                  value={key} disabled={busy} onChange={(e) => { setKey(e.target.value); setError(null); }}
                  onPaste={(e) => { const t = e.clipboardData.getData("text").trim(); if (looksWhole(t)) { e.preventDefault(); setKey(t); void submit(t); } }} />
                <Button type="submit" className={settingsButton} disabled={busy}>{busy && <Loader2 className="animate-spin" />} Connect</Button>
                {error && <p role="alert" className="flex w-full items-center gap-1.5 text-destructive"><AlertTriangle className="size-4 shrink-0" />{error}</p>}
              </Step>
            </form>
            <Row className="bg-muted/60 text-muted-foreground"><p>Your key is stored encrypted and never shown again.</p></Row>
          </>
        )}
      </Panel>
      <Panel>
        <Row>
          <About title="When to use Resend">It sends to any address from a domain you've verified with them, so there are no addresses to confirm one by one. Each inbox chooses which connector sends its copies.</About>
        </Row>
      </Panel>
    </>
  );
}
