// Posting to social accounts. Each adapter takes fetch as a parameter so tests can stand in for the network.
import { backoff, type Fetch, type Outcome } from "./providers.ts";
import { b64, hex, hmac } from "./sigs.ts";

export interface Post {
  kind: "new_event" | "cancelled_event" | "social_test" | "field_post"; // field_post: title is "<field>: <post>", when is where it was posted
  title: string; when: string; place: string; price: string; description: string;
  url: string; startsAt: string | null; tags: string[]; site: string; event: Record<string, unknown> | null;
}

const graphemes = (s: string) => Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(s), (x) => x.segment);
export function clipG(s: string, n: number): string {
  const g = graphemes(s);
  return g.length <= n ? s : g.slice(0, Math.max(n - 3, 0)).join("").trimEnd() + "...";
}
const short = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").slice(0, 200);
async function readJson(res: Response): Promise<Record<string, unknown>> {
  const t = await res.text();
  try {
    const j = JSON.parse(t);
    return j && typeof j === "object" ? j : { message: t };
  } catch {
    return { message: t };
  }
}
const withExtra = (h: Record<string, string>, extra: Record<string, string>) => ({ ...h, ...extra });
function fail(provider: string, e: unknown, attempt: number): Outcome {
  return { status: "retry", provider, detail: `Could not reach ${provider}: ` + short((e as Error).message), retrySeconds: backoff(attempt) };
}
function retryOrFail(provider: string, res: Response, why: string, attempt: number, goneCodes: number[] = []): Outcome & { disable?: boolean } {
  if (res.status === 429 || res.status >= 500) {
    const ra = Number(res.headers.get("retry-after"));
    return { status: "retry", provider, detail: `${provider} ${res.status}: ${why}`, retrySeconds: Number.isFinite(ra) && ra > 0 ? Math.min(Math.max(Math.ceil(ra), 30), 3600) : backoff(attempt) };
  }
  return { status: "failed", provider, detail: `${provider} ${res.status}: ${why}`, disable: goneCodes.includes(res.status) };
}

// Plain text used by Telegram, Mastodon and webhooks. urlCost: how many characters the service counts a link as.
export function postText(p: Post, limit: number, urlCost?: number): string {
  const len = (s: string) => graphemes(s).length - (urlCost != null && s.includes(p.url) ? graphemes(p.url).length - urlCost : 0);
  if (p.kind === "social_test") return `Test post from ${p.site}\nNew events will be announced here.\n\n${p.url}`;
  const head = p.kind === "cancelled_event" ? `Cancelled: ${p.title}` : p.kind === "field_post" ? p.title : `New event: ${p.title}`;
  const lines = p.kind === "cancelled_event" ? [head, `Was ${p.when}`] : p.kind === "field_post" ? [head, p.when].filter((x) => x) : [head, p.when, p.place, p.price].filter((x) => x);
  const tail = "\n\n" + p.url + (p.tags.length ? "\n" + p.tags.join(" ") : "");
  let main = lines.join("\n");
  if (len(main + tail) > limit) main = clipG(main, limit - len(tail));
  let out = main + tail;
  if ((p.kind === "new_event" || p.kind === "field_post") && p.description) {
    const room = limit - len(out) - 2;
    if (room > 40) out = main + "\n\n" + clipG(p.description, Math.min(room, 280)) + tail;
  }
  return out;
}

// https://discord.com/developers/docs/resources/webhook#execute-webhook
export async function postDiscord(f: Fetch, webhookUrl: string, p: Post, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const title = clipG(p.kind === "cancelled_event" ? `Cancelled: ${p.title}` : p.kind === "social_test" ? `Test post from ${p.site}` : p.title, 256);
  const fields = p.kind === "social_test" || p.kind === "field_post" ? [] : [
    { name: p.kind === "cancelled_event" ? "Was" : "When", value: clipG(p.when, 1024), inline: false },
    ...(p.place ? [{ name: "Where", value: clipG(p.place, 1024), inline: false }] : []),
    ...(p.price && p.kind === "new_event" ? [{ name: "Price", value: clipG(p.price, 1024), inline: true }] : []),
  ];
  const body = {
    content: p.kind === "new_event" ? "New event" : p.kind === "cancelled_event" ? "Event cancelled" : p.kind === "field_post" ? p.when : "",
    allowed_mentions: { parse: [] },
    embeds: [{
      title, url: p.url, color: p.kind === "cancelled_event" ? 0x868e96 : 0xc2410c,
      description: p.kind === "social_test" ? "New events will be announced here." : p.kind === "new_event" || p.kind === "field_post" ? clipG(p.description, 1000) || undefined : undefined,
      fields, ...(p.startsAt && p.kind !== "social_test" && !isNaN(Date.parse(p.startsAt)) ? { timestamp: new Date(p.startsAt).toISOString() } : {}), footer: { text: p.site },
    }],
  };
  let res: Response;
  try {
    res = await f(webhookUrl + (webhookUrl.includes("?") ? "&" : "?") + "wait=true", {
      method: "POST", headers: withExtra({ "Content-Type": "application/json", "User-Agent": "airsoft-hub-notify/1" }, extra),
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return fail("discord", e, attempt);
  }
  const j = await readJson(res);
  if (res.ok) return { status: "sent", provider: "discord", providerId: String(j.id ?? "") || undefined };
  if (res.status === 429 && typeof j.retry_after === "number") {
    return { status: "retry", provider: "discord", detail: "Discord rate limit.", retrySeconds: Math.min(Math.max(Math.ceil(j.retry_after), 30), 3600) };
  }
  return retryOrFail("discord", res, short(j.message), attempt, [401, 403, 404]);
}

// https://core.telegram.org/bots/api#sendmessage
const tg = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export async function postTelegram(f: Fetch, base: string, token: string, chatId: string, p: Post, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const text = postText(p, 3500);
  const [first, ...rest] = text.split("\n");
  const html = `<b>${tg(first)}</b>\n` + rest.map((l) => (l === p.url ? `<a href="${tg(p.url)}">${tg(p.url)}</a>` : tg(l))).join("\n");
  let res: Response;
  try {
    res = await f(`${base.replace(/\/$/, "")}/bot${token}/sendMessage`, {
      method: "POST", headers: withExtra({ "Content-Type": "application/json" }, extra),
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: "HTML", link_preview_options: { url: p.url, prefer_small_media: true } }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return fail("telegram", e, attempt);
  }
  const j = await readJson(res);
  if (res.ok && j.ok) return { status: "sent", provider: "telegram", providerId: String((j.result as { message_id?: number })?.message_id ?? "") || undefined };
  const params = j.parameters as { retry_after?: number } | undefined;
  if (res.status === 429 && params?.retry_after) {
    return { status: "retry", provider: "telegram", detail: "Telegram rate limit.", retrySeconds: Math.min(Math.max(params.retry_after, 30), 3600) };
  }
  // 401: bad token. 403: the bot was removed from the chat. 400 "chat not found": wrong chat ID. None will fix itself.
  const gone = res.status === 401 || res.status === 403 || (res.status === 400 && /chat not found/i.test(String(j.description ?? "")));
  const r = retryOrFail("telegram", res, short(j.description ?? j.message), attempt);
  return { ...r, disable: gone };
}

// https://docs.joinmastodon.org/methods/statuses/#create
export async function postMastodon(f: Fetch, instance: string, token: string, p: Post, idem: string, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const status = postText(p, 500, 23); // Mastodon counts every link as 23 characters.
  let res: Response;
  try {
    res = await f(`${instance.replace(/\/$/, "")}/api/v1/statuses`, {
      method: "POST",
      headers: withExtra({ Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": idem, "User-Agent": "airsoft-hub-notify/1" }, extra),
      body: JSON.stringify({ status, visibility: "public", language: "en" }), signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return fail("mastodon", e, attempt);
  }
  const j = await readJson(res);
  if (res.ok && j.id) return { status: "sent", provider: "mastodon", providerId: String(j.id) };
  return retryOrFail("mastodon", res, short(j.error ?? j.message), attempt, [401, 403]);
}

// Bluesky: sign in with an app password, then create a post with a link card.
// https://docs.bsky.app/docs/advanced-guides/posts
export function blueskyRecord(p: Post, now = new Date()) {
  const head = p.kind === "cancelled_event" ? `Cancelled: ${p.title}` : p.kind === "social_test" ? `Test post from ${p.site}` : p.kind === "field_post" ? p.title : `New event: ${p.title}`;
  const tags = p.tags.filter((t) => /^#[\p{L}\p{N}_]{1,64}$/u.test(t));
  const body = p.kind === "social_test" ? "New events will be announced here." : p.kind === "cancelled_event" ? `Was ${p.when}` : p.kind === "field_post" ? p.when : [p.when, p.place].filter((x) => x).join("\n");
  const tail = tags.length ? "\n\n" + tags.join(" ") : "";
  const text = clipG(clipG(head, 120) + "\n" + body, 300 - graphemes(tail).length) + tail;
  // Hashtags need facets with UTF-8 byte offsets. They are all in the tail, at the end of the text.
  const enc = new TextEncoder();
  const facets: unknown[] = [];
  let cursor = text.length - tail.length;
  for (const t of tags) {
    const i = text.indexOf(t, cursor);
    if (i < 0) continue;
    const start = enc.encode(text.slice(0, i)).length;
    facets.push({ index: { byteStart: start, byteEnd: start + enc.encode(t).length }, features: [{ $type: "app.bsky.richtext.facet#tag", tag: t.slice(1) }] });
    cursor = i + t.length;
  }
  return {
    $type: "app.bsky.feed.post", text, createdAt: now.toISOString(), langs: ["en"],
    ...(facets.length ? { facets } : {}),
    embed: { $type: "app.bsky.embed.external", external: { uri: p.url, title: clipG(head, 300), description: clipG(p.kind === "new_event" ? p.description || p.place : p.kind === "field_post" ? p.description || body : body, 300) } },
  };
}
export async function postBluesky(f: Fetch, pds: string, handle: string, appPassword: string, p: Post, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const base = pds.replace(/\/$/, "");
  let res: Response;
  try {
    res = await f(`${base}/xrpc/com.atproto.server.createSession`, {
      method: "POST", headers: withExtra({ "Content-Type": "application/json" }, extra),
      body: JSON.stringify({ identifier: handle, password: appPassword }), signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return fail("bluesky", e, attempt);
  }
  const s = await readJson(res);
  if (!res.ok || typeof s.accessJwt !== "string" || typeof s.did !== "string") {
    return retryOrFail("bluesky", res, "sign-in failed: " + short(s.message ?? s.error), attempt, [400, 401]);
  }
  try {
    res = await f(`${base}/xrpc/com.atproto.repo.createRecord`, {
      method: "POST", headers: withExtra({ Authorization: `Bearer ${s.accessJwt}`, "Content-Type": "application/json" }, extra),
      body: JSON.stringify({ repo: s.did, collection: "app.bsky.feed.post", record: blueskyRecord(p) }), signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return fail("bluesky", e, attempt);
  }
  const j = await readJson(res);
  if (res.ok && j.uri) return { status: "sent", provider: "bluesky", providerId: String(j.uri) };
  return retryOrFail("bluesky", res, short(j.message ?? j.error), attempt);
}

// A signed JSON POST, for Zapier, Make, IFTTT or your own code. Check X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(secret, body).
export async function postWebhook(f: Fetch, url: string, secret: string, p: Post, deliveryId: string, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const type = p.kind === "new_event" ? "event.created" : p.kind === "cancelled_event" ? "event.cancelled" : p.kind === "field_post" ? "field.post" : "test";
  const body = JSON.stringify({ type, site: p.site, sent_at: new Date().toISOString(), text: postText(p, 280), url: p.url, event: p.event });
  const sig = "sha256=" + hex(await hmac("SHA-256", secret, body));
  let res: Response;
  try {
    res = await f(url, {
      method: "POST",
      headers: withExtra({ "Content-Type": "application/json", "User-Agent": "airsoft-hub-notify/1", "X-Hub-Signature-256": sig, "X-Delivery-Id": deliveryId, "X-Event-Type": type }, extra),
      body, signal: AbortSignal.timeout(15000), redirect: "manual",
    });
  } catch (e) {
    return fail("webhook", e, attempt);
  }
  await res.body?.cancel();
  if (res.status >= 200 && res.status < 300) return { status: "sent", provider: "webhook", providerId: deliveryId };
  if (res.status >= 300 && res.status < 400) return { status: "failed", provider: "webhook", detail: `The webhook answered with a redirect (${res.status}). Use the final address.` };
  return retryOrFail("webhook", res, res.statusText || "error", attempt, [404, 410]);
}

// ---------- Meta (Facebook Pages, Instagram, Threads) ----------
export const GRAPH_VERSION = "v26.0";
const noUrl = (text: string, url: string) => (url ? text.replace("\n\n" + url + "\n", "\n\n").replace("\n\n" + url, "") : text);
async function metaCall(f: Fetch, provider: string, url: string, params: Record<string, string>, extra: Record<string, string>) {
  const res = await f(url, {
    method: "POST", headers: withExtra({ "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "airsoft-hub-notify/1" }, extra),
    body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(20000),
  });
  return { res, j: await readJson(res) };
}
// Meta's errors: https://developers.facebook.com/docs/graph-api/guides/error-handling
export function metaOutcome(provider: string, res: Response, j: Record<string, unknown>, attempt: number): Outcome & { disable?: boolean } {
  const e = (j.error ?? {}) as { message?: string; code?: number; error_subcode?: number; is_transient?: boolean };
  const code = Number(e.code ?? 0), why = short(e.message ?? j.message ?? res.statusText);
  if (code === 190 || code === 102) return { status: "failed", provider, detail: `${provider}: the access token expired or was revoked. Connect the account again. (${why})`, disable: true };
  if ([4, 17, 32, 613, 80001, 80002, 80006, 9004].includes(code) || e.is_transient || code === 1 || code === 2) {
    return { status: "retry", provider, detail: `${provider} is busy: ${why}`, retrySeconds: Math.max(backoff(attempt), 300) };
  }
  if (code === 10 || (code >= 200 && code < 300)) return { status: "failed", provider, detail: `${provider}: missing permission. ${why}`, disable: true };
  if (res.status === 429 || res.status >= 500) return retryOrFail(provider, res, why, attempt);
  return { status: "failed", provider, detail: `${provider} ${res.status}: ${why}` };
}

// A post on a Facebook Page, with a link preview. https://developers.facebook.com/docs/pages-api/posts
export async function postFacebook(f: Fetch, base: string, ver: string, pageId: string, token: string, p: Post, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const message = p.kind === "social_test" ? `Test post from ${p.site}\nNew events and field news will be posted here.` : noUrl(postText(p, 2000), p.url);
  try {
    const { res, j } = await metaCall(f, "facebook", `${base.replace(/\/$/, "")}/${ver}/${encodeURIComponent(pageId)}/feed`, { message, link: p.url, access_token: token }, extra);
    if (res.ok && j.id) return { status: "sent", provider: "facebook", providerId: String(j.id) };
    return metaOutcome("facebook", res, j, attempt);
  } catch (e) {
    return fail("facebook", e, attempt);
  }
}

// Instagram needs a picture with every post: the hub's standard card unless the connection names its own.
// https://developers.facebook.com/docs/instagram-platform/content-publishing
export async function postInstagram(f: Fetch, base: string, ver: string, igUser: string, token: string, imageUrl: string, p: Post, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const caption = p.kind === "social_test" ? `Test post from ${p.site}. New events and field news will be posted here.` : postText(p, 2000);
  const b = `${base.replace(/\/$/, "")}/${ver}/${encodeURIComponent(igUser)}`;
  try {
    const c = await metaCall(f, "instagram", `${b}/media`, { image_url: imageUrl, caption, access_token: token }, extra);
    if (!c.res.ok || !c.j.id) return metaOutcome("instagram", c.res, c.j, attempt);
    const r = await metaCall(f, "instagram", `${b}/media_publish`, { creation_id: String(c.j.id), access_token: token }, extra);
    if (r.res.ok && r.j.id) return { status: "sent", provider: "instagram", providerId: String(r.j.id) };
    const code = Number((r.j.error as { code?: number } | undefined)?.code ?? 0);
    if (code === 9007) return { status: "retry", provider: "instagram", detail: "Instagram was still processing the picture.", retrySeconds: 120 };
    return metaOutcome("instagram", r.res, r.j, attempt);
  } catch (e) {
    return fail("instagram", e, attempt);
  }
}

// https://developers.facebook.com/docs/threads/posts (text posts: 500 characters at most)
export async function postThreads(f: Fetch, base: string, userId: string, token: string, p: Post, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const text = p.kind === "social_test" ? `Test post from ${p.site}\nNew events and field news will be posted here.` : postText(p, 450);
  const b = `${base.replace(/\/$/, "")}/v1.0/${encodeURIComponent(userId)}`;
  try {
    const c = await metaCall(f, "threads", `${b}/threads`, { media_type: "TEXT", text, access_token: token }, extra);
    if (!c.res.ok || !c.j.id) return metaOutcome("threads", c.res, c.j, attempt);
    const r = await metaCall(f, "threads", `${b}/threads_publish`, { creation_id: String(c.j.id), access_token: token }, extra);
    if (r.res.ok && r.j.id) return { status: "sent", provider: "threads", providerId: String(r.j.id) };
    return metaOutcome("threads", r.res, r.j, attempt);
  } catch (e) {
    return fail("threads", e, attempt);
  }
}

// ---------- X ----------
// OAuth 1.0a user-context signature (HMAC-SHA1). https://docs.x.com/resources/fundamentals/authentication/oauth-1-0a/creating-a-signature
const pct = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
export interface XCreds { api_key: string; api_secret: string; access_token: string; access_secret: string }
export async function oauth1Header(method: string, url: string, k: XCreds, params: Record<string, string> = {},
  nonce = crypto.randomUUID().replace(/-/g, ""), ts = String(Math.floor(Date.now() / 1000))): Promise<string> {
  const o: Record<string, string> = {
    oauth_consumer_key: k.api_key, oauth_nonce: nonce, oauth_signature_method: "HMAC-SHA1", oauth_timestamp: ts, oauth_token: k.access_token, oauth_version: "1.0",
  };
  const pairs = Object.entries({ ...params, ...o }).map(([a, b]) => [pct(a), pct(b)]).sort((x, y) => (x[0] === y[0] ? (x[1] < y[1] ? -1 : 1) : x[0] < y[0] ? -1 : 1));
  const baseStr = method.toUpperCase() + "&" + pct(url) + "&" + pct(pairs.map(([a, b]) => a + "=" + b).join("&"));
  o.oauth_signature = b64(await hmac("SHA-1", pct(k.api_secret) + "&" + pct(k.access_secret), baseStr));
  return "OAuth " + Object.keys(o).sort().map((a) => `${pct(a)}="${pct(o[a])}"`).join(", ");
}
// X charges per post, and much more for a post with a link ($0.200 instead of $0.015, December 2026), so the link
// is left out unless the connection asks for it.
export function xText(p: Post, withLink: boolean): string {
  if (p.kind === "social_test") return `Test post from ${p.site}. New events and field news will be posted here.`;
  return withLink ? postText(p, 280, 23) : noUrl(postText(p, 280 + 25, 23), p.url); // the link line counts 25 (2 line breaks + 23)
}
export async function postX(f: Fetch, base: string, k: XCreds & { with_link?: boolean }, p: Post, attempt: number, extra: Record<string, string> = {}): Promise<Outcome & { disable?: boolean }> {
  const url = `${base.replace(/\/$/, "")}/2/tweets`;
  let res: Response;
  try {
    res = await f(url, {
      method: "POST",
      headers: withExtra({ Authorization: await oauth1Header("POST", url, k), "Content-Type": "application/json", "User-Agent": "airsoft-hub-notify/1" }, extra),
      body: JSON.stringify({ text: xText(p, !!k.with_link) }), signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return fail("x", e, attempt);
  }
  const j = await readJson(res);
  const data = j.data as { id?: string } | undefined;
  if (res.ok && data?.id) return { status: "sent", provider: "x", providerId: String(data.id) };
  const why = short(j.detail ?? j.title ?? (j.errors as { message?: string }[] | undefined)?.[0]?.message ?? j.message);
  if (res.status === 402) return { status: "failed", provider: "x", detail: "X: the developer account is out of credits. Add credits in the X Developer Console." };
  if (res.status === 403 && /duplicate/i.test(why)) return { status: "failed", provider: "x", detail: "X refused a duplicate post." };
  return retryOrFail("x", res, why, attempt, [401, 403]);
}
