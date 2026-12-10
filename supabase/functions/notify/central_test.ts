// Tests for the hub's own accounts: Facebook Pages, Instagram, Threads, X, and shared news.
import { type Job, netName, renderEmail, renderSocial } from "./render.ts";
import { oauth1Header, type Post, postFacebook, postInstagram, postThreads, postX, xText } from "./social.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c {
  if (!c) throw new Error(msg);
}
function assertEquals(a: unknown, b: unknown) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const assertMatch = (s: string, re: RegExp) => assert(re.test(s), `${JSON.stringify(s)} does not match ${re}`);
const assertStringIncludes = (s: string, part: string) => assert(s.includes(part), `${JSON.stringify(s)} does not include ${JSON.stringify(part)}`);

type Call = { url: string; init: RequestInit; body: string };
function fake(replies: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  let i = 0;
  const f = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {}, body: String(init?.body ?? "") });
    const r = replies[Math.min(i++, replies.length - 1)];
    return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "Content-Type": "application/json" } }));
  };
  return { f, calls };
}

const post: Post = {
  kind: "field_post", title: "Quarry Field: Night game announced for the 20th, 40 spots.", when: "News about Quarry Field, from Facebook",
  place: "", price: "", description: "", url: "https://facebook.com/quarryfield/posts/111", startsAt: null, tags: ["#airsoft"], site: "Airsoft Hub", event: null,
};

Deno.test("x: OAuth 1.0a signature matches X's documented example", async () => {
  const h = await oauth1Header("POST", "https://api.twitter.com/1.1/statuses/update.json", {
    api_key: "xvz1evFS4wEEPTGEFPHBog", api_secret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
    access_token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb", access_secret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
  }, { include_entities: "true", status: "Hello Ladies + Gentlemen, a signed OAuth request!" }, "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg", "1318622958");
  assertStringIncludes(h, 'oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"');
  assert(h.startsWith("OAuth "));
});

Deno.test("x: the link is left out unless asked for", () => {
  const without = xText(post, false), withLink = xText(post, true);
  assert(!without.includes("facebook.com"), without);
  assertStringIncludes(withLink, post.url);
  assertStringIncludes(without, "#airsoft");
  const long = { ...post, title: "Q: " + "word ".repeat(120) };
  assert(Array.from(xText(long, false)).length <= 280);
  assert(Array.from(xText(long, true)).length - post.url.length + 23 <= 280);
});

Deno.test("x: posting, out of credits, revoked keys", async () => {
  const k = { api_key: "abcdefghij1234567890ABCDE", api_secret: "s".repeat(50), access_token: "123-abc", access_secret: "t".repeat(45) };
  let { f, calls } = fake([{ status: 201, body: { data: { id: "1799", text: "x" } } }]);
  let r = await postX(f, "https://api.x.com", k, post, 1);
  assertEquals(r.status, "sent");
  assertEquals(calls[0].url, "https://api.x.com/2/tweets");
  assertMatch(String((calls[0].init.headers as Record<string, string>).Authorization), /^OAuth oauth_consumer_key="abcdefghij1234567890ABCDE", oauth_nonce="[0-9a-f]{32}", oauth_signature="/);
  assert(!JSON.parse(calls[0].body).text.includes("facebook.com"));
  ({ f } = fake([{ status: 402, body: { title: "CreditsDepleted" } }]));
  r = await postX(f, "https://api.x.com", k, post, 1);
  assertEquals(r.status, "failed");
  assertStringIncludes(r.detail ?? "", "out of credits");
  ({ f } = fake([{ status: 401, body: { title: "Unauthorized" } }]));
  const r2 = await postX(f, "https://api.x.com", k, post, 1);
  assertEquals([r2.status, r2.disable], ["failed", true]);
  ({ f } = fake([{ status: 429, body: { title: "Too Many Requests" } }]));
  assertEquals((await postX(f, "https://api.x.com", k, post, 1)).status, "retry");
});

Deno.test("facebook: page post with a link preview; token and rate-limit errors", async () => {
  const { f, calls } = fake([{ body: { id: "123_456" } }]);
  const r = await postFacebook(f, "https://graph.facebook.com", "v26.0", "123456789", "EAAtoken", post, 1);
  assertEquals([r.status, r.providerId], ["sent", "123_456"]);
  assertEquals(calls[0].url, "https://graph.facebook.com/v26.0/123456789/feed");
  const q = new URLSearchParams(calls[0].body);
  assertEquals(q.get("link"), post.url);
  assertEquals(q.get("access_token"), "EAAtoken");
  assert(!q.get("message")!.includes(post.url), "the link shows as a preview, not in the text");
  assertStringIncludes(q.get("message")!, "Night game");
  let x = fake([{ status: 400, body: { error: { message: "Error validating access token", code: 190 } } }]);
  const r2 = await postFacebook(x.f, "https://graph.facebook.com", "v26.0", "1", "t", post, 1);
  assertEquals([r2.status, r2.disable], ["failed", true]);
  x = fake([{ status: 400, body: { error: { message: "Application request limit reached", code: 4 } } }]);
  assertEquals((await postFacebook(x.f, "https://graph.facebook.com", "v26.0", "1", "t", post, 1)).status, "retry");
  x = fake([{ status: 400, body: { error: { message: "Permissions error", code: 200 } } }]);
  assertEquals((await postFacebook(x.f, "https://graph.facebook.com", "v26.0", "1", "t", post, 1)).disable, true);
});

Deno.test("instagram: picture container, then publish", async () => {
  const { f, calls } = fake([{ body: { id: "c1" } }, { body: { id: "m1" } }]);
  const r = await postInstagram(f, "https://graph.facebook.com", "v26.0", "1784", "EAAtoken", "https://dragankov.github.io/HostHub/share/hub-card.jpg", post, 1);
  assertEquals([r.status, r.providerId], ["sent", "m1"]);
  assertEquals(calls[0].url, "https://graph.facebook.com/v26.0/1784/media");
  assertEquals(new URLSearchParams(calls[0].body).get("image_url"), "https://dragankov.github.io/HostHub/share/hub-card.jpg");
  assertStringIncludes(new URLSearchParams(calls[0].body).get("caption")!, "Night game");
  assertEquals(calls[1].url, "https://graph.facebook.com/v26.0/1784/media_publish");
  assertEquals(new URLSearchParams(calls[1].body).get("creation_id"), "c1");
  const x = fake([{ body: { id: "c1" } }, { status: 400, body: { error: { message: "Media ID is not available", code: 9007 } } }]);
  assertEquals((await postInstagram(x.f, "https://graph.facebook.com", "v26.0", "1784", "t", "https://a.example/c.jpg", post, 1)).status, "retry");
  const y = fake([{ status: 400, body: { error: { message: "Only photo or video can be accepted as media type.", code: 9004 } } }]);
  assertEquals((await postInstagram(y.f, "https://graph.facebook.com", "v26.0", "1784", "t", "https://a.example/c.jpg", post, 1)).status, "retry");
});

Deno.test("threads: text container, then publish, under 500 characters", async () => {
  const { f, calls } = fake([{ body: { id: "c9" } }, { body: { id: "t9" } }]);
  const long = { ...post, description: "word ".repeat(200) };
  const r = await postThreads(f, "https://graph.threads.net", "2512345678", "THtoken", long, 1);
  assertEquals([r.status, r.providerId], ["sent", "t9"]);
  assertEquals(calls[0].url, "https://graph.threads.net/v1.0/2512345678/threads");
  const q = new URLSearchParams(calls[0].body);
  assertEquals(q.get("media_type"), "TEXT");
  assert(new TextEncoder().encode(q.get("text")!).length <= 500, String(q.get("text")!.length));
  assertEquals(new URLSearchParams(calls[1].body).get("creation_id"), "c9");
});

Deno.test("shared news: named after the site it links to", () => {
  assertEquals(netName({ kind: "shared", url: "https://www.facebook.com/q/posts/1" }), "Facebook");
  assertEquals(netName({ kind: "shared", url: "https://instagram.com/p/x" }), "Instagram");
  assertEquals(netName({ kind: "shared", url: "https://m.youtube.com/watch?v=1" }), "YouTube");
  assertEquals(netName({ kind: "shared", url: "https://www.tiktok.com/@a/video/1" }), "TikTok");
  assertEquals(netName({ kind: "shared", url: "https://blog.example.org/post" }), "blog.example.org");
  assertEquals(netName({ kind: "shared", url: "nonsense" }), "the web");
  assertEquals(netName({ kind: "youtube" }), "YouTube");
});

const cfg = {
  site_name: "Airsoft Hub", app_url: "https://dragankov.github.io/HostHub/", functions_url: "https://x.supabase.co/functions/v1",
  mail_from: "Hub <hub@example.com>", email_mode: "sink", sms_mode: "sink", social_tags: "#airsoft",
};
Deno.test("shared news: social post and daily email", () => {
  const sp = { id: "p1", field_id: "f1", kind: "shared", url: "https://www.facebook.com/quarry/posts/1", title: "", body: "Night game announced for the 20th.", posted_at: "2026-12-10T12:00:00Z" };
  const j = { id: 1, channel: "social", kind: "field_post", attempt: 1, created_at: "", to: "x", user: { id: "u", name: "", tz: "America/Toronto" },
    payload: { post: sp, field: { id: "f1", name: "Quarry Field" } }, cfg } as unknown as Job;
  const p = renderSocial(j);
  assertEquals(p.title, "Quarry Field: Night game announced for the 20th.");
  assertEquals(p.when, "News about Quarry Field, from Facebook");
  assertEquals(p.url, sp.url);
  const d = { ...j, channel: "email", kind: "field_digest", to: "a@b.c", user: { id: "u", name: "Sam", tz: "America/Toronto" },
    payload: { posts: [{ ...sp, field_name: "Quarry Field" }] }, unsub: { scope: "fields", token: "u.fields.0123" } } as unknown as Job;
  const m = renderEmail(d);
  assertStringIncludes(m.text, "Night game announced for the 20th. (on Facebook)");
  assertStringIncludes(m.html, "On Facebook");
});
