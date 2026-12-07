import { gunzipBase64 } from "../../shared/gzip";

/** One message as the export endpoint returns it (the payload is still the stored JSON text). */
export interface ExportRow {
  id: string;
  inbox_name: string;
  status: string;
  read_at: number | null;
  starred: number;
  subject: string;
  reply_to: string | null;
  payload: string;
  /** Set for a long message: the whole payload, compressed. `payload` is then only its preview. */
  payload_gz?: string | null;
  forward_status: string | null;
  country: string | null;
  origin: string | null;
  created_at: number;
}

/** Puts a long message's whole text back in `payload`. Done here in the browser, so a big export costs the Worker nothing. */
export async function unpackRow({ payload_gz, ...row }: ExportRow): Promise<ExportRow> {
  if (!payload_gz) return row;
  try {
    return { ...row, payload: await gunzipBase64(payload_gz) };
  } catch {
    return row; // a damaged copy still exports its preview
  }
}

export const FIXED_COLUMNS = ["received_at", "inbox", "folder", "read", "starred", "subject", "reply_to", "forwarded", "country", "origin", "id"] as const;

/**
 * A spreadsheet runs a cell that starts with = + - @ (or a tab / carriage return) as a formula. Everything in an inbox is
 * typed by strangers, so such a cell gets a leading apostrophe and opens as plain text.
 */
export function safeCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/** RFC 4180 quoting. */
function quote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
export const csvCell = (value: unknown): string => quote(safeCell(value === null || value === undefined ? "" : String(value)));

export function payloadOf(r: ExportRow): [string, string][] {
  try {
    const p = JSON.parse(r.payload) as unknown;
    return Array.isArray(p) ? (p as [string, string][]).filter((x) => Array.isArray(x) && typeof x[0] === "string") : [];
  } catch {
    return [];
  }
}

/** Every field name that appears anywhere, in the order first seen (a payload field can't shadow a fixed column). */
export function fieldColumns(rows: ExportRow[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) for (const [k] of payloadOf(r)) seen.add(k);
  return [...seen].map((k) => ((FIXED_COLUMNS as readonly string[]).includes(k) ? `field:${k}` : k));
}

const fixedValues = (r: ExportRow) => [
  new Date(r.created_at).toISOString(), r.inbox_name, r.status === "received" ? "inbox" : "spam", r.read_at !== null ? "yes" : "no", r.starred ? "yes" : "no",
  r.subject, r.reply_to ?? "", r.forward_status === "sent" ? "yes" : r.forward_status === "failed" ? "failed" : "", r.country ?? "", r.origin ?? "", r.id,
];

/** A CSV with UTF-8 BOM (so Excel reads accents correctly), CRLF rows, and one column per field name seen. */
export function buildCsv(rows: ExportRow[]): string {
  const cols = fieldColumns(rows);
  const lines = [[...FIXED_COLUMNS, ...cols].map(csvCell).join(",")];
  for (const r of rows) {
    const byField = new Map(payloadOf(r).map(([k, v]) => [(FIXED_COLUMNS as readonly string[]).includes(k) ? `field:${k}` : k, v]));
    lines.push([...fixedValues(r), ...cols.map((c) => byField.get(c) ?? "")].map(csvCell).join(","));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}

export function buildJson(rows: ExportRow[], extra: Record<string, unknown> = {}): string {
  const messages = rows.map((r) => ({
    id: r.id, received_at: new Date(r.created_at).toISOString(), inbox: r.inbox_name, status: r.status, read: r.read_at !== null, starred: !!r.starred,
    subject: r.subject, reply_to: r.reply_to, forwarded: r.forward_status, country: r.country, origin: r.origin, fields: Object.fromEntries(payloadOf(r)),
  }));
  return JSON.stringify({ exported_at: new Date().toISOString(), count: messages.length, ...extra, messages }, null, 2);
}
