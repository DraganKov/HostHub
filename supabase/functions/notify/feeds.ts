// Reads a field's public accounts: YouTube channels, Bluesky, Mastodon, website feeds (RSS/Atom) and X.
// Everything is stored as plain text; no pictures are copied or loaded from other sites.
import { XMLParser } from "npm:fast-xml-parser@5.12.1";
import type { Fetch } from "./providers.ts";

export interface Source {
  id: string; kind: "youtube" | "bluesky" | "mastodon" | "rss" | "x"; target: string; resolved: string | null;
  etag: string | null; last_modified: string | null; cursor: string | null; primed: boolean; field_id: string; app_url: string;
}
export interface FeedItem { id: string; url?: string | null; title?: string; body?: string; posted_at?: string | null }
export interface FeedResult {
  ok: boolean; detail?: string; resolved?: string | null; etag?: string | null; lastModified?: string | null;
  cursor?: string | null; posts: FeedItem[];
}
export interface FeedOpts {
  xToken?: string;
  allowPrivate?: boolean; // local tests only
  bases?: { youtube?: string; bluesky?: string; x?: string };
}

const UA = "AirsoftHubFeedReader/1.0 (+https://dragankov.github.io/HostHub/)";
const MAX_BYTES = 2_000_000;

// ---------- safe fetching ----------
export function publicUrl(u: string, allowPrivate = false): URL | null {
  let x: URL;
  try {
    x = new URL(u);
  } catch {
    return null;
  }
  if (x.protocol !== "https:" && x.protocol !== "http:") return null;
  if (x.username || x.password) return null;
  if (allowPrivate) return x;
  const h = x.hostname.toLowerCase().replace(/\.$/, "");
  if (!h.includes(".") || /^[0-9.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return null; // no bare names or IP addresses
  if (/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(h)) return null;
  if (x.port && x.port !== "80" && x.port !== "443") return null;
  return x;
}

class FeedError extends Error {}

async function readCapped(res: Response): Promise<string> {
  const len = Number(res.headers.get("content-length") ?? "0");
  if (len > MAX_BYTES) {
    await res.body?.cancel();
    throw new FeedError("The feed is too large (over 2 MB).");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new FeedError("The feed is too large (over 2 MB).");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  return new TextDecoder().decode(all);
}

// GET with redirects followed by hand, so every hop is checked. Returns the response and the final address.
export async function safeGet(f: Fetch, url: string, headers: Record<string, string>, allowPrivate = false): Promise<{ res: Response; url: string }> {
  let cur = url;
  for (let hop = 0; hop < 4; hop++) {
    const u = publicUrl(cur, allowPrivate);
    if (!u) throw new FeedError("That address isn't a public web address.");
    let res: Response;
    try {
      res = await f(u.toString(), { headers: { "User-Agent": UA, ...headers }, redirect: "manual", signal: AbortSignal.timeout(15000) });
    } catch (e) {
      throw new FeedError("Couldn't reach " + u.hostname + ": " + String((e as Error).message).slice(0, 120));
    }
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) throw new FeedError(`${u.hostname} answered with a redirect but no address.`);
      cur = new URL(loc, u).toString();
      continue;
    }
    return { res, url: u.toString() };
  }
  throw new FeedError("Too many redirects.");
}

// ---------- text ----------
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", hellip: "...", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : "";
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}
// HTML to plain text: paragraphs and line breaks become new lines, tags and scripts go.
export function htmlToText(s: string): string {
  return decodeEntities(String(s ?? "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, " "))
    .replace(/[ \t\f\v\xa0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
const clipText = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 3).trimEnd() + "...");
const httpUrl = (u: unknown) => (typeof u === "string" && /^https?:\/\/\S+$/.test(u.trim()) && u.length <= 500 ? u.trim() : null);

// ---------- XML feeds ----------
const parser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: "@_", textNodeName: "#text", parseTagValue: false, parseAttributeValue: false,
  trimValues: true, processEntities: true, htmlEntities: true, isArray: (name) => ["item", "entry", "link"].includes(name),
});
// deno-lint-ignore no-explicit-any
const txt = (v: any): string => {
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (Array.isArray(v)) return txt(v[0]);
  if (typeof v === "object") return txt(v["#text"] ?? "");
  return "";
};

export function parseXmlFeed(xml: string): FeedItem[] | null {
  // Drop any DOCTYPE (and its entity declarations) before parsing.
  const clean = xml.replace(/<!DOCTYPE[^[>]*(\[[\s\S]*?\])?\s*>/gi, "");
  // deno-lint-ignore no-explicit-any
  let doc: any;
  try {
    doc = parser.parse(clean);
  } catch {
    return null;
  }
  const out: FeedItem[] = [];
  const rss = doc?.rss?.channel ?? doc?.["rdf:RDF"];
  if (rss) {
    const items = rss.item ?? doc?.["rdf:RDF"]?.item ?? [];
    for (const it of items) {
      const link = httpUrl(txt(it.link));
      const guid = txt(it.guid) || link || "";
      const body = htmlToText(txt(it["content:encoded"]) || txt(it.description));
      const title = htmlToText(txt(it.title));
      const id = guid || (title + "|" + txt(it.pubDate));
      if (!id.trim()) continue;
      out.push({ id: id.slice(0, 300), url: link ?? httpUrl(guid), title: clipText(title, 200), body: clipText(body, 2000), posted_at: dateOf(txt(it.pubDate) || txt(it["dc:date"])) });
    }
    return out;
  }
  const feed = doc?.feed;
  if (feed) {
    for (const e of feed.entry ?? []) {
      // deno-lint-ignore no-explicit-any
      const links: any[] = e.link ?? [];
      const alt = links.find((l) => !l["@_rel"] || l["@_rel"] === "alternate") ?? links[0];
      const link = httpUrl(alt?.["@_href"]);
      const media = e["media:group"];
      const body = htmlToText(txt(e.content) || txt(e.summary) || txt(media?.["media:description"]));
      const title = htmlToText(txt(e.title));
      const id = txt(e.id) || link || "";
      if (!id.trim()) continue;
      out.push({ id: id.slice(0, 300), url: link, title: clipText(title, 200), body: clipText(body, 2000), posted_at: dateOf(txt(e.published) || txt(e.updated)) });
    }
    return out;
  }
  return null;
}
function dateOf(s: string): string | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// A website page that points to its feed: <link rel="alternate" type="application/rss+xml" href="...">.
export function discoverFeed(html: string, base: string): string | null {
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/rel=["']?alternate/i.test(tag) || !/type=["']?application\/(rss|atom)\+xml/i.test(tag)) continue;
    const href = /href=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href) continue;
    try {
      return new URL(decodeEntities(href), base).toString();
    } catch { /* try the next one */ }
  }
  return null;
}

// Posts that link back to this site came from here (an owner's announcement relayed out); don't bring them back in.
export function fromThisSite(item: FeedItem, appUrl: string): boolean {
  const mark = appUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
  if (!mark) return false;
  return [item.url, item.body, item.title].some((v) => typeof v === "string" && v.toLowerCase().includes(mark));
}

async function readXmlFeed(f: Fetch, url: string, s: Source, o: FeedOpts, discover: boolean): Promise<FeedResult> {
  const h: Record<string, string> = { Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, text/html;q=0.5" };
  const same = (s.resolved ?? s.target) === url;
  if (same && s.etag) h["If-None-Match"] = s.etag;
  if (same && s.last_modified) h["If-Modified-Since"] = s.last_modified;
  const { res, url: final } = await safeGet(f, url, h, o.allowPrivate);
  if (res.status === 304) {
    await res.body?.cancel();
    return { ok: true, posts: [] };
  }
  if (res.status === 404 || res.status === 410) {
    await res.body?.cancel();
    return { ok: false, detail: "Not found (" + res.status + "). Check the address.", posts: [] };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return { ok: false, detail: `The site answered ${res.status}.`, posts: [] };
  }
  const body = await readCapped(res);
  const items = parseXmlFeed(body);
  if (items) {
    return { ok: true, posts: items, etag: res.headers.get("etag"), lastModified: res.headers.get("last-modified"), resolved: final !== s.target ? final : null };
  }
  if (discover) {
    const feedUrl = discoverFeed(body, final);
    if (feedUrl && feedUrl !== url) {
      const r = await readXmlFeed(f, feedUrl, s, o, false);
      return { ...r, resolved: r.resolved ?? feedUrl };
    }
    return { ok: false, detail: "That page doesn't have a feed (RSS or Atom). Paste the feed's address instead.", posts: [] };
  }
  return { ok: false, detail: "That address isn't an RSS or Atom feed.", posts: [] };
}

// ---------- YouTube ----------
export function youtubeChannelId(html: string): string | null {
  const m = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/.exec(html) ??
    /"externalId":"(UC[A-Za-z0-9_-]{22})"/.exec(html) ?? /<meta itemprop="identifier" content="(UC[A-Za-z0-9_-]{22})"/.exec(html) ??
    /"channelId":"(UC[A-Za-z0-9_-]{22})"/.exec(html);
  return m ? m[1] : null;
}
async function readYoutube(f: Fetch, s: Source, o: FeedOpts): Promise<FeedResult> {
  const base = (o.bases?.youtube ?? "https://www.youtube.com").replace(/\/$/, "");
  let id = s.target.startsWith("UC") ? s.target : s.resolved;
  if (!id) {
    const { res } = await safeGet(f, `${base}/${encodeURI(s.target)}`, { "Accept-Language": "en", Accept: "text/html" }, o.allowPrivate);
    if (res.status === 404) {
      await res.body?.cancel();
      return { ok: false, detail: "YouTube has no channel " + s.target + ".", posts: [] };
    }
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, detail: `YouTube answered ${res.status} when looking up ${s.target}.`, posts: [] };
    }
    id = youtubeChannelId(await readCapped(res));
    if (!id) return { ok: false, detail: "Couldn't find that channel's ID. Paste the channel's address that has /channel/UC... in it.", posts: [] };
  }
  const r = await readXmlFeed(f, `${base}/feeds/videos.xml?channel_id=${id}`, { ...s, resolved: s.resolved ?? null }, o, false);
  // YouTube's feed sometimes answers 404 for a channel that exists; treat that as a temporary problem.
  return { ...r, resolved: id };
}

// ---------- Bluesky ----------
async function readBluesky(f: Fetch, s: Source, o: FeedOpts): Promise<FeedResult> {
  const base = (o.bases?.bluesky ?? "https://public.api.bsky.app").replace(/\/$/, "");
  const url = `${base}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(s.target)}&filter=posts_no_replies&limit=20`;
  const { res } = await safeGet(f, url, { Accept: "application/json" }, o.allowPrivate);
  const text = await readCapped(res);
  // deno-lint-ignore no-explicit-any
  let j: any = {};
  try {
    j = JSON.parse(text);
  } catch { /* handled below */ }
  if (!res.ok) {
    const msg = String(j?.message ?? "");
    if (res.status === 400 && /not found|could not find|unable to resolve/i.test(msg)) return { ok: false, detail: "Bluesky has no account @" + s.target + ".", posts: [] };
    return { ok: false, detail: `Bluesky answered ${res.status}${msg ? ": " + msg.slice(0, 120) : ""}.`, posts: [] };
  }
  const posts: FeedItem[] = [];
  for (const it of Array.isArray(j?.feed) ? j.feed : []) {
    if (it?.reason) continue; // reposts of someone else's post
    const p = it?.post;
    const uri = String(p?.uri ?? "");
    const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9]+)$/.exec(uri);
    if (!m) continue;
    const who = String(p?.author?.handle ?? m[1]);
    const body = String(p?.record?.text ?? "").trim();
    if (!body) continue;
    posts.push({ id: uri, url: `https://bsky.app/profile/${encodeURIComponent(who)}/post/${m[2]}`, title: "", body: clipText(body, 2000), posted_at: dateOf(String(p?.record?.createdAt ?? p?.indexedAt ?? "")) });
  }
  return { ok: true, posts };
}

// ---------- X ----------
async function readX(f: Fetch, s: Source, o: FeedOpts): Promise<FeedResult> {
  if (!o.xToken) return { ok: false, detail: "Reading X needs an X API key on this site (X_BEARER_TOKEN).", posts: [] };
  const base = (o.bases?.x ?? "https://api.x.com").replace(/\/$/, "");
  const auth = { Authorization: `Bearer ${o.xToken}`, Accept: "application/json" };
  let id = s.resolved;
  const getJson = async (url: string) => {
    const { res } = await safeGet(f, url, auth, o.allowPrivate);
    const text = await readCapped(res);
    // deno-lint-ignore no-explicit-any
    let j: any = {};
    try {
      j = JSON.parse(text);
    } catch { /* empty */ }
    return { res, j };
  };
  if (!id) {
    const { res, j } = await getJson(`${base}/2/users/by/username/${encodeURIComponent(s.target)}`);
    if (!res.ok) return { ok: false, detail: `X answered ${res.status} looking up @${s.target}.`, posts: [] };
    id = j?.data?.id ? String(j.data.id) : null;
    if (!id) return { ok: false, detail: "X has no account @" + s.target + ".", posts: [] };
  }
  const q = new URLSearchParams({ max_results: "5", exclude: "retweets,replies", "tweet.fields": "created_at" });
  if (s.cursor && /^[0-9]{1,25}$/.test(s.cursor)) q.set("since_id", s.cursor);
  const { res, j } = await getJson(`${base}/2/users/${id}/tweets?${q}`);
  if (res.status === 429) return { ok: false, detail: "X rate limit. It will try again later.", resolved: id, posts: [] };
  if (!res.ok) return { ok: false, detail: `X answered ${res.status}${j?.title ? ": " + String(j.title).slice(0, 80) : ""}.`, resolved: id, posts: [] };
  const posts: FeedItem[] = [];
  for (const t of Array.isArray(j?.data) ? j.data : []) {
    const tid = String(t?.id ?? "");
    if (!/^[0-9]{1,25}$/.test(tid)) continue;
    posts.push({ id: tid, url: `https://x.com/${encodeURIComponent(s.target)}/status/${tid}`, title: "", body: clipText(decodeEntities(String(t?.text ?? "")), 2000), posted_at: dateOf(String(t?.created_at ?? "")) });
  }
  const newest = j?.meta?.newest_id ? String(j.meta.newest_id) : null;
  return { ok: true, posts, resolved: id, cursor: newest };
}

// ---------- one account ----------
export async function readSource(s: Source, f: Fetch, o: FeedOpts = {}): Promise<FeedResult> {
  let r: FeedResult;
  try {
    switch (s.kind) {
      case "youtube": r = await readYoutube(f, s, o); break;
      case "bluesky": r = await readBluesky(f, s, o); break;
      case "mastodon": r = await readXmlFeed(f, s.target, s, o, false); break;
      case "rss": r = await readXmlFeed(f, s.resolved ?? s.target, s, o, true); break;
      case "x": r = await readX(f, s, o); break;
      default: return { ok: false, detail: "Unknown kind of account.", posts: [] };
    }
  } catch (e) {
    return { ok: false, detail: e instanceof FeedError ? e.message : "Couldn't read it: " + String((e as Error).message).slice(0, 150), posts: [] };
  }
  if (r.ok) r.posts = r.posts.filter((p) => p.id && !fromThisSite(p, s.app_url)).slice(0, 30);
  return r;
}
