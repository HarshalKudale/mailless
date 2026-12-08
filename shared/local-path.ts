/**
 * `raw` if it is a page of this site, else null: what is safe to redirect to. Browsers drop tabs and newlines from an
 * address and read a backslash as a slash, either of which can turn `/…` into another site, so only visible ASCII
 * without backslashes is accepted.
 */
export function localPath(raw: string | null | undefined): string | null {
  return raw && raw.length <= 500 && /^\/(?!\/)[\x21-\x5b\x5d-\x7e]*$/.test(raw) ? raw : null;
}
