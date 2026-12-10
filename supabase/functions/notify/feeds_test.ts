// Tests for reading fields' accounts (feeds.ts) and the "followed field" messages. Run: deno test --allow-env --allow-read feeds_test.ts
import { decodeEntities, discoverFeed, fromThisSite, htmlToText, parseXmlFeed, publicUrl, readSource, type Source, youtubeChannelId } from "./feeds.ts";
import { type Job, renderEmail, renderSms, renderSocial } from "./render.ts";
import { blueskyRecord, postDiscord, postText, postWebhook } from "./social.ts";

const eq = (a: unknown, b: unknown, m = "") => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`);
};
const ok = (c: unknown, m: string) => {
  if (!c) throw new Error("not ok: " + m);
};

// A fake network: a map of URL -> response (or function), recording calls.
type R = { status?: number; body?: string; headers?: Record<string, string> };
function net(routes: Record<string, R | ((init?: RequestInit) => R)>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const r0 = routes[url];
    if (!r0) return Promise.resolve(new Response("nope", { status: 404 }));
    const r = typeof r0 === "function" ? r0(init) : r0;
    const st = r.status ?? 200;
    return Promise.resolve(new Response(st === 304 || st === 204 ? null : (r.body ?? ""), { status: st, headers: r.headers ?? {} }));
  };
  return { f, calls };
}
const src = (kind: Source["kind"], target: string, extra: Partial<Source> = {}): Source => ({
  id: "s1", kind, target, resolved: null, etag: null, last_modified: null, cursor: null, primed: true, field_id: "f1",
  app_url: "https://dragankov.github.io/HostHub/", ...extra,
});

const YT_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>Quarry Airsoft</title>
 <entry>
  <id>yt:video:abc123</id><yt:videoId>abc123</yt:videoId>
  <title>Saturday &amp; Sunday highlights</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=abc123"/>
  <published>2026-12-09T15:00:00+00:00</published>
  <media:group><media:title>Saturday highlights</media:title><media:description>Best moments from the weekend.
Subscribe!</media:description></media:group>
 </entry>
 <entry>
  <id>yt:video:def456</id><title>Field tour</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=def456"/>
  <published>2026-12-01T15:00:00+00:00</published>
 </entry>
</feed>`;
const MASTO = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:webfeed="http://webfeeds.org/rss/1.0" xmlns:media="http://search.yahoo.com/mrss/">
<channel><title>Quarry Field</title><link>https://mastodon.social/@quarry</link>
<item><guid isPermaLink="true">https://mastodon.social/@quarry/1135</guid><link>https://mastodon.social/@quarry/1135</link>
<pubDate>Wed, 09 Dec 2026 18:00:00 +0000</pubDate><description>&lt;p&gt;Open play Sunday &amp;amp; rentals available&lt;/p&gt;&lt;p&gt;Gates at 8&lt;br /&gt;Bring eye pro&lt;/p&gt;</description></item>
</channel></rss>`;
const WP = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Blog</title>
<item><title>Winter schedule</title><link>https://quarryfield.ca/winter</link><guid isPermaLink="false">https://quarryfield.ca/?p=12</guid>
<pubDate>Tue, 08 Dec 2026 12:00:00 -0500</pubDate><content:encoded><![CDATA[<p>We're open <b>Saturdays</b> through March.</p><script>alert(1)</script>]]></content:encoded></item>
<item><title>Posted from Airsoft Hub</title><link>https://dragankov.github.io/HostHub/#field/f1</link><guid>x2</guid></item>
</channel></rss>`;

Deno.test("feeds: YouTube Atom feed", () => {
  const items = parseXmlFeed(YT_FEED)!;
  eq(items.length, 2);
  eq(items[0].id, "yt:video:abc123");
  eq(items[0].url, "https://www.youtube.com/watch?v=abc123");
  eq(items[0].title, "Saturday & Sunday highlights");
  ok(items[0].body!.startsWith("Best moments from the weekend."), "description from media:group");
  eq(items[0].posted_at, "2026-12-09T15:00:00.000Z");
});

Deno.test("feeds: Mastodon RSS turns HTML into plain text", () => {
  const [it] = parseXmlFeed(MASTO)!;
  eq(it.id, "https://mastodon.social/@quarry/1135");
  eq(it.body, "Open play Sunday & rentals available\nGates at 8\nBring eye pro");
  eq(it.title, "");
  eq(it.posted_at, "2026-12-09T18:00:00.000Z");
});

Deno.test("feeds: WordPress RSS with content:encoded, scripts dropped", () => {
  const [it] = parseXmlFeed(WP)!;
  eq(it.title, "Winter schedule");
  eq(it.body, "We're open Saturdays through March.");
  ok(!it.body!.includes("alert"), "script removed");
});

Deno.test("feeds: entity expansion attacks and junk", () => {
  const bomb = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]>
<rss><channel><item><guid>1</guid><title>&lol2;</title></item></channel></rss>`;
  const t0 = Date.now();
  const r = parseXmlFeed(bomb);
  ok(Date.now() - t0 < 1000, "fast");
  ok(!r || !JSON.stringify(r).includes("lollollol"), "entities not expanded");
  eq(parseXmlFeed("<html><body>hello</body></html>"), null);
  eq(parseXmlFeed("not xml at all <<<"), null);
});

Deno.test("feeds: text helpers", () => {
  eq(decodeEntities("A &amp; B &#8217; &#x1F600; &nbsp;x &bogus; &#0;"), "A & B ’ \u{1F600}  x &bogus; ");
  eq(htmlToText("<p>One</p><p>Two<br>Three</p><style>p{}</style>"), "One\nTwo\nThree");
  eq(discoverFeed('<link rel="alternate" type="application/rss+xml" title="x" href="/feed/">', "https://quarryfield.ca/blog"), "https://quarryfield.ca/feed/");
  eq(discoverFeed('<link rel="stylesheet" href="/a.css">', "https://x.ca/"), null);
  eq(youtubeChannelId('<link rel="canonical" href="https://www.youtube.com/channel/UCsXVk37bltHxD1rDPwtNM8Q">'), "UCsXVk37bltHxD1rDPwtNM8Q");
  eq(youtubeChannelId('..."externalId":"UCsXVk37bltHxD1rDPwtNM8Q"...'), "UCsXVk37bltHxD1rDPwtNM8Q");
  ok(fromThisSite({ id: "1", url: "https://dragankov.github.io/HostHub/#field/x" }, "https://dragankov.github.io/HostHub/"), "own link");
  ok(!fromThisSite({ id: "1", url: "https://quarryfield.ca/" }, "https://dragankov.github.io/HostHub/"), "other link");
});

Deno.test("feeds: only public addresses", () => {
  for (const bad of ["http://127.0.0.1/feed", "http://10.0.0.5/", "https://localhost/x", "http://metadata.google.internal/", "https://intranet/",
    "https://[::1]/", "ftp://x.ca/f", "https://user:pw@x.ca/", "https://x.ca:8443/", "javascript:alert(1)", "https://router.lan/"]) {
    eq(publicUrl(bad), null, bad);
  }
  ok(publicUrl("https://quarryfield.ca/feed"), "normal site");
  ok(publicUrl("http://quarryfield.ca:80/feed"), "port 80 ok");
});

Deno.test("feeds: website page leads to its feed, then the feed is remembered", async () => {
  const n = net({
    "https://quarryfield.ca/blog": { body: '<html><head><link rel="alternate" type="application/rss+xml" href="https://quarryfield.ca/feed/"></head></html>', headers: { "content-type": "text/html" } },
    "https://quarryfield.ca/feed/": { body: WP, headers: { etag: '"v1"', "last-modified": "Tue, 08 Dec 2026 17:00:00 GMT" } },
  });
  const r = await readSource(src("rss", "https://quarryfield.ca/blog"), n.f);
  ok(r.ok, "ok " + r.detail);
  eq(r.resolved, "https://quarryfield.ca/feed/");
  eq(r.posts.length, 1, "the post linking back to this site is dropped");
  eq(r.posts[0].title, "Winter schedule");
  eq(r.etag, '"v1"');
});

Deno.test("feeds: unchanged feeds and missing feeds", async () => {
  const n = net({ "https://quarryfield.ca/feed/": (init) => ((init?.headers as Record<string, string>)["If-None-Match"] === '"v1"' ? { status: 304 } : { body: WP }) });
  const r = await readSource(src("rss", "https://quarryfield.ca/blog", { resolved: "https://quarryfield.ca/feed/", etag: '"v1"' }), n.f);
  ok(r.ok && r.posts.length === 0, "304 means nothing new");
  const r2 = await readSource(src("rss", "https://gone.example.com/feed"), net({}).f);
  ok(!r2.ok && r2.detail!.includes("404"), "404 explained: " + r2.detail);
  const r3 = await readSource(src("rss", "https://plain.example.com/"), net({ "https://plain.example.com/": { body: "<html>no feed</html>" } }).f);
  ok(!r3.ok && r3.detail!.includes("doesn't have a feed"), r3.detail!);
});

Deno.test("feeds: redirects are followed only to public addresses", async () => {
  const n = net({
    "https://quarryfield.ca/feed": { status: 301, headers: { location: "https://www.quarryfield.ca/feed" } },
    "https://www.quarryfield.ca/feed": { body: MASTO },
    "https://evil.example.com/feed": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
  });
  const r = await readSource(src("rss", "https://quarryfield.ca/feed"), n.f);
  ok(r.ok && r.posts.length === 1 && r.resolved === "https://www.quarryfield.ca/feed", "followed: " + r.detail);
  const r2 = await readSource(src("rss", "https://evil.example.com/feed"), n.f);
  ok(!r2.ok && r2.detail!.includes("public web address"), "blocked: " + r2.detail);
  ok(!n.calls.some((c) => c.url.includes("169.254")), "never contacted");
});

Deno.test("feeds: oversized feeds are refused", async () => {
  const big = "<rss><channel>" + "<item><guid>x</guid><title>" + "a".repeat(2_100_000) + "</title></item></channel></rss>";
  const r = await readSource(src("rss", "https://big.example.com/feed"), net({ "https://big.example.com/feed": { body: big } }).f);
  ok(!r.ok && r.detail!.includes("too large"), r.detail!);
});

Deno.test("feeds: YouTube handle is looked up once", async () => {
  const n = net({
    "https://www.youtube.com/@quarryairsoft": { body: '<html><link rel="canonical" href="https://www.youtube.com/channel/UCsXVk37bltHxD1rDPwtNM8Q"></html>' },
    "https://www.youtube.com/feeds/videos.xml?channel_id=UCsXVk37bltHxD1rDPwtNM8Q": { body: YT_FEED },
  });
  const r = await readSource(src("youtube", "@quarryairsoft"), n.f);
  ok(r.ok, r.detail!);
  eq(r.resolved, "UCsXVk37bltHxD1rDPwtNM8Q");
  eq(r.posts.length, 2);
  const n2 = net({ "https://www.youtube.com/feeds/videos.xml?channel_id=UCsXVk37bltHxD1rDPwtNM8Q": { body: YT_FEED } });
  const r2 = await readSource(src("youtube", "@quarryairsoft", { resolved: "UCsXVk37bltHxD1rDPwtNM8Q" }), n2.f);
  ok(r2.ok && n2.calls.length === 1, "no lookup the second time");
  const r3 = await readSource(src("youtube", "@nobody"), net({ "https://www.youtube.com/@nobody": { body: "<html></html>" } }).f);
  ok(!r3.ok && r3.detail!.includes("/channel/UC"), r3.detail!);
});

Deno.test("feeds: Bluesky skips reposts and builds post links", async () => {
  const body = JSON.stringify({ feed: [
    { post: { uri: "at://did:plc:abc/app.bsky.feed.post/3kx1", author: { handle: "quarry.bsky.social" }, record: { text: "Open play Sunday!", createdAt: "2026-12-09T12:00:00Z" } } },
    { post: { uri: "at://did:plc:other/app.bsky.feed.post/9zz", author: { handle: "someone.else" }, record: { text: "Reposted" } }, reason: { $type: "app.bsky.feed.defs#reasonRepost" } },
    { post: { uri: "at://did:plc:abc/app.bsky.feed.post/3kx2", author: { handle: "quarry.bsky.social" }, record: { text: "" } } },
  ] });
  const n = net({ "https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=quarry.bsky.social&filter=posts_no_replies&limit=20": { body } });
  const r = await readSource(src("bluesky", "quarry.bsky.social"), n.f);
  ok(r.ok, r.detail!);
  eq(r.posts.length, 1);
  eq(r.posts[0].url, "https://bsky.app/profile/quarry.bsky.social/post/3kx1");
  eq(r.posts[0].id, "at://did:plc:abc/app.bsky.feed.post/3kx1");
  const nf = net({ "https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=nope.bsky.social&filter=posts_no_replies&limit=20": { status: 400, body: '{"error":"InvalidRequest","message":"Profile not found"}' } });
  const r2 = await readSource(src("bluesky", "nope.bsky.social"), nf.f);
  ok(!r2.ok && r2.detail === "Bluesky has no account @nope.bsky.social.", r2.detail!);
});

Deno.test("feeds: X needs a key, looks the user up once and reads only newer posts", async () => {
  const r0 = await readSource(src("x", "quarryfield"), net({}).f);
  ok(!r0.ok && r0.detail!.includes("X_BEARER_TOKEN"), r0.detail!);
  const n = net({
    "https://api.x.com/2/users/by/username/quarryfield": { body: '{"data":{"id":"123","username":"QuarryField"}}' },
    "https://api.x.com/2/users/123/tweets?max_results=5&exclude=retweets%2Creplies&tweet.fields=created_at&since_id=900": {
      body: '{"data":[{"id":"1001","text":"Open Sunday &amp; Monday","created_at":"2026-12-09T12:00:00.000Z"}],"meta":{"newest_id":"1001"}}' },
  });
  const r = await readSource(src("x", "quarryfield", { cursor: "900" }), n.f, { xToken: "tok" });
  ok(r.ok, r.detail!);
  eq(r.resolved, "123");
  eq(r.cursor, "1001");
  eq(r.posts[0].body, "Open Sunday & Monday");
  eq(r.posts[0].url, "https://x.com/quarryfield/status/1001");
  eq((n.calls[0].init?.headers as Record<string, string>).Authorization, "Bearer tok");
});

// ---------- messages ----------
const NOW = Date.parse("2026-12-12T15:00:00Z");
const cfg = { site_name: "Airsoft Hub", app_url: "https://dragankov.github.io/HostHub/", functions_url: "https://ref.supabase.co/functions/v1", mail_from: "x", reply_to: null,
  postal_address: "1 Main St", email_mode: "live", sms_mode: "live", sms_mms: false, rcs_content_sid: null, site_tz: "America/Toronto", social_tags: "#airsoft", share_pages: true };
const ev = { id: "e1", title: "Sunday <Op>", starts_at: "2026-12-13T14:00:00Z", ends_at: "2026-12-13T21:00:00Z", venue: "Quarry", city: "Milton", lat: 43.5, lng: -79.9 };
const field = { id: "f1", name: "Quarry & Co" };
const job = (kind: string, extra: Partial<Job> = {}): Job => ({
  id: 9, channel: "email", kind, attempt: 1, created_at: "2026-12-12T14:59:00Z", to: "p@example.org",
  user: { id: "u1", name: "Pat", tz: "America/Toronto" }, event: ev, events: null, payload: { field, field_id: "f1" },
  unsub: { scope: "fields", token: "u1.fields.abc" }, cfg, ...extra,
});
const post = { id: "p1", field_id: "f1", kind: "announcement", url: null, title: "Closed <Sunday>", body: "The north field is flooded.\n\nWe moved to the arena.", posted_at: "2026-12-12T14:00:00Z" };

Deno.test("email: field updates render, escape and link the field", () => {
  for (const [kind, extra] of [
    ["field_event", {}], ["field_event_cancelled", {}],
    ["field_event_changed", { payload: { field, field_id: "f1", before: { starts_at: "2026-12-13T13:00:00Z", venue: "Old", city: "Milton" } } }],
    ["field_announcement", { event: null, payload: { field, field_id: "f1", post } }],
  ] as [string, Partial<Job>][]) {
    const m = renderEmail(job(kind, extra), NOW);
    ok(m.text.includes("Quarry & Co") && m.html.includes("Quarry &amp; Co") && !m.html.includes("Quarry & Co"), kind + ": field name escaped");
    ok(!m.html.includes("<Op>") && !m.html.includes("<Sunday>"), kind + ": escaped");
    ok(m.text.includes("You're getting this because you follow this field."), kind + ": reason");
    ok(m.text.includes("#unsubscribe/u1.fields.abc"), kind + ": unsubscribe");
    ok(!/undefined|null/.test(m.text), kind + ": no undefined");
    eq(m.attachments.length, 0, kind + ": no calendar file for followers");
  }
  const a = renderEmail(job("field_announcement", { event: null, payload: { field, field_id: "f1", post } }), NOW);
  eq(a.subject, "Quarry & Co: Closed <Sunday>");
  ok(a.text.includes("The north field is flooded.\n\nWe moved to the arena."), "paragraphs kept");
  ok(a.text.includes("https://dragankov.github.io/HostHub/#field/f1"), "links the field page");
  const c = renderEmail(job("field_event_cancelled"), NOW);
  ok(!c.html.includes("Add to calendar"), "no calendar link for a cancelled event");
  const n = renderEmail(job("field_event"), NOW);
  ok(n.subject === "New at Quarry & Co: Sunday <Op>" && n.html.includes("Add to calendar"), n.subject);
});

Deno.test("email: the daily digest groups posts by field", () => {
  const posts = [
    { id: "a", field_id: "f1", field_name: "Quarry", kind: "youtube", url: "https://www.youtube.com/watch?v=1", title: "Highlights", body: "Best of the weekend", posted_at: "2026-12-12T10:00:00Z" },
    { id: "b", field_id: "f1", field_name: "Quarry", kind: "bluesky", url: "https://bsky.app/profile/q/post/1", title: "", body: "Gates open at 8", posted_at: "2026-12-12T09:00:00Z" },
    { id: "c", field_id: "f2", field_name: "North <Woods>", kind: "rss", url: "javascript:alert(1)", title: "Winter hours", body: "", posted_at: "2026-12-11T09:00:00Z" },
  ];
  const m = renderEmail(job("field_digest", { event: null, payload: { posts } }), NOW);
  eq(m.subject, "New from 2 fields you follow");
  ok(m.text.includes("Quarry\n------") && m.text.includes("Highlights (on YouTube)") && m.text.includes("Gates open at 8 (on Bluesky)"), "text grouped");
  ok(m.text.includes("Winter hours (on their website)") && !m.text.includes("javascript:"), "unsafe links dropped");
  ok(m.html.includes("North &lt;Woods&gt;") && !m.html.includes("javascript:"), "html escaped, unsafe links dropped");
  ok(m.text.includes("You're getting this because you follow these fields."), "reason");
  ok(m.text.includes("See everything you follow: https://dragankov.github.io/HostHub/#following"), "cta");
  eq(renderEmail(job("field_digest", { event: null, payload: { posts: posts.slice(0, 2) } }), NOW).subject, "New from Quarry");
});

Deno.test("texts: field updates stay short, in GSM, with STOP", () => {
  for (const [kind, extra] of [["field_event", {}], ["field_event_cancelled", {}], ["field_announcement", { event: null, payload: { field, field_id: "f1", post } }]] as [string, Partial<Job>][]) {
    const s = renderSms(job(kind, { channel: "sms", to: "+14165550123", ...extra }), NOW);
    ok(s.body.endsWith("Reply STOP to opt out."), kind + ": stop");
    ok(s.body.length <= 320, kind + ": length " + s.body.length);
    ok(!/[‘’“”–—]/.test(s.body), kind + ": gsm");
  }
  ok(renderSms(job("field_announcement", { channel: "sms", event: null, payload: { field, field_id: "f1", post } }), NOW).body.includes("#field/f1"), "links the field");
});

Deno.test("social: a field post on each network", async () => {
  const fp = renderSocial(job("field_post", { channel: "social", event: null, payload: { post: { ...post, kind: "youtube", url: "https://www.youtube.com/watch?v=1", title: "Highlights", body: "Best bits" }, field } }));
  eq(fp.kind, "field_post");
  eq(fp.title, "Quarry & Co: Highlights");
  eq(fp.when, "Quarry & Co posted on YouTube");
  eq(fp.url, "https://www.youtube.com/watch?v=1");
  const t = postText(fp, 500);
  ok(t.startsWith("Quarry & Co: Highlights\nQuarry & Co posted on YouTube") && t.includes("Best bits") && t.includes("https://www.youtube.com/watch?v=1"), t);
  const ann = renderSocial(job("field_post", { channel: "social", event: null, payload: { post, field } }));
  eq(ann.url, "https://dragankov.github.io/HostHub/#field/f1");
  eq(ann.when, "Update from Quarry & Co");
  const rec = blueskyRecord(ann);
  ok(rec.text.startsWith("Quarry & Co: Closed <Sunday>") && rec.text.length <= 300, rec.text);
  let sent: Record<string, unknown> = {};
  const f = (_u: string | URL | Request, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return Promise.resolve(new Response('{"id":"1"}', { status: 200 }));
  };
  await postDiscord(f, "https://discord.com/api/webhooks/1/x", fp, 1);
  const e = (sent.embeds as Record<string, unknown>[])[0];
  ok(e.title === "Quarry & Co: Highlights" && (e.fields as unknown[]).length === 0 && e.description === "Best bits" && sent.content === "Quarry & Co posted on YouTube", JSON.stringify(sent));
  await postWebhook(f, "https://hooks.example.com/x", "secretsecretsecret", fp, "d1", 1);
  eq(sent.type, "field.post");
});
