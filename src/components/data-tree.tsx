import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const LONG = 400;
const isUrl = (v: string) => /^https?:\/\/[^\s<>"]+$/.test(v);

/** A value that isn't an object or a list. Links are shown as their full address, so nothing can disguise where one goes. */
function Leaf({ value, links }: { value: unknown; links: boolean }) {
  const [all, setAll] = useState(false);
  if (typeof value !== "string") return <span className="text-amber-700 dark:text-amber-400">{String(value)}</span>;
  if (!value) return <span className="text-muted-foreground">empty</span>;
  if (links && isUrl(value)) return <a href={value} target="_blank" rel="noopener noreferrer" className="break-all underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground">{value}</a>;
  const cut = !all && value.length > LONG;
  return (
    <span className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
      {cut ? `${value.slice(0, LONG)}…` : value}
      {value.length > LONG && <button type="button" className="ml-2 text-xs font-medium text-muted-foreground underline" onClick={() => setAll(!all)}>{all ? "Show less" : "Show all"}</button>}
    </span>
  );
}

/** What a closed branch is, in a few words. */
function hint(v: object): string {
  const o = v as Record<string, unknown>;
  const name = o.full_name ?? o.title ?? o.name ?? o.login ?? o.message;
  return typeof name === "string" ? name.split("\n")[0] : "";
}

function Node({ name, value, links, startOpen }: { name: string; value: unknown; links: boolean; startOpen?: boolean }) {
  const [open, setOpen] = useState(!!startOpen);
  if (value === null || typeof value !== "object") {
    return (
      <li className="flex flex-wrap gap-x-2 py-0.5 pl-5">
        <span className="font-mono text-[13px] text-muted-foreground">{name}</span>
        <span className="min-w-0 flex-1 basis-40"><Leaf value={value} links={links} /></span>
      </li>
    );
  }
  const list = Array.isArray(value);
  const entries = Object.entries(value);
  return (
    <li className="py-0.5">
      <button type="button" className="flex w-full min-w-0 items-center gap-1 text-left hover:text-foreground disabled:cursor-default" aria-expanded={open} disabled={!entries.length} onClick={() => setOpen(!open)}>
        <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90", !entries.length && "opacity-30")} />
        <span className="font-mono text-[13px] font-medium">{name}</span>
        <span className="font-mono text-xs text-muted-foreground">{list ? `[${entries.length}]` : `{${entries.length}}`}</span>
        {!open && <span className="min-w-0 truncate text-xs text-muted-foreground">{hint(value)}</span>}
      </button>
      {/* Children exist only while open, so a big payload doesn't turn into thousands of elements. */}
      {open && <ul className="ml-2 border-l pl-2">{entries.map(([k, v]) => <Node key={k} name={k} value={v} links={links} />)}</ul>}
    </li>
  );
}

/** Structured data as a tree, with the raw JSON one click away. */
export function DataTree({ entries, links }: { entries: [string, unknown][]; links: boolean }) {
  const [raw, setRaw] = useState(false);
  const json = JSON.stringify(Object.fromEntries(entries), null, 2);
  return (
    <section className="overflow-hidden rounded-[14px] border bg-card shadow-card">
      <div className="flex items-center gap-1 border-b px-2 py-1">
        <h3 className="mr-auto px-2 text-xs font-medium text-muted-foreground">Data</h3>
        <Button type="button" size="sm" variant={raw ? "ghost" : "secondary"} aria-pressed={!raw} onClick={() => setRaw(false)}>Tree</Button>
        <Button type="button" size="sm" variant={raw ? "secondary" : "ghost"} aria-pressed={raw} onClick={() => setRaw(true)}>Raw</Button>
        <CopyButton value={json} label="JSON" />
      </div>
      {raw
        ? <pre className="max-h-[32rem] overflow-auto p-3 text-[13px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{json}</code></pre>
        : <ul className="p-2 text-sm">{entries.map(([k, v]) => <Node key={k} name={k} value={v} links={links} startOpen={entries.length === 1} />)}</ul>}
    </section>
  );
}
