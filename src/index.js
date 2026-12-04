/**
 * Site analytics Worker
 *
 * The QR code points here (e.g. https://qr.<your-domain>/r or the workers.dev URL).
 * Every scan:
 *   1. immediately 302-redirects the visitor to the portfolio site
 *   2. posts a Discord embed in the background (doesn't slow the redirect)
 *
 * It also counts general site visits:
 *   GET  /t.js   - the tracking script the site loads on every page (src/tracker.js)
 *   POST /hit    - beacon from every page: tallies visits and unique visitors
 *                  per day by source (qr | referring site | direct)
 *   GET  /stats  - JSON totals, requires ?token=<STATS_TOKEN>
 *                  &days=30 (daily breakdown) or &month=YYYY-MM (monthly uniques)
 *   cron         - daily Discord summary of yesterday, monthly summary of last month
 *
 * Secrets / vars (see wrangler.toml):
 *   DISCORD_WEBHOOK_URL  - secret, set with `wrangler secret put DISCORD_WEBHOOK_URL`
 *   STATS_TOKEN          - secret, any random string; guards /stats and salts visitor hashes
 *   SITE_URL             - where to send the visitor; its origin is the only one allowed to POST /hit
 *   STATS (KV)           - visit counters
 *   SEEN (optional KV)   - dedupe repeat scans from the same IP for a few minutes
 */

import { trackerScript } from "./tracker.js";

const DEDUPE_TTL_SECONDS = 600; // ignore repeat scans from same IP for 10 min

// Link previewers / crawlers that "open" the URL without a human scanning it
const BOT_UA = /bot|crawler|spider|preview|slurp|facebookexternalhit|discord|slack|whatsapp|telegram|curl|wget|python-requests|headless/i;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/t.js") {
      return new Response(trackerScript(url.origin), {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "public, max-age=3600",
          "access-control-allow-origin": "*",
        },
      });
    }
    if (url.pathname === "/hit") return handleHit(request, env);
    if (url.pathname === "/stats") return handleStats(url, env);

    // Optional tag so different printed codes can be told apart:
    //   /r?c=career-fair   /r?c=resume-print
    const campaign = (url.searchParams.get("c") || "default").slice(0, 40);

    const target = new URL(env.SITE_URL);
    target.searchParams.set("src", "qr");
    const redirect = Response.redirect(target.toString(), 302);

    // Only GET/HEAD on the redirect path count as scans
    if (url.pathname !== "/r" || !["GET", "HEAD"].includes(request.method)) {
      return redirect;
    }

    const ua = request.headers.get("user-agent") || "";
    if (BOT_UA.test(ua)) return redirect;

    ctx.waitUntil(notify(request, env, campaign, ua).catch(() => {}));
    return redirect;
  },

  // Cron triggers (see wrangler.toml): daily summary of yesterday, monthly
  // summary of last month. All dates are UTC.
  async scheduled(event, env, ctx) {
    if (event.cron === MONTHLY_CRON) {
      const now = new Date();
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
        .toISOString().slice(0, 7); // YYYY-MM
      const visits = await tally(env, "count:", `${month}-01`, `${month}-31`);
      const uniques = await tally(env, "muniq:", month, month);
      const label = new Date(`${month}-01T00:00:00Z`)
        .toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
      ctx.waitUntil(postSummary(env, `🗓️ ${label}`, visits, uniques, 0x805ad5, true));
    } else {
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const visits = await tally(env, "count:", yesterday, yesterday);
      const uniques = await tally(env, "uniq:", yesterday, yesterday);
      ctx.waitUntil(postSummary(env, `📊 ${yesterday}`, visits, uniques, 0x38a169, false));
    }
  },
};

const MONTHLY_CRON = "0 15 1 * *"; // must match wrangler.toml

async function postSummary(env, heading, visits, uniques, color, postIfEmpty) {
  if (visits.total === 0 && !postIfEmpty) return;

  const lines = Object.entries(visits.bySource)
    .sort((a, b) => b[1] - a[1])
    .map(([src, n]) => `**${src}**: ${uniques.bySource[src] || 0} unique · ${n} visits`);

  await fetch(env.DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "Site Stats",
      allowed_mentions: { parse: [] },
      embeds: [{
        title: `${heading}: ${uniques.total} unique visitor${uniques.total === 1 ? "" : "s"} (${visits.total} visits)`,
        description: lines.join("\n") || "No visits.",
        color,
      }],
    }),
  });
}

// ---------- visit counting ----------

async function handleHit(request, env) {
  const siteOrigin = new URL(env.SITE_URL).origin;
  const origin = request.headers.get("origin");
  const ua = request.headers.get("user-agent") || "";

  // Only accept beacons from the real site and from non-bots. Always 204 so
  // nothing useful leaks to someone poking at the endpoint.
  if (request.method !== "POST" || origin !== siteOrigin || BOT_UA.test(ua)) {
    return new Response(null, { status: 204 });
  }

  let body = {};
  try { body = JSON.parse(await request.text()); } catch {}

  const source = classifySource(body, siteOrigin);
  const day = new Date().toISOString().slice(0, 10); // UTC date
  await increment(env, `count:${day}:${source}`);

  // Unique visitors per day. The raw IP is never stored: it's hashed with the
  // user agent (so people sharing campus/office wifi still count separately),
  // the date (so visitors can't be linked across days) and a secret salt (so
  // the hash can't be reversed by brute-forcing the IPv4 space).
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const visitor = await sha256(`${env.STATS_TOKEN}:${day}:${ip}:${ua}`);
  const seenKey = `seen:${day}:${visitor}`;
  if (!(await env.STATS.get(seenKey))) {
    // Expire after 2 days; only needed to dedupe within the same UTC day
    await env.STATS.put(seenKey, "1", { expirationTtl: 172800 });
    // A visitor is attributed to the source of their first visit that day
    await increment(env, `uniq:${day}:${source}`);
  }

  // Unique visitors per month: same idea, but the hash uses the month, so a
  // visitor is counted once per month no matter how many days they return.
  const month = day.slice(0, 7);
  const monthVisitor = await sha256(`${env.STATS_TOKEN}:${month}:${ip}:${ua}`);
  const monthSeenKey = `mseen:${month}:${monthVisitor}`;
  if (!(await env.STATS.get(monthSeenKey))) {
    // Keep until a few days after the month ends
    await env.STATS.put(monthSeenKey, "1", { expirationTtl: 35 * 86400 });
    // Attributed to the source of their first visit that month
    await increment(env, `muniq:${month}:${source}`);
  }

  return new Response(null, { status: 204 });
}

function classifySource(body, siteOrigin) {
  if (body.src === "qr") return "qr";
  try {
    const ref = new URL(body.ref);
    if (ref.origin !== siteOrigin) {
      // Group by host, e.g. "linkedin.com", "github.com"
      return ref.hostname.replace(/^(www|m|l|lm)\./, "").slice(0, 60);
    }
  } catch {}
  return "direct"; // typed URL, bookmark, or referrer stripped
}

// KV has no atomic increment; a lost count under simultaneous hits is fine at
// portfolio traffic. The count is mirrored in metadata so list() returns it
// without a get() per key.
async function increment(env, key) {
  const n = (parseInt(await env.STATS.get(key), 10) || 0) + 1;
  await env.STATS.put(key, String(n), { metadata: { n } });
}

async function handleStats(url, env) {
  if (!env.STATS_TOKEN || url.searchParams.get("token") !== env.STATS_TOKEN) {
    return new Response("Not found", { status: 404 });
  }
  // ?month=2026-11 -> true monthly uniques for that month
  const month = url.searchParams.get("month");
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const visits = await tally(env, "count:", `${month}-01`, `${month}-31`);
    const uniques = await tally(env, "muniq:", month, month);
    return Response.json({ month, visits, uniques: { total: uniques.total, bySource: uniques.bySource } }, {
      headers: { "cache-control": "no-store" },
    });
  }

  const days = Math.min(parseInt(url.searchParams.get("days"), 10) || 30, 365);
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);

  const visits = await tally(env, "count:", from, to);
  // Daily uniques summed over the range: someone who visits on 3 different
  // days counts 3 times here.
  const uniques = await tally(env, "uniq:", from, to);
  return Response.json({ from, to, visits, uniques }, {
    headers: { "cache-control": "no-store" },
  });
}

// Sum counters with a given prefix between two YYYY-MM-DD dates (inclusive)
async function tally(env, prefix, from, to) {
  const bySource = {};
  const byDay = {};
  let total = 0;
  let cursor;

  do {
    const page = await env.STATS.list({ prefix, cursor });
    for (const { name, metadata } of page.keys) {
      const [, day, source] = name.split(":");
      if (day < from || day > to) continue;
      const n = metadata?.n || 0;
      bySource[source] = (bySource[source] || 0) + n;
      byDay[day] = (byDay[day] || 0) + n;
      total += n;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return { total, bySource, byDay };
}

async function notify(request, env, campaign, ua) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";

  // Dedupe (only if a KV namespace is bound). Store a hash, not the raw IP.
  if (env.SEEN) {
    const key = `scan:${await sha256(ip)}`;
    if (await env.SEEN.get(key)) return;
    await env.SEEN.put(key, "1", { expirationTtl: DEDUPE_TTL_SECONDS });
  }

  const cf = request.cf || {};
  const location = [cf.city, cf.region, cf.country].filter(Boolean).join(", ") || "Unknown";
  const localTime = cf.timezone
    ? new Date().toLocaleString("en-US", { timeZone: cf.timezone, dateStyle: "medium", timeStyle: "short" })
    : null;

  const payload = {
    username: "QR Scanner",
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: "📱 Someone scanned your QR code",
        color: 0x2b6cb0,
        fields: [
          { name: "Location", value: location, inline: true },
          { name: "Device", value: describeDevice(ua), inline: true },
          { name: "Code", value: `\`${campaign}\``, inline: true },
          ...(localTime ? [{ name: "Their local time", value: localTime, inline: true }] : []),
          ...(cf.asOrganization ? [{ name: "Network", value: String(cf.asOrganization).slice(0, 100), inline: true }] : []),
        ],
        timestamp: new Date().toISOString(),
      },
    ],
  };

  await fetch(env.DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function describeDevice(ua) {
  const os =
    /iPhone/.test(ua) ? "iPhone" :
    /iPad/.test(ua) ? "iPad" :
    /Android/.test(ua) ? "Android" :
    /Mac OS X/.test(ua) ? "Mac" :
    /Windows/.test(ua) ? "Windows" :
    /Linux/.test(ua) ? "Linux" : "Unknown device";
  const browser =
    /EdgA?\//.test(ua) ? "Edge" :
    /CriOS|Chrome\//.test(ua) ? "Chrome" :
    /FxiOS|Firefox\//.test(ua) ? "Firefox" :
    /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${os} · ${browser}` : os;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
