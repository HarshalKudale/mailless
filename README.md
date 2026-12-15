<div align="center">

<img src="public/favicon.svg" alt="" width="72">

# PostSink

**An inbox for your contact forms and webhooks. No email account in the middle.**
Anything that can POST to a URL lands in a mail-style inbox in your own Cloudflare account, and can be relayed on from there.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/PostSink/postsink)

<img src="docs/mail-light.png" alt="The PostSink inbox" width="49%"> <img src="docs/mail-dark.png" alt="The PostSink inbox, dark mode" width="49%">

</div>

## Why this exists

A contact form needs somewhere for its messages to go. Usually that's your email, which means a mail provider, a verified sender
domain and a pile of "someone filled in the form" mail mixed in with everything else.

PostSink skips that. You make an **inbox** (*Portfolio*, *Support*, *Bug reports*…), get a URL, and point your form at it.
Messages are stored in a D1 database in **your own** Cloudflare account and read in a dashboard that looks and works like a mail
client: folders, unread counts, search, a reading pane, stars, a spam folder, reply by email. Self-hosted, there is no shared service and
no third party.

**Relays are optional.** Anything an inbox receives can be sent on by email (Cloudflare or Resend), to another webhook, or to
Discord, Slack, Telegram or ntfy, all of it or only what your rules route there. The inbox stays the source of truth, and a
failed relay never loses a message.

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

- **Failed signatures are kept.** The sender gets a `401`, and the attempt is stored in **Spam** as "Signature failed" with the reason (mismatch, malformed header, stale timestamp), so you can see why a webhook isn't arriving. What's kept is unverified and never relayed; at most 30 per inbox per hour are stored. Requests with no credentials at all, or a wrong API key, are refused without being stored.
- **GitHub:** turn on signed webhooks under **Connect → GitHub or similar**, then in GitHub: Settings → Webhooks → Payload URL = the inbox address, Secret = the one PostSink generated (not a send key). Either content type works. GitHub's signature has no timestamp, so a captured request could be replayed.
- **Limits don't apply to verified payloads:** the length and link rules an inbox starts with leave out requests with a valid signature (`meta.auth` is not `signature`), since a GitHub payload carries dozens of links. Other rules and the rate limits still apply, and they see the whole payload.
- **Standard Webhooks:** the sender sends `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,<base64>`); requests older than 5 minutes are refused. Paste the `whsec_…` secret your provider gave you, or let PostSink generate one.
- **Stripe:** choose *Stripe*, add the inbox address as an endpoint in Stripe and paste the `whsec_…` secret Stripe shows. Requests older than 5 minutes are refused.
- **Razorpay and others:** choose *HMAC-SHA256*. The hex HMAC of the raw body is read from `X-Razorpay-Signature`, `X-Signature-256`, `X-Signature` or `X-Webhook-Signature`. Like GitHub's, it has no timestamp.

## Kinds of inbox

When you create an inbox you say what it is for. The kind starts you off with sensible settings and decides how messages look; you can change the kind later without touching any of your rules.

| Kind | Starts with | The list shows |
| --- | --- | --- |
| **Website form** | Posts from the browser, `email` + `message` required, honeypot, Reply-To from `email` | The visitor (name, email) and a Reply button |
| **Webhook** | Secret keys, nothing required, no honeypot, no link limit, long fields allowed | The source (`source`, `service`, `app`…, else the inbox name) and a coloured badge from `status` / `level` / `severity` (error, warn, ok…) |
| **General** | Your choice of browser or key posting, nothing required | Plain messages |

## Rules

Under an inbox's **Rules** tab. A rule looks at the request itself, so it works the same for a contact form, a GitHub webhook or a Stripe event:

| Field | Is | For example |
| --- | --- | --- |
| `header.*` | an HTTP header, by name | `header.x-github-event`, `header.user-agent` |
| `body.*` | a field of a JSON or form body, nested ones by dots | `body.email`, `body.repository.name` |
| `meta.*` | `country`, `content_type`, `size_bytes`, `links` (how many web addresses the fields hold), `ip`, `auth` | `meta.links` is greater than `3` |
| `raw` | the body as text | `raw` contains `unsubscribe` |

`body.*` means any field. Compare with *equals, does not equal, contains, does not contain, starts with, ends with, does not end with, exists, does not exist, is missing or empty, is not an email address, is longer than, is greater than, is less than*. Text ignores capitals, and a value can be a list, one per line, meaning any of them. **A field the message doesn't have never matches, except with *does not exist* and *is missing or empty*.** There are no regular expressions or scripts.

A message goes through five steps:

1. **The connection.** The key or signature (so nobody can pose as your sender), or on a website form **Who can post** (the allowed websites and Turnstile), and the rate limits. This always runs first.
2. **Drop.** The message is never saved, counted or relayed, and cannot be recovered. The sender sees the usual success (or a 403, your choice). The inbox only counts how many were dropped.
3. **Checks.** Is what the inbox asks for there: required fields or headers, a real email address, lengths. A match turns the message away with a 422 and your wording, and keeps a copy in Spam.
4. **Spam or archive.** Saved, never relayed. Spam can be moved back; an archived message is kept for the record, already read.
5. **Relay.** Each relay takes *every message* or *only by rule*. A rule can send to relays or hold messages back from them, and holding back wins. A relay that fails is retried.

Drop, check and spam/archive rules are checked top to bottom and the first match decides. Every matching relay rule applies. **Test on recent messages** shows which of the last 20 stored messages a rule would match (the sender's address and headers that carry secrets are never stored, so a rule that reads one can't be tried this way).

**PostSink never changes a message.** It is stored as it arrived and a webhook gets exactly that. The dashboard, email and chat show it readably, with markup shown as plain text.

> **Upgrading:** an inbox's old filter settings turn into check and spam rules on their own. *Only keep these fields* and *Remove formatting* are gone: if you relied on the first to keep something from a webhook, that webhook now gets the whole body. Words, links, domains and IP addresses that used to be refused with a 422 are now accepted and kept in Spam.

## Relays

Under an inbox's **Relays** tab. Email addresses (up to 10), plus up to 5 others per inbox (**Discord**, **Slack**, **Telegram**, **ntfy** or **your own HTTPS endpoint**), each with its own on/off switch, a **Test** button and what it receives.

- **Retries:** a relay that fails is tried again at once, then 5 minutes later, then 30 minutes after that. After the third retry it waits for you. Retrying by hand from the message cancels the ones still scheduled. Marking a message as spam cancels them too.
- **Every attempt is listed** on the message under **Relays**, with the status code and the start of the response, next to when the next retry is due. A script can send again with `POST /api/admin/messages/:id/replay` (dashboard session), with `{"target_id":"…"}` (`"email"` for the email relay) or `{}` for every enabled webhook.
- **Safety:** for chat and push, only the services' own addresses are accepted (a Discord webhook must really be on discord.com, and so on). A webhook can be any public `https://` hostname (no IP addresses or local names, and not this PostSink itself). Requests never follow redirects, and every webhook address, bot token and topic is stored encrypted and never shown again. Text from strangers can't ping `@everyone` or format your chat.
- **Chat and push get** the headline (`title`), the text (`message`) and the other fields, with a colour or priority from `status` / `level` / `severity`. Spam, filtered messages and failed signatures are never relayed.
- **ntfy:** topics on ntfy.sh are public, so use the generated long random one.

### Webhook relays

- A **webhook** gets the request as it arrived: the same bytes, with its headers (including the sender's signature headers, so your endpoint can check them itself), plus `X-PostSink-Message-Id` and, if you set a secret, `X-PostSink-Signature-V2: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (with `X-PostSink-Timestamp`). Check the HMAC and refuse requests whose `t` is more than 5 minutes old, so a captured request can't be replayed. `X-PostSink-Signature: sha256=<hex HMAC-SHA256 of the body>` is still sent for endpoints that check it, but has no timestamp. A website form is relayed as it was posted (form-encoded stays form-encoded). Keys, cookies and other credentials are never stored, so they are never passed on.
- The body is **rebuilt as JSON** (marked `X-PostSink-Rebuilt: true`) only for a message received before requests were stored whole.
- A message that has already been relayed 3 times between PostSink inboxes is not sent on again.

## What is stored

Each message is stored **once**: the request body as it arrived, and its headers without credentials. Bodies over 16 KB are gzipped when that makes them smaller; nothing else is changed. The subject, fields, reply address and event you see are worked out when you look, and relays and retries send from the same stored copy.

- Changing an inbox's subject template, reply field or allowed fields changes how its stored messages are shown too.
- **Search** does not look inside compressed messages (those over 16 KB), including any kept in R2.
- Requests are capped at 64 KB, or 512 KB when signed, unless [large messages](#large-messages-r2) are on.
- Only text is stored: JSON, form fields and plain text. File uploads are ignored.

## Reading and exporting

- **Each message is laid out for what it is.** A website form shows who wrote, their message and the other fields. A GitHub event gets a title ("Issue opened: #12 …"), the repository, labels, the text and a link. Nested JSON from anything else opens as a tree, with the raw JSON one click away. Links are never clickable in Spam.
- **Tabs:** Inbox, Unread, All, Archived and Spam. **Archive** takes a message out of the inbox without deleting it; retention still applies.
- **Select messages** in the list (hover the avatar for a checkbox) to mark them read or unread, archive or delete them in bulk.
- **Export** to CSV or JSON from an inbox's **Settings** tab, or everything from **Account settings → Data export**. The CSV has one column per field ever posted, opens in a spreadsheet, and cells that start with `=`, `+`, `-` or `@` get a leading `'` so a stranger's text can't run as a formula. The file contains no keys, tokens, secrets or posting addresses. It is built in your browser, so a large export costs the Worker almost nothing.
- **Read over REST.** Create a **read key** on an inbox (its **Connect** tab) and a script can use the inbox as a queue:

  ```bash
  curl 'https://YOUR-WORKER.workers.dev/v1/inbox/INBOX_ID/messages?unread=1&limit=50' -H "Authorization: Bearer cmfr_…"
  curl -X PATCH 'https://YOUR-WORKER.workers.dev/v1/inbox/INBOX_ID/messages/MESSAGE_ID' \
    -H "Authorization: Bearer cmfr_…" -H "Content-Type: application/json" -d '{"read":true}'
  ```

  A page can hold fewer messages than `limit` (long ones are unpacked a few at a time), so follow `next_before` until it is `null`.

  Keys have a scope: a **send** key posts, a **read** key reads, and neither does the other's job. Read keys are for servers (no CORS) and expose senders' contact details, so keep them private.

## What you get

- **Inboxes**: one per form or app, each with its own address (`POST /v1/in/:id`), keys, allowed websites, limits and rules.
- **A mail client for them**: all-inboxes view, per-inbox view, unread / starred / spam, search, mark all read, reply, delete. Works on a phone.
- **Spam you can correct**: *Mark as spam* moves a message out of the inbox, *Not spam* brings a wrongly caught one back (it isn't relayed automatically; send it from the message). Failed signature checks can't be brought back.
- **No Cloudflare token needed to start.** Deploy, set a password, create an inbox, paste the snippet. That's it.
- **Rules** that drop, mark as spam, archive or route, on any header or body field.
- **Relays** under each inbox's **Relays** tab: email (Cloudflare Email or Resend), webhooks, chat and push, with automatic retries.
- **Ingest API**: JSON, `application/x-www-form-urlencoded`, `multipart/form-data` (a plain HTML `<form>` works) or `text/plain`.
- **Spam protection**: honeypot, Turnstile, origin allow-list, rate limits, a daily cap (and on website forms, at most 20 messages a day from one visitor), and check and spam rules. Blocked messages go to **Spam**, not to you.
- **Insights**: volume over time, what was blocked, how email copies went, top websites and countries.
- Light and dark mode.

## On your phone

[PostSink app](https://github.com/PostSink/postsink-app) is an Android app for your instance: enter its address, sign in,
and use the same inboxes. Download the APK from its [latest release](https://github.com/PostSink/postsink-app/releases/latest).

### Notifications on your phone (optional)

Your Worker can send the app a notification when a message arrives, and when a relay fails for good, through Firebase Cloud
Messaging (free). It sends nothing, and the app offers nothing, until you give it a Firebase project of your own. You don't
need to build the app: it starts Firebase with the project your Worker names, so the published app works as it is.

1. In the [Firebase console](https://console.firebase.google.com) create a project, and add an *Android* app to it with the
   package name `com.hkware.postsink`. Skip the SHA-1 and the `google-services.json` download for now.
2. Under **Project settings → Service accounts**, **Generate new private key**, and keep the whole file as a Worker secret:

   ```bash
   npx wrangler secret put FCM_SERVICE_ACCOUNT < the-key.json
   ```

   Then delete the file. Anyone holding it can send notifications to every phone that uses your project.
3. Under **Project settings → General → Your apps**, copy the four values of that Android app (the `google-services.json`
   has them too: `current_key` is the API key, `mobilesdk_app_id` the app ID, `project_number` the sender ID) as a Worker
   variable, **`FCM_CLIENT_CONFIG`**:

   ```json
   {"apiKey": "AIza...", "appId": "1:1234567890:android:abc123", "messagingSenderId": "1234567890", "projectId": "your-project"}
   ```

   These identify your project to the app and are not secret. The Worker hands them to the app when you connect it;
   the app saves them, restarts, and from then on uses your project instead of the one it was built with. Signing in to another
   server, or to PostSink Cloud, switches it back. The `projectId` must be the one of the service account, or they are ignored.

If you build the app yourself instead, you can bake the project in with its own `google-services.json` (see the
[app's README](https://github.com/PostSink/postsink-app#notifications)), and leave `FCM_CLIENT_CONFIG` out.

The app asks once after you sign in, and in its settings you choose what to hear about, which inboxes, and whether a
notification shows the sender and subject (that text passes through Google). A phone stops being sent anything when it signs
out, when the password is changed, or after 30 days without opening the app. Your five newest phones are kept. For alerts
without Firebase, add an **ntfy** relay to an inbox.

## Deploy

1. Click **Deploy to Cloudflare** above. The form lets you name the Worker and D1 database. There are no secrets to enter.

   Everything else is set up from the dashboard (your password on first launch, retention under *Settings*) or, for Zero Trust, as Worker variables afterwards: see [Zero Trust](#gate-the-dashboard-with-zero-trust).
   The D1 database is created during the deploy, and the Worker creates its own tables on the first request (no migration step to run). A cron trigger runs every minute to make the retries that are due and, about twice a day, to purge old messages. Cloudflare limits how many cron triggers an account can have; if the deploy refuses it, delete `triggers` from `wrangler.jsonc`: purging still happens while there is traffic, but only the immediate retry is made.
2. Open your Worker URL.

   **Choose your password.** The first screen asks you to pick one (at least 12 characters). Do it right after deploying: until a password is set, whoever opens the page first chooses it. An unclaimed dashboard can't do anything harmful, but you'd be locked out of your own instance. The password is stored as a salted hash in your D1 database, and you can change it from the sign-in screen with the [`ADMIN_PASSWORD` secret](#forgot-or-want-to-change-your-password). If you'd rather nobody else could be first, set that secret before opening the page.

   **Create your first inbox.** Name it and enter your website. You get a snippet to paste into your site straight away, and you're live. The last screen asks if you'd also like email copies: *Open inbox* skips it, *Yes, set up email* takes you to the inbox's Relays tab.

### Relay by email (optional)

Add it per inbox, under *Inbox settings → Relays → Add relay → Email*. Choose who sends: **Cloudflare Worker** or **Resend**. The **From** part (domain and sender name) is the same for both and shared by every address of the inbox; only the **To** part depends on the provider. A provider that isn't set up shows **Set up Cloudflare Worker** / **Set up Resend**, which takes you to *Account settings* and brings you straight back when you're done.

#### With the Cloudflare Worker

Mail goes out through this Worker's own `send_email` binding, so there is no token to create and nothing to connect. You write down what you use, and Cloudflare itself refuses anything it shouldn't send.

1. **Domains** (*Account settings → Cloudflare Worker*). Add the domain you send from, such as `example.com`. PostSink looks at its DNS (the SPF record with `include:_spf.mx.cloudflare.net`, and the `cf2024-1._domainkey` DKIM record that Cloudflare adds when you onboard the domain under *Email Sending*) and shows what is missing; **Check again** looks once more. The domain is kept whatever the answer, and PostSink never asks whether you own it: if you don't, Cloudflare refuses the first send and the failed copy says so.
2. **Emails.** Add the addresses copies go to. They aren't checked when you add them.
3. **Send a test.** Every domain and every address starts as *Pending*, and an inbox can only use one that has had a test email delivered. **Send test** on a domain sends a short email from `postsink@your-domain` to an address you pick (one from the list, or a new one, which is added); if it is delivered, both are *Tested*. **Send test** on another address then sends to it from a domain that already works. A test that fails says what to do, and shows a button to the right page in Cloudflare:
   - **Not on Cloudflare:** the domain's name servers aren't Cloudflare's, so it can't be one of your domains here. Add it to your Cloudflare account first.
   - **Not onboarded:** the domain is on Cloudflare, but Email Sending isn't set up for it in the account this Worker runs in (or it is in a different Cloudflare account). The button opens *Email Sending* to onboard it.
   - **Address not verified:** on Workers Free, Cloudflare only sends to verified addresses. The button opens *Email Routing → Destination addresses*. PostSink doesn't ask which plan you're on; the test finds out.
   **Stats** on a domain or an address opens a drawer: whether it is tested (and what to fix if not), how many emails went through it (delivered, failed, last 30 days), the last failure, and which inboxes use it. It is counted from the messages already stored, so nothing extra is recorded.
4. **From:** in *Inbox settings → Relays → Email sender*, choose a tested domain and a sender name (`contact@example.com`). It is shown whether or not an email relay exists yet. Only tested domains are listed, and a `workers.dev` address can't be a sender.
5. **To:** *Add relay → Email* lists the addresses that have had a test delivered. A new relay receives nothing until a relay rule (the inbox's **Rules** tab) sends messages to it.

#### With Resend

1. **Connect Resend** (*Account settings → Resend*). Click **Create API key on Resend**, paste the key and it is checked by itself. Use *Full access* so PostSink can list your domains; a *Sending access* key also works, you just type the sender domain yourself. A `RESEND_API_KEY` Worker secret works too and takes precedence.
2. **From:** pick a domain that is verified in your Resend account (domains that aren't are marked, with a link to verify them) and a sender name.
3. **To:** any address. Resend doesn't need recipients verified one by one, so there is no verify step.

Already run a server that answers the way Resend's API does? Under *Account settings → Resend*, choose **Set the API address**, enter its address (`https://mail.example.com`) and its key. Requests go there instead of Resend, with the same sender domain list, and the key is only ever sent to that address. It has to be https (plain http is accepted only for a name or address on your own network), and a redirect is refused. With a `RESEND_API_KEY` secret, set `RESEND_API_URL` beside it; a secret key is never sent to an address saved from the dashboard.

**Choose which messages are emailed.** Set an address to *Only by rule* and add a relay rule such as `body.message` contains `quote`. **Send a test** and **Email a copy now** send regardless of the rules.

A relay never blocks a message. The visitor is told "sent" once the message is in the inbox; the email goes out afterwards, and if it fails the message shows the reason, is [retried](#relays), and has a **Retry now** button.

#### Large messages (R2)

Optional. By default messages live in D1. If your Cloudflare account has R2, server inboxes can take messages up to 1 MB, and those still over 16 KB once compressed are kept in a bucket instead of the database.

1. `npx wrangler r2 bucket create postsink-messages`
2. In `wrangler.jsonc`, take the comment marks off the `r2_buckets` line, then commit and push (or `npm run deploy`).
3. Switch it on under *Account settings → Inbox defaults → Large messages*.
4. Raise **Max length per field** on inboxes that should take long text (new webhook inboxes start high enough).

Website forms stay at 64 KB. Deleting messages also deletes their objects, within a minute. Removing the binding later leaves those messages unreadable until it is back. Reading a 1 MB message takes more CPU than the Workers Free plan's 10 ms may allow.

#### Faster retries (Queues)

Optional. Without it, the every-minute cron makes the retries, 5 a run, so a long outage at one webhook can hold up the rest. With a queue, each retry comes back on its own when it is due. The cron keeps running as a backstop, and a retry is never sent twice.

1. `npx wrangler queues create postsink-relay-retries`
2. In `wrangler.jsonc`, take the comment marks off the `queues` block, then commit and push (or `npm run deploy`).

Each retry uses about three queue operations. Workers Free includes 10,000 a day and Workers Paid a million a month.

**Your own domain.** After deploying, add a custom domain to the Worker in the Cloudflare dashboard (Workers → your Worker → Settings → Domains & Routes). Snippets switch to the new address automatically. You can also try putting it in the deploy command field when deploying: `npm run deploy -- --domain forms.example.com` (needs a domain in your Cloudflare account; not verified against the deploy form).

### Undo a bad change (D1 Time Travel)

D1 keeps a point-in-time history of your database: 30 days on Workers Paid, 7 on Free. If a bad deploy or a mistaken bulk delete damages it, you can put it back.

1. Find the moment just before it went wrong (Unix seconds or RFC 3339): `npx wrangler d1 time-travel info postsink-inbox-db --timestamp=2026-12-01T09:00:00Z`
2. Restore to it: `npx wrangler d1 time-travel restore postsink-inbox-db --timestamp=2026-12-01T09:00:00Z`

The restore overwrites the database in place, and anything written after that moment is lost. It prints the bookmark of the state it replaced, so `npx wrangler d1 time-travel restore postsink-inbox-db --bookmark=<that bookmark>` undoes it. Messages kept in R2 are not part of it.

## Upgrading from ContactMeForReal

Run `npm run update` as below. Your database upgrades itself on the first request, and nothing is lost:

- Every form becomes an inbox, with its stored messages (all marked as read).
- Every form that emailed a verified receiver keeps emailing it: that address becomes the inbox's email copy, with the same sender. Switch it off per inbox whenever you like.
- The public address (`/v1/send/:id`), API keys (`cmfr_…`) and responses are unchanged, so forms already on your sites keep working. Subjects that use `{{mapping}}` still work (`{{inbox}}` is the new name).
- Old "failed" deliveries show up as received messages with a *copy failed* note.

## Updating

The Deploy button copies this project into **your own GitHub account** as a new repository. That copy has no link back to this one, so it doesn't update itself. To get the latest version, run one command in your copy. Your inboxes, messages and settings live in your database and are not touched.

> **Updating to the version with relays is one-way.** Messages received afterwards are stored in a new form that older versions show as blank. To keep a way back, export the database first: `npx wrangler d1 export DB --remote --output backup.sql`.

```
git clone https://github.com/<you>/<your-copy>      # once
cd <your-copy>
npm run update
```

It downloads the latest version, lays it over your files, and keeps your Worker name and database. Then review and publish:

```
git diff
git add -A && git commit -m "Update PostSink" && git push
```

Pushing rebuilds your Worker, usually within a minute.

- **First time on an older copy:** if `npm run update` says the command doesn't exist, run this once instead, from your project folder: `curl -fsSL https://raw.githubusercontent.com/PostSink/postsink/main/scripts/update.mjs | node -`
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
`422 {"error":{"code","message"}}` turned away by a check (the message is the check's own, safe to show users) · `429` rate/daily limit, or `visitor_daily_limit` on a website form (+`Retry-After`).
A failed email copy is **not** an error here: the message is stored and you see it in the dashboard.

In the dashboard, the visitor's `name` field becomes the sender, their email (the *Visitor email field*, `email` by default) becomes the reply address, and a field called `message` (or `body`, `comments`…) is shown as the text, with every other field listed under it.

## Security model

Public form endpoints can't be made "secret" — anything in a browser can be copied. So the layers are honest about what they stop:

| Layer | Stops | Mode |
| --- | --- | --- |
| **API key** (hashed, per inbox, revocable) | Anyone without your backend's secret | server |
| **Origin allow-list + CORS** (exact or `https://*.example.com`, never `*`) | Other *websites* and browsers embedding your endpoint. **Not** `curl`, which can fake `Origin`. | browser |
| **Spam trap** (a hidden field, kept as a spam rule) | Naive form-filling bots (they get a fake success; it's stored, never relayed) | browser |
| **Cloudflare Turnstile** (per-inbox secret) | Scripts that copied the endpoint from dev tools — the only control that does | browser |
| **Rate limits** — at the edge (300 a minute per inbox, and per visitor on website forms; counted per Cloudflare location), per visitor/key, and a daily cap | Floods | both |
| **Rules** — drop, check, spam or archive on any header or body field: required fields, lengths, links, words, email domains, IP addresses | Junk, and anything else you can describe | both |
| **Sanitisation** | Header injection (CR/LF stripped from subject/names), HTML injection (every value escaped in relayed email, rendered as plain text in the dashboard), prototype pollution, oversized bodies (64 KiB / 50 fields), bidi/control characters | both |
| **Relayed email: From = your domain, submitter in Reply-To** | DMARC failures / spoofing | both |
| **Verified recipients (Workers Free)** | Relaying email to an address you don't control: Cloudflare only sends to addresses whose owner clicked its verification link | both |

Dashboard: salted PBKDF2 password hash in D1, HMAC-signed `HttpOnly; Secure; SameSite=Strict` session bound to that hash and to the optional `ADMIN_PASSWORD` secret (changing either logs everyone else out), a first-password-wins setup (an unclaimed instance has no token and can't act on anything), login throttling (bursts turned away at the edge, then per visitor and instance-wide, where only attempts a visitor's own limit let through count toward the instance-wide one, and an IPv6 visitor is its /64; recovery with `ADMIN_PASSWORD` has its own limit), same-origin check on writes, strict CSP. IP addresses are stored only as a salted HMAC. Rate-limited and unauthenticated requests are not stored (they'd amplify an attack into D1 writes). Message text is only ever shown as plain text in the dashboard. Plain http is accepted only from your own machine or network (localhost, one-word and `.lan`/`.local` names, private addresses); anywhere else a page is sent to https and anything else is refused, and https answers carry HSTS.

### Gate the dashboard with Zero Trust

1. Zero Trust → Access → Applications → **Self-hosted**, add your Worker's hostname with an *Allow* policy for you. Copy the **AUD tag**.
2. Add a second application for `YOUR-WORKER.workers.dev/v1` with a **Bypass** policy, so your forms keep working.
3. In the Worker's *Settings → Variables and Secrets*, add the variables `ACCESS_TEAM_DOMAIN` (e.g. `acme.cloudflareaccess.com`) and `ACCESS_AUD`. They survive redeploys (`keep_vars`).

When both are set the Worker verifies the Access JWT's signature, issuer, audience and expiry on every admin request, and password login is disabled.

### A separate address for your forms

You can give inboxes their own host, like `in.example.com`, that takes posted messages and nothing else. Add it to the Worker as a custom domain, then add the variable `INGEST_HOST` with that host name. An inbox's address becomes `https://in.example.com/<inbox id>` (the old `/v1/in/<inbox id>` still works on both hosts), and the dashboard shows the new one. That host serves no dashboard, no pages and no reading API, so you can put it behind different rules from the dashboard's.


### Master key

`MASTER_KEY` is an optional Worker secret that signs dashboard sessions and encrypts the credentials PostSink stores (Resend key, relay addresses and bot tokens, signing and Turnstile secrets). Without it, that key is a random value kept in D1, so a copy of your database holds the key to its own secrets. With it, the key is only in your Worker's secrets.

1. Make a long random value, for example with `openssl rand -base64 32`, and keep a copy somewhere safe.
2. Add it as a **Secret** named `MASTER_KEY` (Worker → **Settings → Variables and Secrets**, or `npx wrangler secret put MASTER_KEY`), and deploy.

Everything stored before keeps working: it is read with the old key and sealed again under the master key in the background. Setting it signs everyone out of the dashboard once. **Keep it**: if you remove or change `MASTER_KEY` later, stored credentials can't be read and have to be entered again. To change it, put the old value in `MASTER_KEY_PREVIOUS` and the new one in `MASTER_KEY`, wait a day, then remove `MASTER_KEY_PREVIOUS`.

## Forgot or want to change your password?

Your Worker also accepts a second password, the `ADMIN_PASSWORD` secret. Only someone with your Cloudflare account can set it, so you can always get back in.

1. In Cloudflare, open your Worker → **Settings → Variables and Secrets**, add or replace a **Secret** named `ADMIN_PASSWORD` (at least 12 characters), and deploy. Or `npx wrangler secret put ADMIN_PASSWORD`.
2. On the sign-in screen, choose **Forgot password?** and enter it. Fill in a new password to replace your saved one, or leave
   that empty to just sign in.

- It works **alongside** your saved password, not instead of it. Keep it, or delete it once you're back in.
- Changing either one signs out every device.
- A secret shorter than 12 characters, or one that looks like a placeholder, isn't used.
- Set before the first visit, it replaces the setup screen, so a stranger can't claim a new deployment.
- Your inboxes, messages and Cloudflare connection are not touched.

If someone else set the saved password first, sign in with the secret and change it. Or clear it, and the setup screen comes back (with the secret set, you just sign in with that):

```bash
npx wrangler d1 execute DB --remote --command "DELETE FROM settings WHERE key = 'admin_password_hash'"
```

## Local development

```bash
npm install
npm run dev                       # Worker :8787 (local D1, simulated email) + dashboard :5173
npm test && npm run check
```

Open <http://localhost:5173>. The first screen asks you to pick a password, and you're in. The local database lives in `.wrangler/state` and creates its own tables on first request; delete that folder to start fresh.

Locally, `send_email` is simulated: nothing is delivered. Wrangler prints each relayed email in the terminal and writes it to `.wrangler/tmp/email`. Inboxes themselves work fully offline. Pasting a real Cloudflare token on the Connect page works locally too: domains and verified addresses come from your real account.

## Layout

```
worker/      Hono Worker: ingest, admin API, auth, rules, relays and retries, accounts, storage, self-migrating schema
src/         React mail client (Vite, Tailwind v4, shadcn/ui, Recharts, TanStack Query)
shared/      Types shared by both
migrations/  D1 schema v1 (later versions are in worker/schema.ts: they have to inspect the tables first)
```

## Limits worth knowing

- Cloudflare's per-zone burst limits still apply to relayed email.
- The Workers Free plan allows 10 ms CPU/request; the code avoids heavy hashing for that reason (hence the modest PBKDF2 cost on the password hash, 20,000 iterations).
- Attachments/file uploads are intentionally ignored.

MIT licensed.
