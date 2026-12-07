/**
 * Link that opens Cloudflare's "Create API token" page with our permissions already filled in (documented as
 * "API token template URLs"). `key` is the short permission name and `type` is read/edit. Cloudflare silently
 * drops a key it doesn't recognise, so the Connect page also checks what the pasted token can actually do.
 */
export const TOKEN_NAME = "MailLess";

export const TOKEN_PERMISSIONS = [
  { key: "zone", type: "read", label: "See your domains", scope: "Zone · Zone · Read" },
  { key: "email_routing_address", type: "edit", label: "Verify the addresses that get email copies", scope: "Account · Email Routing Addresses · Edit" },
  { key: "email_sending", type: "edit", label: "Set up your domains for sending", scope: "Account · Email Sending · Edit" },
] as const;

export function tokenLink(): string {
  const keys = TOKEN_PERMISSIONS.map(({ key, type }) => ({ key, type }));
  return (
    "https://dash.cloudflare.com/profile/api-tokens" +
    `?permissionGroupKeys=${encodeURIComponent(JSON.stringify(keys))}` +
    "&accountId=%2A&zoneId=all" +
    `&name=${encodeURIComponent(TOKEN_NAME)}`
  );
}
