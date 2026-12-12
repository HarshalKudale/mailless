import { useMemo, useState } from "react";
import { ChevronRight, Maximize2, Search, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import { payloadStats, searchPayload } from "@shared/message-view";

const LONG = 400;
const isUrl = (v: string) => /^https?:\/\/[^\s<>"]+$/.test(v);

/** A value that isn't an object or a list. Links are shown as their full address, so nothing can disguise where one goes. */
function Leaf({ value, links }: { value: unknown; links: boolean }) {
  const [all, setAll] = useState(false);
  if (typeof value !== "string") return <span className="font-mono text-[13px] text-amber-700 dark:text-amber-400">{String(value)}</span>;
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
      <li className="flex flex-wrap gap-x-2 py-1 pl-5">
        <span className="font-mono text-[13px] text-muted-foreground">{name}</span>
        <span className="min-w-0 flex-1 basis-40"><Leaf value={value} links={links} /></span>
      </li>
    );
  }
  const list = Array.isArray(value);
  const entries = Object.entries(value);
  return (
    <li className="py-0.5">
      <button type="button" className="flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded-md text-left hover:bg-muted/60 disabled:cursor-default disabled:hover:bg-transparent" aria-expanded={open} disabled={!entries.length} onClick={() => setOpen(!open)}>
        <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90", !entries.length && "opacity-30")} />
        <span className="font-mono text-[13px] font-medium">{name}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{list ? `[${entries.length}]` : `{${entries.length}}`}</span>
        {!open && <span className="min-w-0 truncate text-xs text-muted-foreground">{hint(value)}</span>}
      </button>
      {/* Children exist only while open, so a big payload doesn't turn into thousands of elements. */}
      {open && <ul className="ml-2 border-l pl-2">{entries.map(([k, v]) => <Node key={k} name={k} value={v} links={links} />)}</ul>}
    </li>
  );
}

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The tree, the raw JSON, or what a search found, as the viewer's state says. */
function Body({ entries, json, data, raw, query, links, startOpen }: { entries: [string, unknown][]; json: string; data: object; raw: boolean; query: string; links: boolean; startOpen: boolean }) {
  const hits = useMemo(() => (query.trim() ? searchPayload(data, query) : []), [data, query]);
  if (raw) return <pre className="p-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{json}</code></pre>;
  if (query.trim()) {
    return (
      <div className="p-2 text-sm">
        <p className="px-2 py-1 text-xs text-muted-foreground">{hits.length ? `${plural(hits.length, "match", "matches")}${hits.length >= 60 ? " (the first 60)" : ""} for “${query.trim()}”` : `Nothing matches “${query.trim()}”`}</p>
        <ul>
          {hits.map((h) => (
            <li key={h.path} className="flex flex-wrap gap-x-2.5 rounded-md px-2 py-1.5">
              <span className="font-mono text-[13px] font-medium break-all">{h.path}</span>
              <span className="min-w-0 flex-1 basis-44"><Leaf value={h.value} links={links} /></span>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return <ul className="p-2 text-sm">{entries.map(([k, v]) => <Node key={k} name={k} value={v} links={links} startOpen={startOpen} />)}</ul>;
}

function Find({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <InputGroup>
      <InputGroupAddon><Search /></InputGroupAddon>
      <InputGroupInput type="search" placeholder="Find a key or value" aria-label="Find in the payload" value={value} onChange={(e) => onChange(e.target.value)} />
    </InputGroup>
  );
}

function Views({ raw, setRaw }: { raw: boolean; setRaw: (raw: boolean) => void }) {
  return (
    <div className="flex shrink-0 gap-0.5 rounded-lg bg-muted p-0.5">
      {(["Tree", "Raw"] as const).map((label) => {
        const on = (label === "Raw") === raw;
        return <button key={label} type="button" aria-pressed={on} onClick={() => setRaw(label === "Raw")} className={cn("h-8 rounded-md px-3 text-[13px] font-medium text-muted-foreground", on && "bg-card text-foreground shadow-sm")}>{label}</button>;
      })}
    </div>
  );
}

/**
 * Structured data as a tree, with search, the raw JSON, and a full-screen view. On a wide screen the box keeps its
 * height and scrolls inside, so a big payload never makes the page go on and on.
 */
export function DataTree({ entries, links, title = "Payload" }: { entries: [string, unknown][]; links: boolean; title?: string }) {
  const [raw, setRaw] = useState(false);
  const [query, setQuery] = useState("");
  const [full, setFull] = useState(false);
  const data = useMemo(() => Object.fromEntries(entries), [entries]);
  const json = useMemo(() => JSON.stringify(data, null, 2), [data]);
  const stats = useMemo(() => payloadStats(data), [data]);
  const meta = `${size(stats.bytes)} · ${plural(stats.keys, "top-level key")} · ${plural(stats.values, "value")}`;
  const startOpen = entries.length === 1;
  const body = <Body entries={entries} json={json} data={data} raw={raw} query={query} links={links} startOpen={startOpen} />;

  return (
    <section className="overflow-hidden rounded-[14px] border bg-card shadow-card" aria-label={title}>
      <div className="flex flex-wrap items-center gap-1.5 border-b py-1.5 pr-1.5 pl-4">
        <div className="mr-auto min-w-0">
          <h3 className="text-sm font-semibold">{title}</h3>
          <p className="truncate text-xs text-muted-foreground">{meta}</p>
        </div>
        <Views raw={raw} setRaw={setRaw} />
        <CopyButton value={json} label="JSON" />
        <Button type="button" variant="ghost" size="icon-sm" title="Open full screen" aria-label={`Open the ${title.toLowerCase()} full screen`} onClick={() => setFull(true)}><Maximize2 /></Button>
      </div>
      {!raw && <div className="border-b px-3 py-2.5 max-md:hidden"><Find value={query} onChange={setQuery} /></div>}
      <div className={cn("overflow-auto md:max-h-[380px]", raw && "max-h-[32rem]")}>{body}</div>
      <p className="border-t px-4 py-2 text-xs text-muted-foreground max-md:hidden">{raw ? "Scrolls inside this box. Full screen shows all of it." : "Keys open one level at a time. Search finds any key or value, however deep."}</p>

      <Dialog.Root open={full} onOpenChange={setFull}>
        <Dialog.Portal>
          <Dialog.Content className="fixed inset-0 z-50 flex flex-col bg-background text-sm text-foreground outline-none" aria-describedby={undefined}>
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-card px-2 py-2 sm:px-4">
              <Dialog.Close asChild><Button variant="ghost" size="icon" aria-label="Close the full screen view"><X /></Button></Dialog.Close>
              <div className="mr-auto min-w-0">
                <Dialog.Title className="truncate font-semibold">{title}</Dialog.Title>
                <p className="truncate text-xs text-muted-foreground">{meta}</p>
              </div>
              <Views raw={raw} setRaw={setRaw} />
              <CopyButton value={json} label="JSON" />
            </div>
            {!raw && <div className="shrink-0 border-b bg-card px-3 py-2.5 sm:px-6"><Find value={query} onChange={setQuery} /></div>}
            <div className="min-h-0 flex-1 overflow-auto px-1 pb-8 sm:px-5"><div className="max-w-[1100px]">{body}</div></div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
