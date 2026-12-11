import { useState } from "react";
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Sparkline } from "@/components/sparkline";
import { useTween } from "@/hooks/use-tween";
import { useAnalytics } from "@/lib/api";
import type { Analytics } from "@shared/types";

const config = {
  received: { label: "Received", color: "var(--chart-1)" },
  filtered: { label: "Filtered", color: "var(--chart-2)" },
  honeypot: { label: "Spam trap", color: "var(--chart-3)" },
} satisfies ChartConfig;
const KEYS = ["received", "filtered", "honeypot"] as const;
const FILL = { received: 0.24, filtered: 0.3, honeypot: 0.34 };

export const RANGES = [["24h", "24 h"], ["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"]] as const;
export type Range = (typeof RANGES)[number][0];

function tickLabel(bucket: string, granularity: "hour" | "day") {
  if (granularity === "hour") return bucket.slice(11, 16);
  const d = new Date(bucket + "T00:00:00Z");
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

function Stat({ label, value, hint, spark, color, order }: { label: string; value: number; hint: string; spark: number[]; color: string; order: number }) {
  const shown = useTween(value);
  return (
    <Card className="rise lift min-w-0 [--card-spacing:--spacing(4.5)]" style={{ animationDelay: `${order * 60}ms` }}>
      <CardContent>
        <div className="text-[13px] text-muted-foreground">{label}</div>
        <div className="mt-2 flex flex-wrap items-end justify-between gap-2">
          <div className="text-[34px] leading-none font-semibold tracking-[-0.03em] tabular-nums">{shown.toLocaleString()}</div>
          <Sparkline values={spark} color={color} />
        </div>
        <p className="mt-2.5 text-xs text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}

function Swatch({ color }: { color: string }) {
  return <span className="size-2.5 rounded-[3px]" style={{ background: color }} />;
}

function OverTime({ a }: { a: Analytics }) {
  const [table, setTable] = useState(false);
  return (
    <Card className="rise [--card-spacing:--spacing(5)]" style={{ animationDelay: "240ms" }}>
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle className="font-semibold">Submissions over time</CardTitle>
          <CardDescription className="mt-0.5 text-xs">UTC · {a.granularity === "hour" ? "per hour" : "per day"}</CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
          {KEYS.map((k) => (
            <span key={k} className="flex items-center gap-1.5">
              <Swatch color={config[k].color} />
              <span className="text-muted-foreground">{config[k].label}</span>
              <span className="font-semibold tabular-nums">{a.totals[k].toLocaleString()}</span>
            </span>
          ))}
          <Button variant="outline" onClick={() => setTable(!table)}>{table ? "Show chart" : "Show table"}</Button>
        </div>
      </CardHeader>
      <CardContent>
        {table ? (
          <div className="rise max-h-64 overflow-auto [&_[data-slot=table-container]]:overflow-visible">
            <Table className="tabular-nums">
              <TableHeader className="sticky top-0 bg-card">
                <TableRow><TableHead className="w-2/5">When</TableHead>{KEYS.map((k) => <TableHead key={k} className="text-right">{config[k].label}</TableHead>)}</TableRow>
              </TableHeader>
              <TableBody>
                {a.series.map((p) => (
                  <TableRow key={p.bucket}><TableCell>{tickLabel(p.bucket, a.granularity)}</TableCell>{KEYS.map((k) => <TableCell key={k} className="text-right">{p[k]}</TableCell>)}</TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <ChartContainer config={config} className="rise h-64 w-full">
            <AreaChart data={a.series} margin={{ left: 0, right: 4, top: 8 }} accessibilityLayer>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="bucket" tickLine={false} axisLine={false} tickMargin={8} minTickGap={32} tickFormatter={(b) => tickLabel(b, a.granularity)} />
              <YAxis allowDecimals={false} tickCount={3} tickLine={false} axisLine={false} width={32} />
              <ChartTooltip cursor={{ stroke: "var(--foreground)", strokeWidth: 1 }} content={<ChartTooltipContent indicator="dot" labelFormatter={(_, items) => tickLabel(String(items[0]?.payload?.bucket ?? ""), a.granularity)} />} />
              {KEYS.map((k) => (
                <Area key={k} dataKey={k} type="linear" stackId="1" stroke={`var(--color-${k})`} strokeWidth={2} fill={`var(--color-${k})`} fillOpacity={FILL[k]} animationDuration={700} animationEasing="ease-out" />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}

function ByInbox({ rows }: { rows: Analytics["by_inbox"] }) {
  const total = (r: (typeof rows)[number]) => r.received + r.filtered + r.honeypot;
  const most = Math.max(0, ...rows.map(total));
  return (
    <Card className="rise [--card-spacing:--spacing(5)]" style={{ animationDelay: "320ms" }}>
      <CardHeader><CardTitle className="font-semibold">By inbox</CardTitle></CardHeader>
      <CardContent className="space-y-4.5">
        {most === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">No submissions in this period.</p> : rows.map((r) => (
          <div key={r.inbox_id}>
            <div className="mb-1.5 flex justify-between gap-3"><span className="truncate">{r.name}</span><span className="text-muted-foreground tabular-nums">{total(r).toLocaleString()}</span></div>
            <div className="flex h-3 gap-0.5" role="img" aria-label={`${r.name}: ${KEYS.map((k) => `${r[k]} ${config[k].label.toLowerCase()}`).join(", ")}`}>
              {KEYS.map((k) => <span key={k} className="rounded-[3px] transition-[width] duration-600 ease-fluid" style={{ width: `${(r[k] / most) * 100}%`, background: config[k].color }} />)}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function Ranked({ title, rows }: { title: string; rows: [string, number][] }) {
  const most = Math.max(1, ...rows.map((r) => r[1]));
  return (
    <div className="space-y-3">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      {rows.length === 0 ? <p className="text-xs text-muted-foreground">Nothing yet.</p> : rows.map(([name, n]) => (
        <div key={name}>
          <div className="mb-1.5 flex justify-between gap-2 text-xs"><span className="truncate font-mono" title={name}>{name}</span><span className="text-muted-foreground tabular-nums">{n.toLocaleString()}</span></div>
          <div className="h-1.5 rounded-full bg-muted"><div className="h-full rounded-full bg-foreground/70 transition-[width] duration-600 ease-fluid" style={{ width: `${(n / most) * 100}%` }} /></div>
        </div>
      ))}
    </div>
  );
}

export function AnalyticsPanel({ range, inboxId }: { range: Range; inboxId?: string }) {
  const { data } = useAnalytics(range, inboxId);
  const a = data?.analytics;

  if (!a) {
    return <div className="space-y-5"><div className="grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-32 rounded-[14px]" />)}</div><Skeleton className="h-80 rounded-[14px]" /></div>;
  }

  const t = a.totals;
  const each = (of: (p: Analytics["series"][number]) => number) => a.series.map(of);
  const last = `last ${RANGES.find((r) => r[0] === range)?.[1]}`;
  return (
    <div className="space-y-5">
      <section aria-label="Totals" className="grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
        <Stat order={0} label="Submissions" value={t.total} hint={last} spark={each((p) => p.received + p.filtered + p.honeypot)} color="var(--foreground)" />
        <Stat order={1} label="In your inboxes" value={t.received} hint="accepted and stored" spark={each((p) => p.received)} color="var(--chart-1)" />
        <Stat order={2} label="Emailed copies" value={t.forwarded} hint={t.forward_failed ? `${t.forward_failed} failed, open the message to retry` : t.forwarded ? "all sent" : "relays are optional"} spark={each((p) => p.forwarded)} color="var(--muted-foreground)" />
        <Stat order={3} label="Blocked as spam" value={t.filtered + t.honeypot} hint={`${t.honeypot} spam trap · ${t.filtered} filtered`} spark={each((p) => p.filtered + p.honeypot)} color="var(--chart-2)" />
      </section>

      <OverTime a={a} />

      <div className="grid gap-4 lg:grid-cols-[repeat(auto-fit,minmax(340px,1fr))]">
        {!inboxId && <ByInbox rows={a.by_inbox} />}
        <Card className="rise [--card-spacing:--spacing(5)]" style={{ animationDelay: "400ms" }}>
          <CardHeader><CardTitle className="font-semibold">Where messages come from</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-4.5">
            <Ranked title="Websites" rows={a.top_origins.map((o) => [o.origin.replace(/^https?:\/\//, ""), o.count])} />
            <Ranked title="Countries" rows={a.top_countries.map((o) => [o.country, o.count])} />
            <Ranked title="Block reasons & errors" rows={a.errors.map((o) => [o.code, o.count])} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
