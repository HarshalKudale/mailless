import type { Filters } from "../shared/types";
import { DEFAULT_FILTERS } from "../shared/types";
import type { Fields } from "./payload";
import { stripTags } from "./payload";

export const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isEmail(v: string): boolean {
  return v.length <= 254 && EMAIL_RE.test(v) && !v.includes("..");
}

export type FilterResult =
  | { ok: true; fields: Fields }
  | { ok: false; kind: "validation" | "spam"; code: string; message: string };

const LINK_RE = /\b(?:https?:\/\/|www\.)\S+/gi;

export function normalizeFilters(input: unknown): Filters {
  const f = (input && typeof input === "object" ? input : {}) as Partial<Filters>;
  const list = (v: unknown, max = 200, len = 120): string[] =>
    Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).map((x) => x.slice(0, len)))].slice(0, max)
      : [];
  const num = (v: unknown, def: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
  return {
    requiredFields: list(f.requiredFields, 50, 64),
    allowedFields: list(f.allowedFields, 50, 64),
    maxFieldLength: num(f.maxFieldLength, DEFAULT_FILTERS.maxFieldLength, 1, 2 * 1024 * 1024), // how large a request may be is limited separately
    maxLinks: f.maxLinks === null ? null : num(f.maxLinks, DEFAULT_FILTERS.maxLinks as number, 0, 1000),
    blockedKeywords: list(f.blockedKeywords),
    blockedEmailDomains: list(f.blockedEmailDomains).map((d) => d.toLowerCase().replace(/^@/, "")),
    allowedEmailDomains: list(f.allowedEmailDomains).map((d) => d.toLowerCase().replace(/^@/, "")),
    blockedIps: list(f.blockedIps, 200, 64),
    stripHtml: f.stripHtml ?? DEFAULT_FILTERS.stripHtml,
    requireValidReplyTo: f.requireValidReplyTo ?? DEFAULT_FILTERS.requireValidReplyTo,
  };
}

/** The fields an inbox shows and sends on: only the allowed ones, HTML stripped if asked, empty ones dropped. */
export function shapeFields(input: Fields, filters: Filters): Fields {
  let fields = input;
  if (filters.allowedFields.length) {
    const allow = new Set(filters.allowedFields.map((f) => f.toLowerCase()));
    fields = fields.filter(([k]) => allow.has(k.toLowerCase()));
  }
  if (filters.stripHtml) fields = fields.map(([k, v]) => [k, stripTags(v).trim()] as [string, string]);
  // Drop empty values so the email only lists what was provided.
  return fields.filter(([, v]) => v !== "");
}

/**
 * Runs the inbox's filters over a sanitised payload. Pure (no I/O) so it is unit-testable.
 * `kind: "validation"` → the submitter can fix it (422 with message).
 * `kind: "spam"`       → the submission is dropped; the message stays generic.
 * `signed`: the sender proved itself with a signature. The length and link limits are there to stop strangers' junk, and
 * a service's own payload (GitHub's has dozens of links) breaks them every time, so they don't apply.
 */
export function applyFilters(
  input: Fields,
  filters: Filters,
  ctx: { ip: string; replyToField: string; signed?: boolean },
): FilterResult {
  if (ctx.ip && filters.blockedIps.includes(ctx.ip)) {
    return { ok: false, kind: "spam", code: "blocked_ip", message: "Submission rejected" };
  }

  const fields = shapeFields(input, filters);
  const get = (name: string) => fields.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

  for (const req of filters.requiredFields) {
    if (!get(req)) {
      return { ok: false, kind: "validation", code: "missing_field", message: `"${req}" is required` };
    }
  }
  for (const [k, v] of fields) {
    if (!ctx.signed && v.length > filters.maxFieldLength) {
      return { ok: false, kind: "validation", code: "field_too_long", message: `"${k}" is longer than ${filters.maxFieldLength} characters` };
    }
  }

  const replyTo = ctx.replyToField ? get(ctx.replyToField) : undefined;
  if (ctx.replyToField && replyTo) {
    if (!isEmail(replyTo)) {
      if (filters.requireValidReplyTo || filters.requiredFields.some((r) => r.toLowerCase() === ctx.replyToField.toLowerCase())) {
        return { ok: false, kind: "validation", code: "invalid_email", message: `"${ctx.replyToField}" must be a valid email address` };
      }
    } else {
      const domain = replyTo.split("@")[1].toLowerCase();
      if (filters.blockedEmailDomains.some((d) => domain === d || domain.endsWith("." + d))) {
        return { ok: false, kind: "spam", code: "blocked_email_domain", message: "Submission rejected" };
      }
      if (filters.allowedEmailDomains.length && !filters.allowedEmailDomains.some((d) => domain === d || domain.endsWith("." + d))) {
        return { ok: false, kind: "spam", code: "email_domain_not_allowed", message: "Submission rejected" };
      }
    }
  } else if (ctx.replyToField && filters.requireValidReplyTo) {
    return { ok: false, kind: "validation", code: "missing_field", message: `"${ctx.replyToField}" is required` };
  }

  const haystack = fields.map(([, v]) => v).join("\n");
  if (!ctx.signed && filters.maxLinks !== null) {
    const links = haystack.match(LINK_RE)?.length ?? 0;
    if (links > filters.maxLinks) {
      return { ok: false, kind: "spam", code: "too_many_links", message: "Submission rejected" };
    }
  }
  if (filters.blockedKeywords.length) {
    const lower = haystack.toLowerCase();
    const hit = filters.blockedKeywords.find((kw) => lower.includes(kw.toLowerCase()));
    if (hit) return { ok: false, kind: "spam", code: "blocked_keyword", message: "Submission rejected" };
  }

  if (fields.length === 0) {
    return { ok: false, kind: "validation", code: "empty_payload", message: "Submission is empty" };
  }
  return { ok: true, fields };
}
