import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, CheckCircle2, ExternalLink, Globe, Loader2, MailCheck, Unplug } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError, useApiMutation, useDestinations, useDomains, useInstanceSoon } from "@/lib/api";
import { TOKEN_PERMISSIONS, tokenLink } from "@/lib/cloudflare-link";
import { cn } from "@/lib/utils";

/** Cloudflare tokens are at least this long, so the check starts by itself once a whole token has been pasted. */
const TOKEN_LENGTH = 40;
/** Every row below is a real request. This only keeps a very fast answer on screen long enough to read. */
const MIN_ROW_MS = 450;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function timed<T>(call: Promise<T>): Promise<T> {
  const start = Date.now();
  try {
    return await call;
  } finally {
    const left = MIN_ROW_MS - (Date.now() - start);
    if (left > 0) await sleep(left);
  }
}

type RowId = "check" | "save" | "domains" | "addresses";
type Status = "pending" | "active" | "done" | "error";
const ROWS: { id: RowId; active: string; done: string }[] = [
  { id: "check", active: "Checking your token", done: "Token accepted" },
  { id: "save", active: "Saving it securely", done: "Saved and encrypted" },
  { id: "domains", active: "Getting your domains", done: "Domains found" },
  { id: "addresses", active: "Getting your verified addresses", done: "Addresses found" },
];
const ORDER: RowId[] = ["check", "save", "domains", "addresses"];
const idle = (): Record<RowId, { status: Status; detail?: ReactNode }> => ({ check: { status: "pending" }, save: { status: "pending" }, domains: { status: "pending" }, addresses: { status: "pending" } });

interface Failure { row: RowId; message: string; field?: string; accounts?: { id: string; name: string | null }[] }

function Chips({ items, max = 4 }: { items: string[]; max?: number }) {
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {items.slice(0, max).map((x) => <span key={x} className="rounded-md border bg-muted px-2 py-0.5 text-xs font-medium">{x}</span>)}
      {items.length > max && <span className="px-1 py-0.5 text-xs text-muted-foreground">+{items.length - max} more</span>}
    </div>
  );
}

function RowIcon({ status }: { status: Status }) {
  if (status === "active") return <Loader2 className="size-5 shrink-0 animate-spin text-primary" />;
  if (status === "done") return <CheckCircle2 className="size-5 animate-in zoom-in-50 text-emerald-500 duration-300" />;
  if (status === "error") return <AlertTriangle className="size-5 animate-in zoom-in-50 text-destructive duration-300" />;
  return <span className="block size-5 shrink-0 rounded-full border-2 border-muted-foreground/25" />;
}

/** Shown only when a pasted token lacks a permission; `flag` marks the missing one. */
function Permissions({ flag }: { flag?: "zone" | "routing" }) {
  const rows = [
    { id: "routing", label: "Account · Email Routing Addresses · Edit", where: "Your account" },
    { id: "zone", label: "Zone · Zone · Read", where: "All zones" },
  ] as const;
  return (
    <div className="space-y-2">
      {rows.map((r) => (
        <div key={r.id} className={cn("flex items-center justify-between gap-3 rounded-lg border bg-background p-3 text-sm", flag === r.id && "border-destructive")}>
          <span className="font-medium">{r.label}</span>
          <span className="text-xs text-muted-foreground">{r.where}{flag === r.id && <b className="ml-2 text-destructive">add this</b>}</span>
        </div>
      ))}
    </div>
  );
}

/** "Connected", and to which account, once Cloudflare has said. */
export function ConnectedAs({ name, checking }: { name: string | null | undefined; checking: boolean }) {
  return (
    <div className="flex items-center gap-2 text-sm">
      <CheckCircle2 className="size-5 text-emerald-500" /><span className="font-medium">Connected</span>
      {name ? <span className="text-muted-foreground">· {name}</span> : checking && <span className="flex items-center gap-1.5 text-muted-foreground">· <Loader2 className="size-3.5 animate-spin" /> Getting your account…</span>}
    </div>
  );
}

/** One thing being fetched from Cloudflare: it says what, until it has arrived or failed. */
function Lookup({ icon: Icon, title, loading, getting, error, children }: { icon: typeof Globe; title: string; loading: boolean; getting: string; error: Error | null; children: ReactNode }) {
  return (
    <li className="flex gap-4 rounded-xl border p-4">
      {loading ? <Loader2 className="mt-0.5 size-5 shrink-0 animate-spin text-primary" /> : <Icon className={cn("mt-0.5 size-5 shrink-0", error ? "text-destructive" : "text-primary")} />}
      <div className="min-w-0 flex-1"><div className="font-medium">{title}</div>
        {loading ? <div className="text-sm text-muted-foreground">{getting}</div> : error ? <div className="text-sm text-destructive">{error.message}</div> : children}
      </div>
    </li>
  );
}

/** What the connected token can see. Mounted only on the "connected" view so the connect flow itself makes no extra requests. */
export function ConnectedSummary() {
  const domains = useDomains();
  const addresses = useDestinations();
  const verified = (addresses.data?.addresses ?? []).filter((a) => a.verified).map((a) => a.email);
  return (
    <ul className="space-y-3">
      <Lookup icon={Globe} title="Domains" loading={domains.isLoading} getting="Getting your domains…" error={domains.error}>
        <div className="text-sm text-muted-foreground">{domains.data?.zones.length ?? 0} found</div><Chips items={domains.data?.zones ?? []} max={6} />
      </Lookup>
      <Lookup icon={MailCheck} title="Verified addresses" loading={addresses.isLoading} getting="Getting your verified addresses…" error={addresses.error}>
        <div className="text-sm text-muted-foreground">{verified.length ? `${verified.length} verified` : "None yet. You'll add addresses when you set up an inbox's email copies."}</div><Chips items={verified} max={6} />
      </Lookup>
    </ul>
  );
}

/**
 * Connect (or reconnect) the Cloudflare account. Click "Create token" and Cloudflare opens in a new tab; the token box is
 * already here when you come back (with the link again, in case the tab was closed). Paste the token and the check runs by
 * itself. With `returnTo`, a successful connection sends you straight back to the page that asked for it.
 */
export function CloudflareConnect({ returnTo }: { returnTo: string | null }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: instance, checking } = useInstanceSoon();
  const cf = instance?.instance.cloudflare;

  const [phase, setPhase] = useState<"auto" | "flow">("auto");
  const [opened, setOpened] = useState(false);
  const [token, setToken] = useState("");
  const [rows, setRows] = useState(idle);
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [finished, setFinished] = useState(false);
  const accountId = useRef<string | undefined>(undefined);
  const secret = useRef("");
  const runId = useRef(0);
  useEffect(() => () => { runId.current = -1; }, []);

  const disconnect = useApiMutation(() => api("/cloudflare/token", { method: "DELETE" }), [["instance"], ["destinations"], ["domains"]]);
  const goBack = () => returnTo && navigate(returnTo);

  const run = async (from: RowId, chosenAccount?: string) => {
    const id = ++runId.current;
    const live = () => runId.current === id;
    const mark = (row: RowId, status: Status, detail?: ReactNode) => live() && setRows((r) => ({ ...r, [row]: { status, detail } }));
    const fail = (row: RowId, e: unknown) => {
      const ae = e as ApiError;
      mark(row, "error");
      if (live()) { setFailure({ row, message: ae?.message || "Something went wrong. Try again.", field: ae?.field, accounts: ae?.data?.accounts }); setRunning(false); }
    };
    setPhase("flow"); // from here on show the checklist, even after the saved token makes the instance say "connected"
    setRunning(true);
    setFailure(null);
    setFinished(false);
    setRows((r) => {
      const next = { ...r };
      for (const row of ORDER.slice(ORDER.indexOf(from))) next[row] = { status: "pending" };
      return next;
    });
    if (chosenAccount) accountId.current = chosenAccount;

    if (from === "check") {
      mark("check", "active");
      try {
        const r = await timed(api<{ account: { id: string; name: string | null } }>("/cloudflare/token/check", { method: "POST", body: { token: secret.current, account_id: accountId.current } }));
        accountId.current = r.account.id;
        mark("check", "done", r.account.name ? `Account: ${r.account.name}` : undefined);
      } catch (e) { return fail("check", e); }
      from = "save";
    }
    if (from === "save") {
      mark("save", "active");
      try {
        await timed(api("/cloudflare/token", { method: "PUT", body: { token: secret.current, account_id: accountId.current } }));
        secret.current = ""; // the token now lives only in the encrypted store
        if (live()) setToken("");
        mark("save", "done", "In your own database");
      } catch (e) { return fail("save", e); }
      from = "domains";
    }
    if (from === "domains") {
      mark("domains", "active");
      try {
        const d = await timed(api<{ zones: string[]; configured: boolean }>("/cloudflare/domains"));
        if (!d.configured) throw new ApiError(400, "not_connected", "Cloudflare didn't answer with the saved token. Try again.");
        mark("domains", "done", <><span>{d.zones.length} {d.zones.length === 1 ? "domain" : "domains"} found</span><Chips items={d.zones} /></>);
      } catch (e) { return fail("domains", e); }
      from = "addresses";
    }
    mark("addresses", "active");
    try {
      const i = await timed(api<{ addresses: { email: string; verified: boolean }[] }>("/cloudflare/destinations"));
      const verified = i.addresses.filter((a) => a.verified).map((a) => a.email);
      mark("addresses", "done", verified.length ? <><span>{verified.length} verified {verified.length === 1 ? "address" : "addresses"}</span><Chips items={verified} /></> : "None yet. You'll add them with an inbox's email copies.");
    } catch (e) { return fail("addresses", e); }
    if (!live()) return;
    setRunning(false);
    setFinished(true);
    await Promise.all(["instance", "domains", "destinations"].map((k) => qc.invalidateQueries({ queryKey: [k] })));
  };

  const start = (value: string) => {
    const t = value.trim();
    if (running || t.length < TOKEN_LENGTH) return;
    secret.current = t;
    accountId.current = undefined;
    void run("check");
  };

  // Typing or pasting a whole token starts the check. A pause lets someone finish typing; a paste is immediate (see onPaste).
  useEffect(() => {
    if (running || finished || failure) return;
    const t = token.trim();
    if (t.length < TOKEN_LENGTH) return;
    const timer = setTimeout(() => start(t), 700);
    return () => clearTimeout(timer);
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  // Connected from a page that asked for it: show the result for a moment, then go back there.
  useEffect(() => {
    if (!finished || !returnTo) return;
    const timer = setTimeout(() => navigate(returnTo), 1800);
    return () => clearTimeout(timer);
  }, [finished, returnTo, navigate]);

  const tryAnother = () => { runId.current++; setFailure(null); setFinished(false); setRunning(false); setRows(idle()); setToken(""); };
  const flag = failure?.field === "zone" || failure?.field === "routing" ? failure.field : undefined;
  const showChecklist = running || finished || !!failure;

  // ---- already connected --------------------------------------------------------------------
  if (phase === "auto" && cf?.token_configured) {
    return (
      <div className="space-y-5">
        <ConnectedAs name={cf.account_name} checking={checking} />
        <ConnectedSummary />
        <div className="flex flex-wrap gap-2">
          {returnTo && <Button onClick={goBack}>Continue <ArrowRight /></Button>}
          <Button variant="outline" onClick={() => { setPhase("flow"); setOpened(true); }}>Use a different token</Button>
          {cf.token_source === "dashboard" && (
            <Button variant="outline" disabled={disconnect.isPending} onClick={async () => { try { await disconnect.mutateAsync(undefined as never); toast.success("Disconnected"); } catch (e) { toast.error((e as Error).message); } }}>
              {disconnect.isPending ? <Loader2 className="animate-spin" /> : <Unplug />} Disconnect
            </Button>
          )}
        </div>
        {cf.token_source === "env" && <p className="text-xs text-muted-foreground">This token comes from the <code>CF_API_TOKEN</code> Worker secret, so it can only be changed there.</p>}
      </div>
    );
  }

  // ---- connect --------------------------------------------------------------------------------
  return (
    <div className="space-y-5">
      {cf?.token_unreadable && !showChecklist && <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">The saved token can't be read any more. Create a new one.</div>}

      {!showChecklist && (
        <>
          <ol className="space-y-2 text-sm">
            {["Click Create token. Cloudflare opens in a new tab with the permissions already filled in.", "On Cloudflare click Continue to summary, then Create Token.", "Copy the token it shows and paste it here."].map((t, i) => (
              <li key={t} className="flex items-start gap-3"><span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">{i + 1}</span><span className="pt-0.5">{t}</span></li>
            ))}
          </ol>

          {!opened ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild size="lg"><a href={tokenLink()} target="_blank" rel="noreferrer" onClick={() => setOpened(true)}>Create token on Cloudflare <ExternalLink /></a></Button>
              <button type="button" className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground" onClick={() => setOpened(true)}>I already have a token</button>
            </div>
          ) : (
            <div className="space-y-2 animate-in fade-in-0 slide-in-from-bottom-1 duration-300">
              <label htmlFor="cf-token" className="text-sm font-medium">Paste your token</label>
              <Input id="cf-token" type="password" autoFocus autoComplete="off" spellCheck={false} placeholder="Paste it here, we check it as soon as it's whole" className="h-11 font-mono"
                value={token} onChange={(e) => setToken(e.target.value)}
                onPaste={(e) => { const t = e.clipboardData.getData("text").trim(); if (t.length >= TOKEN_LENGTH) { e.preventDefault(); setToken(t); start(t); } }}
                onKeyDown={(e) => { if (e.key === "Enter") start(token); }} />
              <p className="text-sm text-muted-foreground">
                Closed the Cloudflare tab?{" "}
                <a className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4" href={tokenLink()} target="_blank" rel="noreferrer">Create token <ExternalLink className="size-3" /></a>
              </p>
              <p className="text-xs text-muted-foreground">Your token is stored encrypted and never shown again. It permits: {TOKEN_PERMISSIONS.map((p) => p.label.toLowerCase()).join("; ")}.</p>
            </div>
          )}
        </>
      )}

      {showChecklist && (
        <>
          <ul className="space-y-3">
            {ROWS.map((r) => {
              const row = rows[r.id];
              return (
                <li key={r.id} data-row={r.id} data-status={row.status} className={cn("flex gap-4 rounded-xl border p-4 transition-colors duration-300", row.status === "active" && "border-primary/50 bg-primary/5", row.status === "error" && "border-destructive/50 bg-destructive/5")}>
                  <span className="shrink-0 pt-0.5"><RowIcon status={row.status} /></span>
                  <div className="min-w-0 flex-1">
                    <div className={cn("font-medium", row.status === "pending" && "text-muted-foreground")}>{row.status === "done" ? r.done : r.active}</div>
                    {row.detail && <div className="mt-0.5 text-sm text-muted-foreground">{row.detail}</div>}
                    {row.status === "error" && failure?.row === r.id && <div className="mt-1 text-sm text-destructive">{failure.message}</div>}
                  </div>
                </li>
              );
            })}
          </ul>

          {failure?.accounts && (
            <div className="space-y-3 rounded-xl border p-4">
              <div className="font-medium">{failure.message}</div>
              <div className="grid gap-2">{failure.accounts.map((a) => <Button key={a.id} variant="outline" size="lg" className="justify-start" onClick={() => void run("check", a.id)}>{a.name ?? a.id}</Button>)}</div>
            </div>
          )}
          {flag && (
            <div className="space-y-3">
              <div className="text-sm font-medium">The token needs this permission</div>
              <Permissions flag={flag} />
              <p className="text-sm text-muted-foreground">Open the token in Cloudflare (API Tokens, then Edit), add it, and paste the token again.</p>
            </div>
          )}

          {finished && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/5 p-4">
              <CheckCircle2 className="size-5 text-emerald-500" />
              <div className="min-w-0 flex-1 font-medium">{returnTo ? "Connected. Taking you back…" : "Connected."}</div>
              {returnTo && <Button size="sm" onClick={goBack}>Go now <ArrowRight /></Button>}
            </div>
          )}
          {failure && !failure.accounts && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={tryAnother}>Paste a different token</Button>
              {failure.row !== "check" && !flag && <Button onClick={() => void run(failure.row)}>Try again</Button>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
