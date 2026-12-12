import { useState } from "react";
import { ArrowRight, Check, ExternalLink, Minus, Reply, X } from "lucide-react";
import { DataTree } from "@/components/data-tree";
import { cn } from "@/lib/utils";
import { BODY_FIELD, displaySubject, listTime, senderOf } from "@/lib/message";
import { githubView, scalarFacts, sourceOf, toData, type GithubSummary, type GithubView, type Source } from "@shared/message-view";
import type { MessageRecord } from "@shared/types";

const CARD = "rounded-[14px] border bg-card shadow-card";

const Prose = ({ children, className }: { children: string; className?: string }) => <div className={cn("text-[15px] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]", className)}>{children}</div>;

/** Names and values in a card, in the order they were sent. `wide` puts them in two columns when the reader has room. */
function Pairs({ rows, title, wide }: { rows: [string, string][]; title?: string; wide?: boolean }) {
  return (
    <section className={cn(CARD, "p-[18px] text-sm")} aria-label={title}>
      {title && <h3 className="mb-3 text-xs font-semibold text-muted-foreground">{title}</h3>}
      <dl className={cn("grid gap-x-7 gap-y-3", wide && "@min-[720px]:grid-cols-2")}>
        {rows.map(([k, v], i) => (
          <div key={`${k}-${i}`} className={cn("grid gap-1 sm:grid-cols-[96px_1fr] sm:gap-4", wide && "@min-[720px]:grid-cols-1 @min-[720px]:gap-1")}>
            <dt className="break-words text-muted-foreground">{k}</dt><dd className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** A short list of facts, label beside value, for the top of the page on a phone or the side column on a wide screen. */
export function Facts({ rows, title }: { rows: [string, string][]; title: string }) {
  return (
    <section className={cn(CARD, "px-[18px] py-4 text-sm")} aria-label={title}>
      <h3 className="mb-2.5 text-xs font-semibold text-muted-foreground">{title}</h3>
      <dl className="grid gap-2.5">
        {rows.map(([k, v], i) => (
          <div key={`${k}-${i}`} className="grid grid-cols-[88px_minmax(0,1fr)] gap-3"><dt className="text-muted-foreground">{k}</dt><dd className="min-w-0 break-words [overflow-wrap:anywhere]">{v}</dd></div>
        ))}
      </dl>
    </section>
  );
}

export interface MessageAction { label: string; href: string; external: boolean }

/** How the page lays out one message: what goes in the facts card, whether it comes first on a phone, and the main action. */
export interface MessageLayout {
  source: Source;
  github: GithubView | null;
  facts: [string, string][];
  factsTitle: string;
  /** On a phone, facts come before the content (an event: which repository, which event). A form's sender facts come after. */
  factsFirst: boolean;
  action: MessageAction | null;
}

export function layoutOf(m: MessageRecord): MessageLayout {
  const source = sourceOf(m);
  // Nothing in Spam is made clickable.
  const links = m.status === "received";
  // Only the validated reply-to address (the server checks it's a plain email), never the raw form field: a value like "a@b.c?cc=x" must not be able to pre-fill a draft.
  const reply = m.reply_to && links ? { label: "Reply by email", href: `mailto:${encodeURIComponent(m.reply_to)}?subject=${encodeURIComponent(`Re: ${displaySubject(m)}`)}`, external: false } : null;
  if (source === "github") {
    const github = githubView(m);
    return { source, github, facts: github.facts, factsTitle: "At a glance", factsFirst: true, action: links && github.url ? { label: "Open on GitHub", href: github.url, external: true } : reply };
  }
  if (source === "data") {
    const data = toData(m.payload, m.content_type);
    const facts = data.some(([, v]) => v && typeof v === "object") ? scalarFacts(data.filter(([k]) => !BODY_FIELD.test(k))) : [];
    return { source, github: null, facts, factsTitle: "At a glance", factsFirst: true, action: reply };
  }
  const facts: [string, string][] = source === "form" ? ([["Website", m.origin ?? ""], ["Country", m.country ?? ""], ["Visitor", m.visitor_hash ?? ""]] as [string, string][]).filter(([, v]) => v) : [];
  return { source, github: null, facts, factsTitle: "Sender", factsFirst: false, action: reply };
}

/** The main action, as a link styled as a button. `inline` is the full-width one under the facts on a phone. */
export function ActionButton({ action, inline }: { action: MessageAction; inline?: boolean }) {
  const Icon = action.external ? ExternalLink : Reply;
  return (
    <a href={action.href} {...(action.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className={cn("inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-[10px] px-4 text-sm font-semibold transition-colors",
        inline ? "w-full border bg-card font-medium shadow-card hover:bg-muted" : "bg-primary text-primary-foreground hover:bg-primary/90")}>
      <Icon className="size-4" />{action.label}
    </a>
  );
}

const Pill = ({ children }: { children: string }) => <code className="rounded-md bg-muted px-1.5 py-px font-mono text-[12.5px] break-all">{children}</code>;
const n = (v: number | null, one: string, many = `${one}s`) => (v === null ? "" : `${v} ${v === 1 ? one : many}`);
const join = (parts: string[], sep = " · ") => parts.filter(Boolean).join(sep);

function duration(s: number): string {
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h ${m}m` : `${m}m ${r}s`;
}

/** A long description folds after six lines, so the payload is never far below. */
function Folding({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > 420 || text.split("\n").length > 6;
  return (
    <>
      <Prose className={cn(long && !all && "line-clamp-6")}>{text}</Prose>
      {long && <button type="button" className="self-start text-[13px] font-semibold text-primary" onClick={() => setAll(!all)}>{all ? "Show less" : "Show more"}</button>}
    </>
  );
}

/** What the event says in its own words: the change a pull request makes, the commits of a push, how a run went, a comment. */
function GithubSummaryCard({ s, body, url, links }: { s: GithubSummary | null; body: string; url: string; links: boolean }) {
  if (s?.kind === "pull_request") {
    const stats = join([n(s.files, "file"), n(s.commits, "commit"), join([n(s.comments, "comment"), n(s.reviewComments, "review comment")], ", ")]);
    return (
      <section className={cn(CARD, "flex flex-col gap-3 p-[18px]")} aria-label="Summary">
        {(s.head || s.base) && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {s.head && <Pill>{s.head}</Pill>}{s.head && s.base && <ArrowRight className="size-3.5 text-muted-foreground" />}{s.base && <Pill>{s.base}</Pill>}
            <span className="text-[13px] text-muted-foreground">{s.mergedBy ? `merged by ${s.mergedBy}` : s.author ? `by ${s.author}` : ""}</span>
          </div>
        )}
        {(s.additions !== null || stats) && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
            {s.additions !== null && <span className="font-semibold"><span className="text-ok">+{s.additions}</span> <span className="text-destructive">−{s.deletions ?? 0}</span></span>}
            {stats && <span className="text-muted-foreground">{stats}</span>}
          </div>
        )}
        {body && <><div className="h-px bg-border" /><Folding text={body} /></>}
      </section>
    );
  }
  if (s?.kind === "push") {
    return (
      <section className={CARD} aria-label="Commits">
        <div className="flex flex-wrap items-center gap-2 px-[18px] py-3.5 text-sm">
          <strong>{n(s.total, "commit")}</strong>{s.branch && <><span className="text-muted-foreground">to</span><Pill>{s.branch}</Pill></>}
          {s.pusher && <span className="ml-auto text-[13px] text-muted-foreground">pushed by {s.pusher}</span>}
        </div>
        <ol>
          {s.commits.map((c, i) => (
            <li key={`${c.sha}-${i}`} className="flex items-baseline gap-3 border-t px-[18px] py-2.5">
              {c.sha && <Pill>{c.sha}</Pill>}
              <div className="min-w-0 flex-1">
                <p className="break-words [overflow-wrap:anywhere]">{c.message}</p>
                <p className="text-[13px] text-muted-foreground">{join([c.author, c.time && !Number.isNaN(Date.parse(c.time)) ? listTime(Date.parse(c.time)) : "", n(c.files, "file")])}</p>
              </div>
            </li>
          ))}
        </ol>
        {(s.total > s.commits.length || (s.before && s.after)) && (
          <p className="border-t px-[18px] py-3 text-[13px] text-muted-foreground">
            {s.total > s.commits.length && `The last ${s.commits.length} are shown. `}
            {s.before && s.after && (links && url ? <a href={url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">Compare <span className="font-mono">{s.before}…{s.after}</span> on GitHub</a> : <>Compare <span className="font-mono">{s.before}…{s.after}</span></>)}
          </p>
        )}
      </section>
    );
  }
  if (s?.kind === "workflow_run") {
    const word = s.conclusion.replace(/_/g, " ");
    const failed = /^(failure|timed_out|startup_failure)$/.test(s.conclusion);
    const passed = s.conclusion === "success";
    const Icon = failed ? X : passed ? Check : Minus;
    const rows = [
      ["Commit", join([s.sha, s.commit])],
      ["Triggered by", join([s.trigger.replace(/_/g, " "), s.actor && `from ${s.actor}`], " ")],
      ["Workflow", s.path],
    ].filter(([, v]) => v);
    return (
      <section className={cn(CARD, "flex flex-col gap-3.5 p-[18px]")} aria-label="Summary">
        <div className="flex items-center gap-3">
          <span className={cn("grid size-10 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground", failed && "bg-destructive/10 text-destructive", passed && "bg-ok/10 text-ok")}><Icon className="size-5" strokeWidth={2.4} /></span>
          <div className="min-w-0">
            <p className="text-base font-semibold">{join([s.name, word], " ")}</p>
            <p className="text-[13px] text-muted-foreground">{join([s.number !== null ? `Run #${s.number}` : "", s.attempt !== null ? `attempt ${s.attempt}` : "", s.seconds !== null ? `took ${duration(s.seconds)}` : ""])}</p>
          </div>
        </div>
        {rows.length > 0 && <dl className="grid gap-2.5 text-sm">{rows.map(([k, v]) => <div key={k} className="grid grid-cols-[96px_minmax(0,1fr)] gap-3"><dt className="text-muted-foreground">{k}</dt><dd className="min-w-0 break-words [overflow-wrap:anywhere]">{v}</dd></div>)}</dl>}
      </section>
    );
  }
  if (s?.kind === "comment") {
    return (
      <section className={CARD} aria-label="Comment">
        <div className="flex items-center gap-2.5 border-b px-[18px] py-3.5 text-sm">
          <strong>{s.author}</strong><span className="text-muted-foreground">commented on {s.on}</span>
        </div>
        {body && <Prose className="p-[18px]">{body}</Prose>}
        {(s.title || s.state) && <p className="border-t px-[18px] py-3 text-[13px] text-muted-foreground">{join([s.title && `On “${s.title}”`, s.state, n(s.comments, "comment"), n(s.reactions, "reaction")])}</p>}
      </section>
    );
  }
  return body ? <div className={cn(CARD, "p-[18px]")}><Prose>{body}</Prose></div> : null;
}

/** The content of a message, laid out for what it is: a GitHub event, structured data, or the fields of a form. */
export function MessageBody({ m, layout }: { m: MessageRecord; layout: MessageLayout }) {
  // Nothing in Spam is made clickable.
  const links = m.status === "received";
  const { source, github } = layout;

  if (github) {
    return (
      <>
        <GithubSummaryCard s={github.summary} body={github.body} url={github.url} links={links} />
        <DataTree entries={toData(m.payload)} links={links} />
      </>
    );
  }

  if (source === "data") {
    const message = m.payload.find(([k, v]) => BODY_FIELD.test(k) && v.trim() && !/^\s*[[{]/.test(v));
    return (
      <>
        {message && <section className={cn(CARD, "space-y-2 p-[18px]")} aria-label="Message"><h3 className="text-xs font-semibold text-muted-foreground">{message[0]}</h3><Prose>{message[1]}</Prose></section>}
        <DataTree entries={toData(m.payload, m.content_type)} links={links} />
      </>
    );
  }

  if (!m.payload.length) return <p className="text-sm text-muted-foreground">This message has no text.</p>;

  if (source === "form") {
    // The message itself, large, then whatever else was filled in (the name and email are already in the header).
    const message = m.payload.find(([k, v]) => BODY_FIELD.test(k) && v.trim());
    if (message) {
      const who = senderOf(m);
      const rest = m.payload.filter((p) => p !== message && !(/e-?mail/i.test(p[0]) && p[1].trim() === who.email) && !(/name$/i.test(p[0]) && who.name.includes(p[1].trim()) && p[1].trim()));
      return (
        <>
          <section className={cn(CARD, "p-[18px]")} aria-label="Message"><Prose className="text-base">{message[1]}</Prose></section>
          {rest.length > 0 && <Pairs rows={rest} title="Other fields" wide />}
        </>
      );
    }
  }

  return <Pairs rows={m.payload} wide />;
}
