import { useEffect, useState, type ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useTween } from "@/hooks/use-tween";

export const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${bytes / 1024} KB`);
export const keptText = (days: number | null) => (days === null ? "No limit" : days === 365 ? "1 year" : `${days} days`);

/** How much of a limit is used, as a ring that fills. A limit of null means there is none. */
function Meter({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const share = limit ? used / limit : 0;
  const percent = !limit ? "∞" : share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;
  const count = useTween(used);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => { const t = setTimeout(() => setDrawn(true), 120); return () => clearTimeout(t); }, []);
  const round = 2 * Math.PI * 50;
  return (
    <div className="flex items-center gap-4">
      <svg width="112" height="112" viewBox="0 0 120 120" role="img" aria-label={`${label}: ${percent}`} className="shrink-0">
        <circle cx="60" cy="60" r="50" fill="none" stroke="var(--muted)" strokeWidth="12" />
        <circle cx="60" cy="60" r="50" fill="none" stroke={share >= 1 ? "var(--destructive)" : "var(--primary)"} strokeWidth="12" strokeLinecap="round"
          strokeDasharray={round} strokeDashoffset={drawn && used > 0 && limit ? round * (1 - Math.min(1, Math.max(share, 0.012))) : round}
          opacity={used > 0 && limit ? 1 : 0} transform="rotate(-90 60 60)" className="transition-[stroke-dashoffset,stroke] duration-800 ease-fluid" />
        <text x="60" y="66" textAnchor="middle" fontSize="20" fontWeight="600" fill="var(--foreground)">{percent}</text>
      </svg>
      <div className="min-w-0">
        <div className="text-[13px] text-muted-foreground">{label}</div>
        <div className="text-2xl font-semibold tracking-tight tabular-nums">{count.toLocaleString()}</div>
        <div key={limit ?? "none"} className="rise text-[13px] text-muted-foreground">{limit === null ? "no limit" : `of ${limit.toLocaleString()}`}</div>
      </div>
    </div>
  );
}

/** What an account has used, against a plan's limits. */
export function UsageCard({ title, caption, messages, inboxes, keptDays, maxBytes, children }: {
  title: ReactNode; caption?: ReactNode;
  messages: { used: number; limit: number | null }; inboxes: { used: number; limit: number | null };
  keptDays: number | null; maxBytes: number; children?: ReactNode;
}) {
  return (
    <Card className="rise [--card-spacing:--spacing(6)]">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle className="flex items-center gap-3 text-[17px] font-semibold">{title}</CardTitle>
        {caption && <span className="text-[13px] text-muted-foreground">{caption}</span>}
      </CardHeader>
      <CardContent>
        <div className="grid gap-6 sm:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
          <Meter label="Messages this month" {...messages} />
          <Meter label="Inboxes" {...inboxes} />
          <dl key={`${keptDays} ${maxBytes}`} className="rise flex flex-col justify-center gap-3.5">
            <div><dt className="text-[13px] text-muted-foreground">Messages kept for</dt><dd className="text-2xl font-semibold">{keptText(keptDays)}</dd></div>
            <div><dt className="text-[13px] text-muted-foreground">Largest message</dt><dd className="text-2xl font-semibold">{sizeText(maxBytes)}</dd></div>
          </dl>
        </div>
        {children}
      </CardContent>
    </Card>
  );
}
