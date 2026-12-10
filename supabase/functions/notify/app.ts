// The "notify" edge function (logic; index.ts only starts the server). Deploy with JWT verification off: every route checks its own credentials.
//
//   POST /notify/dispatch        pg_cron (header x-cron-secret): claim due messages, send them, report back
//   POST /notify/resend          Resend delivery webhooks (Svix signature, secret RESEND_WEBHOOK_SECRET)
//   POST /notify/twilio/status   Twilio delivery reports (X-Twilio-Signature, secret TWILIO_AUTH_TOKEN)
//   POST /notify/twilio/inbound  Texts sent to our number: STOP, START, HELP
//   POST /notify/unsub?t=...     One-click unsubscribe from the email's List-Unsubscribe header (RFC 8058)
//   GET  /notify/unsub?t=...     Sends people to the app's unsubscribe page
//   GET  /notify/ics?e=<id>      Calendar file for an event
//   POST /notify/feeds           pg_cron (header x-cron-secret): read the followed fields' accounts that are due
//   POST /notify/sink/...        Test stand-in for the providers, used while a mode is 'sink' (needs x-cron-secret)
//
// Secrets (Supabase dashboard > Edge Functions > Secrets). SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided.
//   RESEND_API_KEY, RESEND_WEBHOOK_SECRET
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_MESSAGING_SERVICE_SID (or TWILIO_FROM)
//   Optional: TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET to send with an API key instead of the auth token.
//   Optional: X_BEARER_TOKEN to read fields' X accounts (X charges per post read).
//   Optional: META_GRAPH_VERSION (like v26.0) for Facebook and Instagram posting; the default is in social.ts.
import { createClient } from "npm:@supabase/supabase-js@2.119.2";
import { type Job, links, renderEmail, renderSms, renderSocial } from "./render.ts";
import { GRAPH_VERSION, postBluesky, postDiscord, postFacebook, postInstagram, postMastodon, postTelegram, postThreads, postWebhook, postX, type XCreds } from "./social.ts";
import { buildIcs } from "./ics.ts";
import { type Fetch, type Outcome, sendResend, sendTwilio } from "./providers.ts";
import { formParams, verifySvix, verifyTwilio } from "./sigs.ts";
import { readSource, type Source } from "./feeds.ts";

const env = (k: string) => (Deno.env.get(k) ?? "").trim();
const SUPABASE_URL = env("SUPABASE_URL");
const graphVersion = () => /^v[0-9]{2,3}\.0$/.test(env("META_GRAPH_VERSION")) ? env("META_GRAPH_VERSION") : GRAPH_VERSION;
// deno-lint-ignore no-explicit-any
let client: any = null;
const db = () => (client ??= createClient(SUPABASE_URL, env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false, autoRefreshToken: false } }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const twiml = (msg?: string) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${msg ? `<Message>${msg.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</Message>` : ""}</Response>`,
    { headers: { "Content-Type": "text/xml" } });

// The part of the path after the function name, whatever prefix the platform adds.
export function subPath(pathname: string): string {
  const i = pathname.indexOf("/notify");
  if (i < 0) return pathname;
  const rest = pathname.slice(i + "/notify".length);
  return rest === "" ? "/" : rest;
}
// The public URL a provider called, which is what it signed.
const publicUrl = (sub: string, search: string) => `${SUPABASE_URL}/functions/v1/notify${sub}${search}`;

let cfgCache: { at: number; v: Record<string, unknown> } | null = null;
async function config(): Promise<Record<string, unknown>> {
  if (cfgCache && Date.now() - cfgCache.at < 60_000) return cfgCache.v;
  const { data, error } = await db().rpc("notif_config");
  if (error) throw error;
  cfgCache = { at: Date.now(), v: data as Record<string, unknown> };
  return cfgCache.v;
}

// ---------- sending ----------
function emailReady(mode: string): [boolean, string] {
  if (mode === "off") return [false, "Email is turned off (email_mode = off)."];
  if (mode === "sink") return [false, "Email goes to the test sink (email_mode = sink)."];
  return env("RESEND_API_KEY") ? [true, "Resend API key is set."] : [false, "Add the RESEND_API_KEY secret to send email."];
}
function twilioAuth() {
  const accountSid = env("TWILIO_ACCOUNT_SID");
  if (env("TWILIO_API_KEY_SID") && env("TWILIO_API_KEY_SECRET")) return { accountSid, user: env("TWILIO_API_KEY_SID"), pass: env("TWILIO_API_KEY_SECRET") };
  return { accountSid, user: accountSid, pass: env("TWILIO_AUTH_TOKEN") };
}
function smsReady(mode: string): [boolean, string] {
  if (mode === "off") return [false, "Texts are turned off (sms_mode = off)."];
  if (mode === "sink") return [false, "Texts go to the test sink (sms_mode = sink)."];
  const a = twilioAuth();
  if (!a.accountSid || !a.pass) return [false, "Add TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN to send texts."];
  if (!env("TWILIO_MESSAGING_SERVICE_SID") && !env("TWILIO_FROM")) return [false, "Add TWILIO_MESSAGING_SERVICE_SID (or TWILIO_FROM) to send texts."];
  return [true, "Twilio is set up."];
}

export async function deliver(job: Job, f: Fetch, secret: string): Promise<Outcome> {
  const fnBase = job.cfg.functions_url.replace(/\/$/, "") + "/notify";
  if (job.channel === "email") {
    const mode = job.cfg.email_mode;
    const sink = mode === "sink";
    const key = sink ? "sink" : env("RESEND_API_KEY");
    if (!key) return { status: "skipped", provider: "resend", detail: "Email is not set up on this site yet (no RESEND_API_KEY)." };
    const m = renderEmail(job);
    return sendResend(f, sink ? fnBase + "/sink/resend" : "https://api.resend.com", key, {
      from: job.cfg.mail_from, to: [job.to], subject: m.subject, html: m.html, text: m.text,
      ...(job.cfg.reply_to ? { reply_to: job.cfg.reply_to } : {}),
      ...(Object.keys(m.headers).length ? { headers: m.headers } : {}),
      ...(m.attachments.length ? { attachments: m.attachments } : {}),
      tags: [{ name: "kind", value: job.kind.replace(/[^A-Za-z0-9_-]/g, "_") }],
    }, `outbox-${job.id}`, job.attempt, sink ? { "x-cron-secret": secret } : {});
  }
  if (job.channel === "sms") {
    const mode = job.cfg.sms_mode;
    const sink = mode === "sink";
    const [ready, why] = smsReady(mode);
    if (!sink && !ready) return { status: "skipped", provider: "twilio", detail: "Texts are not set up on this site yet. " + why };
    const s = renderSms(job);
    const p = new URLSearchParams();
    p.set("To", job.to);
    const svc = sink ? "MGsink" : env("TWILIO_MESSAGING_SERVICE_SID");
    if (svc) p.set("MessagingServiceSid", svc); else p.set("From", env("TWILIO_FROM"));
    p.set("StatusCallback", fnBase + "/twilio/status");
    if (job.cfg.rcs_content_sid && s.card && svc) {
      // The Content Template made by /setup/rcs-card: an RCS card with a "View event" button (.../e/{{3}}/) and a
      // plain-text fallback ({{4}}). Twilio sends the card to phones with RCS and the text to everyone else.
      p.set("ContentSid", job.cfg.rcs_content_sid);
      p.set("ContentVariables", JSON.stringify({ "1": s.card.title, "2": s.card.body, "3": s.card.eventId, "4": s.body }));
    } else {
      p.set("Body", s.body);
      for (const u of s.mediaUrl) p.append("MediaUrl", u);
    }
    const auth = sink ? { accountSid: "ACsink", user: "ACsink", pass: "sink" } : twilioAuth();
    return sendTwilio(f, sink ? fnBase + "/sink/twilio" : "https://api.twilio.com", auth, p, job.attempt, sink ? { "x-cron-secret": secret } : {});
  }
  if (job.channel === "social" && job.target) {
    const t = job.target, c = t.config ?? {};
    const sink = job.cfg.social_mode === "sink";
    const base = fnBase + "/sink/" + t.kind;
    const x: Record<string, string> = sink ? { "x-cron-secret": secret } : {};
    const p = renderSocial(job);
    // In sink mode no real token or password leaves for the sink, so none can end up in its log.
    switch (t.kind) {
      case "discord": return postDiscord(f, sink ? base + "/webhook" : c.webhook_url, p, job.attempt, x);
      case "telegram": return postTelegram(f, sink ? base : "https://api.telegram.org", sink ? "TOKEN" : c.bot_token, c.chat_id, p, job.attempt, x);
      case "mastodon": return postMastodon(f, sink ? base : c.instance, sink ? "TOKEN" : c.token, p, `outbox-${job.id}`, job.attempt, x);
      case "bluesky": return postBluesky(f, sink ? base : c.pds, c.handle, sink ? "PASSWORD" : c.app_password, p, job.attempt, x);
      case "webhook": return postWebhook(f, sink ? base : c.url, c.secret ?? "", p, `outbox-${job.id}`, job.attempt, x);
      case "facebook": return postFacebook(f, sink ? base : "https://graph.facebook.com", graphVersion(), c.page_id, sink ? "TOKEN" : c.token, p, job.attempt, x);
      case "instagram":
        return postInstagram(f, sink ? base : "https://graph.facebook.com", graphVersion(), c.ig_user_id, sink ? "TOKEN" : c.token,
          c.image_url || links(job).app + "share/hub-card.jpg", p, job.attempt, x);
      case "threads": return postThreads(f, sink ? base : "https://graph.threads.net", c.user_id, sink ? "TOKEN" : c.token, p, job.attempt, x);
      case "x": {
        const k: XCreds = sink ? { api_key: "KEY", api_secret: "SECRET", access_token: "1-TOKEN", access_secret: "SECRET" }
          : { api_key: c.api_key, api_secret: c.api_secret, access_token: c.access_token, access_secret: c.access_secret };
        return postX(f, sink ? base : "https://api.x.com", { ...k, with_link: String(c.with_link) === "true" }, p, job.attempt, x);
      }
    }
    return { status: "failed", provider: "social", detail: "Unknown kind of account." };
  }
  return { status: "skipped", provider: "none", detail: "Unknown channel." };
}

async function report(job: Job, out: Outcome) {
  const { error } = await db().rpc("notif_done", {
    p_id: job.id, p_status: out.status, p_provider: out.provider, p_provider_id: out.providerId ?? null,
    p_detail: out.detail ?? null, p_retry_seconds: out.retrySeconds ?? null,
  });
  if (error) console.error("notif_done", job.id, error.message);
  if (job.channel === "social" && job.target && (out.status === "sent" || out.status === "failed")) {
    const { error: e2 } = await db().rpc("notif_target_result", {
      p_target: job.target.id, p_ok: out.status === "sent", p_detail: out.detail ?? null, p_disable: !!(out as { disable?: boolean }).disable,
    });
    if (e2) console.error("notif_target_result", job.id, e2.message);
  }
  if (out.optedOut && job.channel === "sms") {
    await db().rpc("notif_sms_inbound", { p_from: job.to, p_word: "stop" });
  }
}

export async function runDispatch(secret: string, f: Fetch = fetch, budgetMs = 45_000) {
  const started = Date.now();
  const stats = { sent: 0, retry: 0, failed: 0, skipped: 0 };
  const cfg = await config();
  const [er, ed] = emailReady(String(cfg.email_mode));
  const [sr, sd] = smsReady(String(cfg.sms_mode));
  await db().rpc("notif_health", { p_channel: "email", p_ready: er, p_detail: ed });
  await db().rpc("notif_health", { p_channel: "sms", p_ready: sr, p_detail: sd });
  const so = String(cfg.social_mode);
  await db().rpc("notif_health", { p_channel: "social", p_ready: so === "live", p_detail: so === "live" ? "Posting to connected accounts." : `social_mode = ${so}` });
  while (Date.now() - started < budgetMs) {
    const { data, error } = await db().rpc("notif_claim", { p_limit: 20 });
    if (error) throw new Error("notif_claim: " + error.message);
    const jobs = (data ?? []) as Job[];
    if (!jobs.length) break;
    for (const job of jobs) {
      let out: Outcome;
      try {
        out = await deliver(job, f, secret);
      } catch (e) {
        // A bug in a template must not take the whole run down. Retrying will not help, so record it.
        out = { status: "failed", provider: "notify", detail: "Could not build the message: " + String((e as Error).message).slice(0, 200) };
      }
      await report(job, out);
      stats[out.status]++;
    }
  }
  return stats;
}

// Reads the fields' accounts that are due and stores what's new. The database decides who hears about it.
export async function runFeeds(f: Fetch = fetch, budgetMs = 45_000) {
  const started = Date.now();
  const stats = { read: 0, failed: 0, posts: 0 };
  const xToken = env("X_BEARER_TOKEN");
  await db().rpc("notif_health", { p_channel: "x", p_ready: !!xToken, p_detail: xToken ? "X API key is set." : "Add the X_BEARER_TOKEN secret to read X accounts." });
  const opts = {
    xToken,
    allowPrivate: env("FEEDS_ALLOW_PRIVATE") === "1", // local tests only: lets the reader use addresses like 127.0.0.1
    bases: { youtube: env("YOUTUBE_BASE") || undefined, bluesky: env("BSKY_BASE") || undefined, x: env("X_BASE") || undefined },
  };
  while (Date.now() - started < budgetMs) {
    const { data, error } = await db().rpc("notif_feed_claim", { p_limit: 10 });
    if (error) throw new Error("notif_feed_claim: " + error.message);
    const list = (data ?? []) as Source[];
    if (!list.length) break;
    for (const s of list) {
      const r = await readSource(s, f, opts);
      const { data: d, error: e2 } = await db().rpc("notif_feed_done", {
        p_source: s.id, p_ok: r.ok, p_detail: r.detail ?? null, p_resolved: r.resolved ?? null, p_etag: r.etag ?? null,
        p_last_modified: r.lastModified ?? null, p_cursor: r.cursor ?? null, p_posts: r.posts,
      });
      if (e2) console.error("notif_feed_done", s.id, e2.message);
      if (r.ok) {
        stats.read++;
        stats.posts += Number((d as { inserted?: number } | null)?.inserted ?? 0);
      } else stats.failed++;
    }
  }
  return stats;
}

// ---------- routes ----------
async function cronOk(secret: string | null) {
  if (!secret) return false;
  const { data, error } = await db().rpc("notif_cron_ok", { p_secret: secret });
  return !error && data === true;
}

async function handleDispatch(req: Request, u: URL) {
  const secret = req.headers.get("x-cron-secret") ?? "";
  if (!(await cronOk(secret))) return json({ error: "Forbidden" }, 403);
  const work = runDispatch(secret);
  if (u.searchParams.get("wait") === "1") return json(await work);
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) {
    rt.waitUntil(work.catch((e: Error) => console.error("dispatch", e.message)));
    return json({ accepted: true }, 202);
  }
  return json(await work);
}

async function handleFeeds(req: Request, u: URL) {
  const secret = req.headers.get("x-cron-secret") ?? "";
  if (!(await cronOk(secret))) return json({ error: "Forbidden" }, 403);
  const work = runFeeds();
  if (u.searchParams.get("wait") === "1") return json(await work);
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) {
    rt.waitUntil(work.catch((e: Error) => console.error("feeds", e.message)));
    return json({ accepted: true }, 202);
  }
  return json(await work);
}

async function handleResend(req: Request) {
  const secret = env("RESEND_WEBHOOK_SECRET");
  if (!secret) return json({ error: "RESEND_WEBHOOK_SECRET is not set" }, 503);
  const body = await req.text();
  if (!(await verifySvix(secret, req.headers, body))) return json({ error: "Bad signature" }, 401);
  let ev: { type?: string; data?: { email_id?: string; bounce?: { type?: string; message?: string } } };
  try {
    ev = JSON.parse(body);
  } catch {
    return json({ error: "Bad JSON" }, 400);
  }
  const map: Record<string, string> = {
    "email.delivered": "delivered", "email.bounced": "bounced", "email.complained": "complained",
    "email.failed": "failed", "email.suppressed": "suppressed",
  };
  const what = map[ev.type ?? ""];
  const id = ev.data?.email_id;
  if (what && id) {
    const detail = what === "bounced" ? "Bounced: " + String(ev.data?.bounce?.message ?? ev.data?.bounce?.type ?? "").slice(0, 200)
      : what === "complained" ? "Marked as spam by the recipient." : what === "suppressed" ? "Resend did not send it: the address is on its suppression list."
      : what === "failed" ? "Resend could not send it." : null;
    const { error } = await db().rpc("notif_provider_event", { p_provider: "resend", p_provider_id: id, p_event: what, p_detail: detail });
    if (error) return json({ error: error.message }, 500);
  }
  return json({ ok: true });
}

async function twilioRequest(req: Request, sub: string, u: URL): Promise<Record<string, string[]> | Response> {
  const token = env("TWILIO_AUTH_TOKEN");
  if (!token) return json({ error: "TWILIO_AUTH_TOKEN is not set" }, 503);
  const params = formParams(await req.text());
  if (!(await verifyTwilio(token, publicUrl(sub, u.search), params, req.headers.get("x-twilio-signature")))) {
    return json({ error: "Bad signature" }, 401);
  }
  return params;
}

async function handleTwilioStatus(req: Request, sub: string, u: URL) {
  const params = await twilioRequest(req, sub, u);
  if (params instanceof Response) return params;
  const sid = params.MessageSid?.[0], st = params.MessageStatus?.[0], code = params.ErrorCode?.[0];
  if (sid && st) {
    const what = st === "delivered" || st === "read" ? "delivered" : st === "undelivered" || st === "failed" ? (code === "21610" ? "opted_out" : "failed") : null;
    if (what) {
      const detail = what === "delivered" ? (st === "read" ? "Read." : null) : `Twilio ${st}${code ? " (error " + code + ")" : ""}.`;
      const { error } = await db().rpc("notif_provider_event", { p_provider: "twilio", p_provider_id: sid, p_event: what, p_detail: detail });
      if (error) return json({ error: error.message }, 500);
    }
  }
  return new Response(null, { status: 204 });
}

const STOP = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
const START = new Set(["START", "UNSTOP", "YES"]);
const HELP = new Set(["HELP", "INFO"]);
async function handleTwilioInbound(req: Request, sub: string, u: URL) {
  const params = await twilioRequest(req, sub, u);
  if (params instanceof Response) return params;
  const from = params.From?.[0] ?? "";
  const word = (params.Body?.[0] ?? "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  const optType = (params.OptOutType?.[0] ?? "").toUpperCase(); // Present when Twilio's opt-out handling already replied.
  const kind = optType === "STOP" || STOP.has(word) ? "stop" : optType === "START" || START.has(word) ? "start" : optType === "HELP" || HELP.has(word) ? "help" : "other";
  if (kind === "stop" || kind === "start") {
    const { error } = await db().rpc("notif_sms_inbound", { p_from: from, p_word: kind });
    if (error) return json({ error: error.message }, 500);
  }
  if (optType) return twiml(); // Twilio already sent its own confirmation or help text.
  const cfg = await config();
  const site = String(cfg.site_name), app = String(cfg.app_url);
  if (kind === "other") return twiml(); // No reply to ordinary texts, so two automated numbers can't loop.
  if (kind === "help") {
    return twiml(`${site}: event alerts. Manage them at ${app}#profile. Msg & data rates may apply. Reply STOP to opt out.`);
  }
  return twiml(kind === "stop" ? `${site}: You won't get any more texts. Reply START to turn them back on.` : `${site}: Texts are back on. Reply STOP to opt out.`);
}

async function handleUnsub(req: Request, u: URL) {
  const t = u.searchParams.get("t") ?? "";
  if (req.method === "GET") {
    const cfg = await config();
    return new Response(null, { status: 302, headers: { Location: String(cfg.app_url) + "#unsubscribe/" + encodeURIComponent(t) } });
  }
  const { data, error } = await db().rpc("unsubscribe", { p_token: t });
  if (error) return json({ error: error.message }, 500);
  const r = data as { ok: boolean; error?: string };
  return json(r, r.ok ? 200 : 400);
}

async function handleIcs(u: URL, head = false) {
  const id = u.searchParams.get("e") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Missing event id" }, 400);
  const { data: ev, error } = await db().from("events").select("id,title,description,starts_at,ends_at,venue,city,postal_code,lat,lng,cancelled").eq("id", id).maybeSingle();
  if (error) return json({ error: error.message }, 500);
  if (!ev) return json({ error: "Event not found" }, 404);
  const cfg = await config();
  const app = String(cfg.app_url).replace(/\/?$/, "/");
  const ics = buildIcs(ev, { host: new URL(app).host, site: String(cfg.site_name), url: app + "#event/" + ev.id, alarmMin: 120 });
  // Plain text/calendar (UTF-8 is the format's default): Twilio checks this header with GET and HEAD before
  // it sends the file over MMS, and refuses a mismatch.
  const headers = { "Content-Type": "text/calendar", "Content-Disposition": `attachment; filename="event.ics"`, "Cache-Control": "public, max-age=300" };
  return new Response(head ? null : ics, { headers: head ? { ...headers, "Content-Length": String(new TextEncoder().encode(ics).length) } : headers });
}

// Creates the RCS card Content Template in Twilio once, and saves its SID. Run it with: select notify.create_rcs_card();
// https://www.twilio.com/docs/content/twiliocard
export function rcsTemplate(appUrl: string, site: string) {
  const app = appUrl.endsWith("/") ? appUrl : appUrl + "/";
  return {
    friendly_name: "airsoft_hub_event_card",
    language: "en",
    variables: {
      "1": "Saturday skirmish", "2": "Starts tomorrow at 9:00 AM. Quarry Field, Milton. Reply STOP to opt out.",
      "3": "00000000-0000-4000-8000-000000000000", "4": `${site}: Saturday skirmish starts tomorrow at 9:00 AM. Reply STOP to opt out.`,
    },
    types: {
      "twilio/card": { title: "{{1}}", body: "{{2}}", actions: [{ type: "URL", title: "View event", url: `${app}e/{{3}}/` }] },
      "twilio/text": { body: "{{4}}" },
    },
  };
}
async function handleRcsSetup(req: Request, f: Fetch = fetch) {
  const secret = req.headers.get("x-cron-secret") ?? "";
  if (!(await cronOk(secret))) return json({ error: "Forbidden" }, 403);
  const cfg = await config();
  const sink = cfg.sms_mode === "sink";
  const a = sink ? { accountSid: "ACsink", user: "ACsink", pass: "sink" } : twilioAuth();
  if (!sink && (!a.accountSid || !a.pass)) return json({ error: "Add the Twilio secrets first." }, 400);
  const base = sink ? String(cfg.functions_url).replace(/\/$/, "") + "/notify/sink/twilio-content" : "https://content.twilio.com";
  const res = await f(base + "/v1/Content", {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${a.user}:${a.pass}`), "Content-Type": "application/json", ...(sink ? { "x-cron-secret": secret } : {}) },
    body: JSON.stringify(rcsTemplate(String(cfg.app_url), String(cfg.site_name))), signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({})) as { sid?: string; message?: string };
  if (!res.ok || !j.sid) return json({ error: `Twilio ${res.status}: ${j.message ?? "no SID returned"}` }, 502);
  const { error } = await db().rpc("notif_set_rcs", { p_sid: j.sid });
  if (error) return json({ error: error.message }, 500);
  cfgCache = null;
  return json({ ok: true, sid: j.sid });
}

// Test stand-in: records what would have been sent and answers like the provider. Recipients containing
// fail500, rate429 or reject422 (email), or ending 5550000500 or 5550000610 (texts), simulate errors.
async function handleSink(req: Request, sub: string) {
  if (!(await cronOk(req.headers.get("x-cron-secret")))) return json({ error: "Forbidden" }, 403);
  const body = await req.text();
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = /authorization|secret/i.test(k) ? "(hidden)" : v;
  });
  const { error } = await db().rpc("notif_sink_add", { p_path: sub, p_headers: headers, p_body: body });
  if (error) return json({ error: error.message }, 500);
  if (sub.startsWith("/sink/resend")) {
    const to = JSON.stringify((JSON.parse(body || "{}") as { to?: unknown }).to ?? "");
    if (to.includes("fail500")) return json({ name: "internal_server_error", message: "Simulated outage" }, 500);
    if (to.includes("rate429")) return new Response(JSON.stringify({ name: "rate_limit_exceeded", message: "Too many requests" }), { status: 429, headers: { "Content-Type": "application/json", "retry-after": "2" } });
    if (to.includes("reject422")) return json({ name: "validation_error", message: "Invalid `to` field." }, 422);
    return json({ id: "sink-" + crypto.randomUUID() });
  }
  if (sub.startsWith("/sink/twilio/")) {
    const to = new URLSearchParams(body).get("To") ?? "";
    if (to.endsWith("5550000610")) return json({ code: 21610, message: "Attempt to send to unsubscribed recipient", status: 400 }, 400);
    if (to.endsWith("5550000500")) return json({ code: 20500, message: "Simulated outage", status: 500 }, 500);
    return json({ sid: "SMsink" + crypto.randomUUID().replace(/-/g, "").slice(0, 26), status: "queued" }, 201);
  }
  if (sub.startsWith("/sink/twilio-content")) return json({ sid: "HX" + crypto.randomUUID().replace(/-/g, "") }, 201);
  if (sub.startsWith("/sink/discord")) return json({ id: "sink-" + crypto.randomUUID() });
  if (sub.startsWith("/sink/telegram")) return json({ ok: true, result: { message_id: 1 } });
  if (sub.startsWith("/sink/mastodon")) return json({ id: "sink-" + crypto.randomUUID() });
  if (sub.startsWith("/sink/x/")) return json({ data: { id: String(Date.now()), text: "" } }, 201);
  if (sub.startsWith("/sink/facebook/") || sub.startsWith("/sink/instagram/") || sub.startsWith("/sink/threads/")) {
    return json({ id: String(Date.now()) + String(Math.floor(Math.random() * 1000)) });
  }
  if (sub.endsWith("com.atproto.server.createSession")) return json({ accessJwt: "sink-jwt", did: "did:plc:sink" });
  if (sub.endsWith("com.atproto.repo.createRecord")) return json({ uri: "at://did:plc:sink/app.bsky.feed.post/" + crypto.randomUUID().slice(0, 8), cid: "sink" });
  return json({ ok: true, id: "sink-" + crypto.randomUUID() });
}

export async function handler(req: Request): Promise<Response> {
  const u = new URL(req.url);
  const sub = subPath(u.pathname);
  try {
    if (req.method === "POST" && sub === "/dispatch") return await handleDispatch(req, u);
    if (req.method === "POST" && sub === "/feeds") return await handleFeeds(req, u);
    if (req.method === "POST" && sub === "/resend") return await handleResend(req);
    if (req.method === "POST" && sub === "/twilio/status") return await handleTwilioStatus(req, sub, u);
    if (req.method === "POST" && sub === "/twilio/inbound") return await handleTwilioInbound(req, sub, u);
    if ((req.method === "POST" || req.method === "GET") && sub === "/unsub") return await handleUnsub(req, u);
    if ((req.method === "GET" || req.method === "HEAD") && sub === "/ics") return await handleIcs(u, req.method === "HEAD");
    if (req.method === "POST" && sub === "/setup/rcs-card") return await handleRcsSetup(req);
    if (req.method === "POST" && sub.startsWith("/sink/")) return await handleSink(req, sub);
    if (req.method === "GET" && sub === "/health") return json({ ok: true });
    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error(sub, (e as Error).message);
    return json({ error: "Server error" }, 500);
  }
}
