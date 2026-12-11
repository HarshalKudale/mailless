import { ExternalLink } from "lucide-react";
import { DataTree } from "@/components/data-tree";
import { Button } from "@/components/ui/button";
import { githubView, sourceOf, toData } from "@shared/message-view";
import type { MessageRecord } from "@shared/types";

const Prose = ({ children }: { children: string }) => <div className="rounded-[14px] border bg-card p-[18px] text-[15px] leading-relaxed whitespace-pre-wrap break-words shadow-card [overflow-wrap:anywhere]">{children}</div>;

/** Names and values in a card, in the order they were sent. */
function Pairs({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="space-y-3 rounded-[14px] border bg-card p-[18px] text-sm shadow-card">
      {rows.map(([k, v], i) => (
        <div key={`${k}-${i}`} className="grid gap-1 sm:grid-cols-[96px_1fr] sm:gap-4">
          <dt className="break-words text-muted-foreground">{k}</dt><dd className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The content of a message, laid out for what it is: a GitHub event, structured data, or the fields of a form. */
export function MessageBody({ m }: { m: MessageRecord }) {
  const source = sourceOf(m);
  // Nothing in Spam is made clickable.
  const links = m.status === "received";

  if (source === "github") {
    const v = githubView(m);
    return (
      <>
        {v.facts.length > 0 && <Pairs rows={v.facts} />}
        {links && v.url && <Button asChild variant="outline" size="sm"><a href={v.url} target="_blank" rel="noopener noreferrer"><ExternalLink /> Open on GitHub</a></Button>}
        {v.body && <Prose>{v.body}</Prose>}
        <DataTree entries={toData(m.payload)} links={links} />
      </>
    );
  }

  if (source === "data") return <DataTree entries={toData(m.payload, m.content_type)} links={links} />;

  return m.payload.length ? <Pairs rows={m.payload} /> : <p className="text-sm text-muted-foreground">This message has no text.</p>;
}
