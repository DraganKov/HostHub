// Builds e/<event id>/index.html for upcoming events: a tiny page with Open Graph tags, so a shared link shows the
// event's title, date and place in previews, and sends people on to the event in the app (#event/<id>).
// Run by .github/workflows/share-pages.yml. Reads the public Supabase URL and anon key from config.js.
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const cfgText = await readFile(new URL("config.js", root), "utf8");
const pick = (k) => (cfgText.match(new RegExp(k + '\\s*:\\s*"([^"]+)"')) || [])[1];
const SUPABASE_URL = process.env.SUPABASE_URL || pick("SUPABASE_URL");
const KEY = process.env.SUPABASE_KEY || pick("SUPABASE_KEY");
const SITE = process.env.SITE_URL || "https://dragankov.github.io/HostHub/";
const SITE_NAME = process.env.SITE_NAME || "Airsoft Hub";
const TZ = process.env.SITE_TZ || "America/Toronto";
if (!SUPABASE_URL || !KEY) throw new Error("Missing SUPABASE_URL or SUPABASE_KEY");

const since = new Date(Date.now() - 2 * 864e5).toISOString();
const url = `${SUPABASE_URL}/rest/v1/events?select=id,title,description,starts_at,ends_at,venue,city,cancelled&starts_at=gte.${encodeURIComponent(since)}&order=starts_at&limit=2000`;
const res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
if (!res.ok) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
const events = await res.json();

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const one = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…");
const when = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })
  .format(new Date(iso)).replace(/[  ]/g, " ");
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function page(e) {
  const title = (e.cancelled ? "Cancelled: " : "") + one(e.title);
  const place = [one(e.venue), one(e.city)].filter(Boolean).join(", ");
  const summary = [when(e.starts_at), place].filter(Boolean).join(" · ");
  const desc = clip([summary, one(e.description)].filter(Boolean).join(". "), 280);
  const self = `${SITE}e/${e.id}/`, app = `${SITE}#event/${e.id}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | ${esc(SITE_NAME)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(self)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(self)}">
<meta property="og:image" content="${esc(SITE)}og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(SITE_NAME)}">
<meta name="twitter:card" content="summary_large_image">
<script>location.replace(${JSON.stringify(app)})</script>
<style>body{background:#16181b;color:#e8e9eb;font:16px/1.5 system-ui,sans-serif;margin:0}main{max-width:520px;margin:15vh auto;padding:0 16px}a{color:#ff7a3d}</style>
</head>
<body><main><h1>${esc(title)}</h1><p>${esc(summary)}</p><p><a href="${esc(app)}">Open the event in ${esc(SITE_NAME)}</a></p></main></body>
</html>
`;
}

const dir = new URL("e/", root);
await mkdir(dir, { recursive: true });
const keep = new Set();
let wrote = 0;
for (const e of events) {
  if (!ID.test(e.id)) continue;
  keep.add(e.id);
  const d = new URL(`${e.id}/`, dir), f = new URL("index.html", d), html = page(e);
  let old = null;
  try { old = await readFile(f, "utf8"); } catch { /* new page */ }
  if (old !== html) {
    await mkdir(d, { recursive: true });
    await writeFile(f, html);
    wrote++;
  }
}
let removed = 0;
for (const name of await readdir(dir)) {
  if (ID.test(name) && !keep.has(name)) {
    await rm(new URL(`${name}/`, dir), { recursive: true, force: true });
    removed++;
  }
}
console.log(`${events.length} events, ${wrote} pages written, ${removed} removed`);
