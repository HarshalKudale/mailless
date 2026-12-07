import { ExternalLink } from "lucide-react";
import { DataTree } from "@/components/data-tree";
import { Button } from "@/components/ui/button";
import { bodyOf } from "@/lib/message";
import { githubView, sourceOf, toData } from "@shared/message-view";
import type { MessageRecord } from "@shared/types";

const Prose = ({ children }: { children: string }) => <div className="whitespace-pre-wrap break-words text-[15px] leading-relaxed [overflow-wrap:anywhere]">{children}</div>;

function Pairs({ title, rows }: { title?: string; rows: [string, string][] }) {
  return (
    <section className="rounded-lg border">
      {title && <h3 className="border-b px-4 py-2 text-xs font-medium text-muted-foreground">{title}</h3>}
      <dl className="divide-y">
        {rows.map(([k, v], i) => (
          <div key={`${k}-${i}`} className="grid gap-1 px-4 py-2.5 text-sm sm:grid-cols-[150px_1fr] sm:gap-4">
            <dt className="break-words font-medium text-muted-foreground">{k}</dt><dd className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** The content of a message, laid out for what it is: a person's message, a GitHub event, structured data or plain fields. */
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

  // A form always has "the message". Plain fields only do when one of them is named like it.
  const body = bodyOf(m, source === "form");
  const bodyAt = m.payload.findIndex(([, v]) => v === body);
  const rest = m.payload.filter((_, i) => i !== bodyAt);
  return (
    <>
      {body ? <Prose>{body}</Prose> : rest.length === 0 && <p className="text-sm text-muted-foreground">This message has no text.</p>}
      {rest.length > 0 && <Pairs title="Fields" rows={rest} />}
    </>
  );
}
