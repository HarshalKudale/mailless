import { About, choiceTile, Row, settingsButton } from "@/components/settings-panel";
import { cn } from "@/lib/utils";

/** The connector's status line: which account, once Cloudflare has said. */
export function cloudflareStatus(connected: boolean, name: string | null | undefined, checking: boolean) {
  if (!connected) return "Not connected";
  if (name) return `Connected to ${name}`;
  return checking ? "Connected. Getting your account…" : "Connected";
}

/** Which account email goes out through. With several, one is chosen here. */
export function SendingAccount({ accounts, current, onPick, busy }: { accounts: { id: string; name: string | null }[]; current: string | null; onPick?: (id: string) => void; busy?: boolean }) {
  if (!accounts.length) return null;
  return (
    <Row>
      <About title={current ? "Sending account" : "Which account should send your email?"}>Email copies go out through this one.</About>
      <div role="group" aria-label="Sending account" className="flex flex-wrap gap-2">
        {accounts.map((a) => (
          <button key={a.id} type="button" aria-pressed={a.id === current} disabled={busy} onClick={() => onPick?.(a.id)} className={cn(choiceTile(a.id === current), settingsButton, !onPick && "cursor-default")}>{a.name ?? a.id}</button>
        ))}
      </div>
    </Row>
  );
}
