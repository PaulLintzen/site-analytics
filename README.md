# site-analytics

Privacy-first analytics for [my portfolio site](https://paullintzen.github.io/), running as a single Cloudflare Worker.

- **QR code scan alerts:** my printed QR code points at the Worker, which redirects to the site and posts a Discord alert with location and device.
- **Visit counting by source:** every page loads a small beacon script, and each visit is labeled `qr`, the referring site (e.g. `linkedin.com`), or `direct`.
- **Unique visitors per day and per month,** without storing IP addresses.
- **Discord summaries:** daily and monthly reports, plus a token-protected JSON stats endpoint.

## How it works

```
QR code ──> /r ──302──> portfolio site (?src=qr) ──> /t.js loads ──> POST /hit ──> KV counters
   │                                                                                      │
   └──> Discord scan alert                                  daily / monthly cron ──> Discord summary
```

| Route | Purpose |
| --- | --- |
| `GET /r?c=<tag>` | QR redirect + Discord alert. `c` labels which printed code was scanned. |
| `GET /t.js` | Tracking script for the site. Counts one visit per browser session. |
| `POST /hit` | Beacon endpoint. Only accepts requests from the site's origin. |
| `GET /stats?token=…&days=30` | Daily visits and unique visitors by source. |
| `GET /stats?token=…&month=YYYY-MM` | Monthly visits and true monthly unique visitors. |

## Privacy

- IP addresses are never stored. A visitor is identified by `SHA-256(salt + date + IP + user agent)`, which can't be reversed and resets every day (and separately every month), so visits can't be linked across periods.
- The salt is a Worker secret, so the hashes can't be brute-forced by trying every IPv4 address.
- Visitor hashes expire automatically from KV (2 days for daily, 35 days for monthly).
- Bots and link previewers are filtered out.

## Setup

```sh
npx wrangler login
npx wrangler kv namespace create STATS        # paste the id into wrangler.toml
npx wrangler secret put DISCORD_WEBHOOK_URL
npx wrangler secret put STATS_TOKEN           # any long random string
npx wrangler deploy
```

Then add this to every page of the site:

```html
<script src="https://site-analytics.<your-subdomain>.workers.dev/t.js" defer></script>
```

Optional: create a `SEEN` KV namespace to dedupe repeat QR scans, and use a custom domain. Both are described in `wrangler.toml`.

## Limits

- Counts are UTC days and months.
- KV has no atomic increment, so simultaneous hits can occasionally drop a count. That's fine at portfolio traffic.
- Uniques are approximate: identical devices on the same network merge, and someone switching networks counts twice.
- A new visitor uses about 5 KV writes, so the free tier (1,000 writes a day) covers roughly 200 new visitors a day.
