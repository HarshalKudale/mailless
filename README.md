<div align="center">

# MailLess

**An inbox for your contact forms and webhooks. No email account in the middle.**
Anything that can POST to a URL lands in a mail-style inbox in your own Cloudflare account. Email copies are optional.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/HarshalKudale/mailless)

<img src="docs/mail-light.png" alt="The MailLess inbox" width="49%"> <img src="docs/mail-dark.png" alt="The MailLess inbox, dark mode" width="49%">

</div>

## Why this exists

A contact form needs somewhere for its messages to go. Usually that's your email, which means a mail provider, a verified sender
domain and a pile of "someone filled in the form" mail mixed in with everything else.

MailLess skips that. You make an **inbox** (*Portfolio*, *Support*, *Bug reports*…), get a URL, and point your form at it.
Messages are stored in a D1 database in **your own** Cloudflare account and read in a dashboard that looks and works like a mail
client: folders, unread counts, search, a reading pane, stars, a spam folder, reply by email. There is no shared service and no
third party.

**Email is optional.** If you also want a copy in your real mailbox, turn on *Forward → Email* for an inbox and pick the addresses.
Add conditions and only the messages that matter reach that mailbox; everything else stays here. The inbox stays the source of
truth, and a failed email never loses a message.

## Not just forms: webhooks

Every inbox is just a URL that accepts a POST. Make a **server** inbox, give its URL and secret key to an automation, a CI job or a cron script, and it gets its own inbox for reports and notifications.

```bash
curl -X POST https://YOUR-WORKER.workers.dev/v1/in/INBOX_ID \
  -H "Authorization: Bearer cmfr_…" -H "Content-Type: application/json" \
  -d '{"title":"Nightly report","message":"All 42 checks passed.","results":{"passed":42,"failed":0}}'
```

- No fields are required for a server inbox. A `title` (or `subject`) becomes the subject, `message` / `body` / `text` / `report` / `summary` the text, and everything else is listed under it. Nested objects are kept as indented JSON.
- Limits: 64 KiB per request, 50 top-level fields.
- Bodies are shown as plain text, not rendered Markdown.

### Senders that can't set an `Authorization` header

Three ways in, for a server inbox (all under **Connect**):

| Way | Use it for | Notes |
| --- | --- | --- |
| **Send key** in `Authorization: Bearer …` | Your own code, CI, scripts | The default. |
| **Signed webhooks** | GitHub, Stripe, Razorpay (or any HMAC-SHA256 of the body), and anything following [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks) (Svix, Resend and others) | You choose the scheme on the inbox; the sender can't pick a weaker one. The secret is stored encrypted and shown once. A request carrying a signature is checked and **never** falls back to another credential if it fails. Signed bodies up to 512 KB are accepted. |
| **URL key** (`…/v1/in/ID?key=cmfr_…`) | Services that can only call a URL | A separate kind of key: it can post but not read, doesn't work in a header, and can be revoked on its own. Web addresses end up in logs and provider dashboards, so use it only when nothing else works. |

- **Failed signatures are kept.** The sender gets a `401`, and the attempt is stored in **Spam** as "Signature failed" with the reason (mismatch, malformed header, stale timestamp), so you can see why a webhook isn't arriving. What's kept is unverified and never emailed; at most 30 per inbox per hour are stored. Requests with no credentials at all, or a wrong API key, are refused without being stored.
- **GitHub:** turn on signed webhooks under **Connect → GitHub or similar**, then in GitHub: Settings → Webhooks → Payload URL = the inbox address, Secret = the one MailLess generated (not a send key). Either content type works. GitHub's signature has no timestamp, so a captured request could be replayed.
- **Limits don't apply to verified payloads:** a request with a valid signature skips *max length per field* and *max links* (a GitHub payload carries dozens of links). The other filters and the rate limits still apply, and they see the whole payload.
- **What's kept:** at most about 64 KB of text per message. Longer fields from a signed payload are cut short and marked. For server inboxes the original request body is also kept, compressed, for replays (at most 64 KB compressed; bodies over 256 KB aren't kept), so a large delivery can't fill your database.
- **Long messages are compressed.** The database keeps a gzipped copy plus a preview of about 2 KB. Opening, forwarding, reading and exporting give you the whole message; the list and **search** only look at the preview. (In a webhook's nested objects the preview picks out titles, names and text rather than ids and links.)
- **Standard Webhooks:** the sender sends `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,<base64>`); requests older than 5 minutes are refused. Paste the `whsec_…` secret your provider gave you, or let MailLess generate one.
- **Stripe:** choose *Stripe*, add the inbox address as an endpoint in Stripe and paste the `whsec_…` secret Stripe shows. Requests older than 5 minutes are refused.
- **Razorpay and others:** choose *HMAC-SHA256*. The hex HMAC of the raw body is read from `X-Razorpay-Signature`, `X-Signature-256`, `X-Signature` or `X-Webhook-Signature`. Like GitHub's, it has no timestamp.

## Kinds of inbox

When you create an inbox you say what it is for. The kind starts you off with sensible settings and decides how messages look; you can change the kind later without touching any of your filters.

| Kind | Starts with | The list shows |
| --- | --- | --- |
| **Website form** | Posts from the browser, `email` + `message` required, honeypot, Reply-To from `email` | The visitor (name, email) and a Reply button |
| **Webhook** | Secret keys, nothing required, no honeypot, no link limit, long fields allowed | The source (`source`, `service`, `app`…, else the inbox name) and a coloured badge from `status` / `level` / `severity` (error, warn, ok…) |
| **General** | Your choice of browser or key posting, nothing required | Plain messages |

## Chat, push and webhook destinations

Under an inbox's **Forward** tab, **Chat, push and webhooks** can send each new message to **Discord**, **Slack**, **Telegram**, **ntfy** (push to your phone) or **your own HTTPS endpoint**, next to or instead of email. Up to 5 per inbox, each with its own on/off switch, a **Test** button and optional **conditions**.

- **Conditions** ("send only when `status` is `error`") are a short list of checks on a message's fields (is, is not, contains, doesn't contain, is filled in); capitals don't matter. Leave them empty to send everything. A destination needs all of its conditions to hold; for email copies you choose between *every condition* and *any one*.
- **Where it went** is kept on each message: the list shows the addresses and destinations it was forwarded to, and an opened message says when conditions held it back or a destination failed. Messages received before this was added show only their email result.
- **Safety:** for chat and push, only the services' own addresses are accepted (a Discord webhook must really be on discord.com, and so on). A webhook can be any public `https://` hostname (no IP addresses or local names, and not this MailLess itself). Requests never follow redirects, and every webhook address, bot token and topic is stored encrypted and never shown again. Text from strangers can't ping `@everyone` or format your chat.
- **What's sent:** the headline (`title`), the text (`message`) and the other fields, with a colour or priority from `status` / `level` / `severity`. Spam, filtered messages and failed signatures are never sent.
- A failing destination never affects the sender or your email copy. It shows as failing on the destination and in the inbox header, with the service's reason. There is no automatic retry beyond one quick second attempt for chat and push (a webhook is sent exactly once); use **Replay** for the rest.
- **ntfy:** topics on ntfy.sh are public, so use the generated long random one.

### Webhooks and replay

- A **webhook** destination gets the body as the sender sent it, with its `Content-Type` and event headers (`X-GitHub-Event`, `X-Razorpay-Event-Id`…), plus `X-MailLess-Message-Id` and, if you set a secret, `X-MailLess-Signature: sha256=<hex HMAC-SHA256 of the body>`. The sender's keys and signatures are not passed on.
- The body is **rebuilt as JSON** from the stored fields (values become text; marked `X-MailLess-Rebuilt: true`) for website forms, for inboxes with an *allowed fields* filter, for multipart bodies, bodies over 256 KB (or over 64 KB once compressed, on replay only), and for messages received before this existed.
- Every attempt is listed on the message under **Deliveries**, with the status code and the start of the response. **Replay** sends it again to that destination. A script can do the same with `POST /api/admin/messages/:id/replay` (dashboard session), with `{"target_id":"…"}` or `{}` for every enabled webhook.
- A message that has already been forwarded 3 times between MailLess inboxes is not sent on again.

## Reading and exporting

- **Each message is laid out for what it is.** A website form shows who wrote, their message and the other fields. A GitHub event gets a title ("Issue opened: #12 …"), the repository, labels, the text and a link. Nested JSON from anything else opens as a tree, with the raw JSON one click away. Links are never clickable in Spam.
- **Tabs:** Inbox, Unread, All, Archived and Spam. **Archive** takes a message out of the inbox without deleting it; retention still applies.
- **Select messages** in the list (hover the avatar for a checkbox) to mark them read or unread, archive or delete them in bulk.
- **Export** to CSV or JSON from an inbox's **Settings** tab, or everything from **Account settings → General**. The CSV has one column per field ever posted, opens in a spreadsheet, and cells that start with `=`, `+`, `-` or `@` get a leading `'` so a stranger's text can't run as a formula. The file contains no keys, tokens, secrets or posting addresses. It is built in your browser, so a large export costs the Worker almost nothing.
- **Read over REST.** Create a **read key** on an inbox (its **Connect** tab) and a script can use the inbox as a queue:

  ```bash
  curl 'https://YOUR-WORKER.workers.dev/v1/inbox/INBOX_ID/messages?unread=1&limit=50' -H "Authorization: Bearer cmfr_…"
  curl -X PATCH 'https://YOUR-WORKER.workers.dev/v1/inbox/INBOX_ID/messages/MESSAGE_ID' \
    -H "Authorization: Bearer cmfr_…" -H "Content-Type: application/json" -d '{"read":true}'
  ```

  A page can hold fewer messages than `limit` (long ones are unpacked a few at a time), so follow `next_before` until it is `null`.

  Keys have a scope: a **send** key posts, a **read** key reads, and neither does the other's job. Read keys are for servers (no CORS) and expose senders' contact details, so keep them private.

## What you get

- **Inboxes**: one per form or app, each with its own address (`POST /v1/in/:id`), keys, allowed websites, limits and filters.
- **A mail client for them**: all-inboxes view, per-inbox view, unread / starred / spam, search, mark all read, reply, delete. Works on a phone.
- **Spam you can correct**: *Mark as spam* moves a message out of the inbox, *Not spam* brings a wrongly caught one back (it isn't forwarded automatically; use **Email a copy now**). Failed signature checks can't be brought back.
- **No Cloudflare token needed to start.** Deploy, set a password, create an inbox, paste the snippet. That's it.
- **Optional forwarding** under each inbox's **Forward** tab. Today that is email, sent with either **Cloudflare Email** or **Resend** (see below). Other destinations can sit next to it later.
- **Ingest API**: JSON, `application/x-www-form-urlencoded`, `multipart/form-data` (a plain HTML `<form>` works) or `text/plain`.
- **Spam protection**: honeypot, Turnstile, origin allow-list, rate limits, daily cap and content filters. Blocked messages go to **Spam**, not to you.
- **Insights**: volume over time, what was blocked, how email copies went, top websites and countries.
- Light and dark mode.

## On your phone

[MailLess app](https://github.com/HarshalKudale/mailless-app) is an Android app for your instance: enter its address, sign in,
and use the same inboxes. Download the APK from its [latest release](https://github.com/HarshalKudale/mailless-app/releases/latest).

## Deploy

1. Click **Deploy to Cloudflare** above. The form lets you name the Worker and D1 database. There are no secrets to enter.

   Everything else is set up from the dashboard (your password on first launch, retention under *Settings*) or, for Zero Trust, as Worker variables afterwards: see [Zero Trust](#gate-the-dashboard-with-zero-trust).
   The D1 database is created during the deploy, and the Worker creates its own tables on the first request (no migration step to run). Old messages are purged by a daily cron trigger (02:00 UTC), and also at most every 12 h while there is traffic. Cloudflare limits how many cron triggers an account can have; if the deploy refuses it, delete `triggers` from `wrangler.jsonc`.
2. Open your Worker URL.

   **Choose your password.** The first screen asks you to pick one (at least 12 characters). Do it right after deploying: until a password is set, whoever opens the page first chooses it. An unclaimed dashboard can't do anything harmful, but you'd be locked out of your own instance. The password is stored as a salted hash in your D1 database, and you can change it under *Account settings → Dashboard access*.

   **Create your first inbox.** Name it and enter your website. You get a snippet to paste into your site straight away, and you're live. The last screen asks if you'd also like email copies: *Open inbox* skips it, *Yes, set up email* takes you to the inbox's Email tab.

### Forward by email (optional)

Turn it on per inbox, under *Inbox settings → Forward → Email*. Choose who sends: **Cloudflare Email** or **Resend**. The **From** part (domain and sender name) is the same for both; only the **To** part depends on the provider. A provider that isn't connected shows **Configure Cloudflare** / **Configure Resend**, which takes you to *Account settings* and brings you straight back when you're done.

#### With Cloudflare Email

1. **Connect Cloudflare** (about a minute). Click **Create token on Cloudflare**; it opens the token page with the permissions filled in (see your domains, add and list verified addresses, set up domains for sending). The token box is already waiting when you come back (with the link again, in case you closed the tab). Paste the token and the check starts by itself, then you land back on the inbox. The token is stored encrypted in D1 with a random key that is also kept in D1: that keeps it out of the dashboard, logs and ordinary queries, but someone who can read your whole database can read the token, so give it only the permissions listed. A `CF_API_TOKEN` Worker secret also works and takes precedence.
2. **From:** pick one of your Cloudflare domains and a sender name (`contact@example.com`). If the domain isn't onboarded for *Email Sending* yet, one button does it for you (the same as *Email Sending → Onboard Domain*). Cloudflare adds the DNS records itself, which can take a few minutes. A `workers.dev` address can't be a sender, and the domain must use Cloudflare DNS.
3. **To:** pick from your verified addresses or add a new one. On Workers Free, a new address shows *Email needs to be verified*; press **Verify**, Cloudflare emails it a link, then **Check again**. On Workers Paid any address works and there is nothing to verify.

#### With Resend

1. **Connect Resend** (*Account settings → Resend*). Click **Create API key on Resend**, paste the key and it is checked by itself. Use *Full access* so MailLess can list your domains; a *Sending access* key also works, you just type the sender domain yourself. A `RESEND_API_KEY` Worker secret works too and takes precedence.
2. **From:** pick a domain that is verified in your Resend account (domains that aren't are marked, with a link to verify them) and a sender name.
3. **To:** any address. Resend doesn't need recipients verified one by one, so there is no verify step.

#### Cloudflare plan

**Which plan are you on?** Under *Account settings → Cloudflare → Your Cloudflare plan* you can pick *Automatic*, *Workers Free* or *Workers Paid*. Automatic asks Cloudflare what the connected account is on; Cloudflare doesn't document a stable way to read that, so it is a best-effort hint, and when it can't tell, MailLess assumes Free (the cautious side: it only costs a verification step). Your choice always wins. If a send is refused because an address isn't verified, the message shows what to fix and you can retry from the message.

> Free plan: sends to verified destination addresses are free and don't count against Email Sending quotas. Sending to *any other* recipient needs Workers Paid.

**Choose which messages are emailed.** Under *Which messages*, add conditions such as `message` contains `quote`. Matching messages are emailed and marked with the addresses; the rest stay in the inbox, marked as not emailed. **Send a test message** and **Email a copy now** send regardless of the conditions.

A forward never blocks a message. The visitor is told "sent" once the message is in the inbox; the email goes out afterwards, and if it fails the message shows a *copy failed* note with the reason and a **Try again** button.

**Your own domain.** After deploying, add a custom domain to the Worker in the Cloudflare dashboard (Workers → your Worker → Settings → Domains & Routes). Snippets switch to the new address automatically. You can also try putting it in the deploy command field when deploying: `npm run deploy -- --domain forms.example.com` (needs a domain in your Cloudflare account; not verified against the deploy form).

## Upgrading from ContactMeForReal

Run `npm run update` as below. Your database upgrades itself on the first request, and nothing is lost:

- Every form becomes an inbox, with its stored messages (all marked as read).
- Every form that emailed a verified receiver keeps emailing it: that address becomes the inbox's email copy, with the same sender. Switch it off per inbox whenever you like.
- The public address (`/v1/send/:id`), API keys (`cmfr_…`) and responses are unchanged, so forms already on your sites keep working. Subjects that use `{{mapping}}` still work (`{{inbox}}` is the new name).
- Old "failed" deliveries show up as received messages with a *copy failed* note.

## Updating

The Deploy button copies this project into **your own GitHub account** as a new repository. That copy has no link back to this one, so it doesn't update itself. To get the latest version, run one command in your copy. Your inboxes, messages and settings live in your database and are not touched.

```
git clone https://github.com/<you>/<your-copy>      # once
cd <your-copy>
npm run update
```

It downloads the latest version, lays it over your files, and keeps your Worker name and database. Then review and publish:

```
git diff
git add -A && git commit -m "Update MailLess" && git push
```

Pushing rebuilds your Worker, usually within a minute.

- **First time on an older copy:** if `npm run update` says the command doesn't exist, run this once instead, from your project folder: `curl -fsSL https://raw.githubusercontent.com/HarshalKudale/mailless/main/scripts/update.mjs | node -`
- **See what would change first:** `npm run update -- --dry-run`
- **Your own edits:** files from the template are replaced by the latest version, and files that no longer exist upstream are removed. `git diff` shows exactly what changed, and `git checkout -- <file>` puts a file back. Keep customisations small, or in files the template doesn't have.
- **What it never touches:** `.github/`, `.dev.vars`, `node_modules`, and your Worker name and database in `wrangler.jsonc`.
- **Needs** git and Node 20 or newer, the same as local development.

## Sending to an inbox

An inbox is either **browser** (a public form on your website) or **server** (your backend). Pick per inbox. Each inbox has a random address, `POST /v1/in/<inbox id>`, shown in its *Connect* tab with a ready-made snippet. The original `/v1/send/<inbox id>` works the same, except that it answers `200` where `/v1/in` answers `201`.

### Server mode: API key

Keys are generated by the dashboard, shown once, and stored only as SHA-256 hashes. Rotate by creating a new key before revoking the old one.

```bash
curl -X POST https://YOUR-WORKER.workers.dev/v1/in/INBOX_ID \
  -H "Authorization: Bearer cmfr_…" \
  -H "Content-Type: application/json" \
  -d '{"name":"Ada","email":"ada@example.com","message":"Hello!"}'
```

### Browser mode: static sites

```html
<form action="https://YOUR-WORKER.workers.dev/v1/in/INBOX_ID" method="POST">
  <input name="name" required>
  <input name="email" type="email" required>
  <textarea name="message" required></textarea>
  <input name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px"> <!-- honeypot -->
  <input type="hidden" name="_redirect" value="https://your-site.com/thanks">
  <button>Send</button>
</form>
```

…or `fetch()` with JSON from your own JS. `_redirect` only works for URLs on an allowed origin.

### Responses

`201 {"ok":true,"id":"…"}` (the message is in the inbox; `200` on `/v1/send`) · `401` bad key · `403` origin/paused/Turnstile · `404` unknown inbox · `413/415` bad payload ·
`422 {"error":{"code","message"}}` filter rejected (validation messages are safe to show users) · `429` rate/daily limit (+`Retry-After`).
A failed email copy is **not** an error here: the message is stored and you see it in the dashboard.

In the dashboard, the visitor's `name` field becomes the sender, their email (the *Visitor email field*, `email` by default) becomes the reply address, and a field called `message` (or `body`, `comments`…) is shown as the text, with every other field listed under it.

## Security model

Public form endpoints can't be made "secret" — anything in a browser can be copied. So the layers are honest about what they stop:

| Layer | Stops | Mode |
| --- | --- | --- |
| **API key** (hashed, per inbox, revocable) | Anyone without your backend's secret | server |
| **Origin allow-list + CORS** (exact or `https://*.example.com`, never `*`) | Other *websites* and browsers embedding your endpoint. **Not** `curl`, which can fake `Origin`. | browser |
| **Honeypot field** | Naive form-filling bots (they get a fake success; it's stored, never emailed) | browser |
| **Cloudflare Turnstile** (per-inbox secret) | Scripts that copied the endpoint from dev tools — the only control that does | browser |
| **Rate limits** — at the edge (300 a minute per inbox, and per visitor on website forms; counted per Cloudflare location), per visitor/key, and a daily cap | Floods | both |
| **Filters** — required/allowed fields, max length, max links, keywords, email-domain and IP blocklists | Spam content | both |
| **Sanitisation** | Header injection (CR/LF stripped from subject/names), HTML injection (every value escaped in forwarded email, rendered as plain text in the dashboard), prototype pollution, oversized bodies (64 KiB / 50 fields), bidi/control characters | both |
| **Forwarded copies: From = your domain, submitter in Reply-To** | DMARC failures / spoofing | both |
| **Verified recipients (Workers Free)** | Forwarding copies to an address you don't control: Cloudflare only sends to addresses whose owner clicked its verification link | both |

Dashboard: salted PBKDF2 password hash in D1, HMAC-signed `HttpOnly; Secure; SameSite=Strict` session bound to that hash (changing the password logs everyone else out), a first-password-wins setup (an unclaimed instance has no token and can't act on anything), login throttling, same-origin check on writes, strict CSP. IP addresses are stored only as a salted HMAC. Rate-limited and unauthenticated requests are not stored (they'd amplify an attack into D1 writes). Message text is only ever shown as plain text in the dashboard.

### Gate the dashboard with Zero Trust

1. Zero Trust → Access → Applications → **Self-hosted**, add your Worker's hostname with an *Allow* policy for you. Copy the **AUD tag**.
2. Add a second application for `YOUR-WORKER.workers.dev/v1` with a **Bypass** policy, so your forms keep working.
3. In the Worker's *Settings → Variables and Secrets*, add the variables `ACCESS_TEAM_DOMAIN` (e.g. `acme.cloudflareaccess.com`) and `ACCESS_AUD`. They survive redeploys (`keep_vars`).

When both are set the Worker verifies the Access JWT's signature, issuer, audience and expiry on every admin request, and password login is disabled.

## Locked out? Reset the password

If someone else set the password first, or you forgot it, clear it and the setup screen comes back:

```bash
npx wrangler d1 execute DB --remote --command "DELETE FROM settings WHERE key = 'admin_password_hash'"
```

Run it from your project folder (it uses the database in `wrangler.jsonc`). Your inboxes, messages and Cloudflare connection are kept, and every existing session is signed out.

## Local development

```bash
npm install
npm run dev                       # Worker :8787 (local D1, simulated email) + dashboard :5173
npm test && npm run check
```

Open <http://localhost:5173>. The first screen asks you to pick a password, and you're in. The local database lives in `.wrangler/state` and creates its own tables on first request; delete that folder to start fresh.

Locally, `send_email` is simulated: nothing is delivered. Wrangler prints each forwarded message in the terminal and writes it to `.wrangler/tmp/email`. Inboxes themselves work fully offline. Pasting a real Cloudflare token on the Connect page works locally too: domains and verified addresses come from your real account.

## Layout

```
worker/      Hono Worker: ingest, admin API, auth, filters, optional forwarding, self-migrating schema
src/         React mail client (Vite, Tailwind v4, shadcn/ui, Recharts, TanStack Query)
shared/      Types shared by both
migrations/  D1 schema v1 (later versions are in worker/schema.ts: they have to inspect the tables first)
```

## Limits worth knowing

- Cloudflare's per-zone burst limits still apply to forwarded email.
- The Workers Free plan allows 10 ms CPU/request; the code avoids heavy hashing for that reason (hence the modest PBKDF2 cost on the password hash, 20,000 iterations).
- Attachments/file uploads are intentionally ignored.

MIT licensed.
