// Turns a job from notif_claim() into an email or a text message. Pure functions: no network, no database.
import { buildIcs } from "./ics.ts";
import { b64 } from "./sigs.ts";
import type { Post } from "./social.ts";

export interface Ev {
  id: string; title: string; description?: string | null; starts_at: string; ends_at?: string | null;
  venue?: string | null; city?: string | null; postal_code?: string | null; lat?: number | null; lng?: number | null;
  price_cents?: number | null; prepay_required?: boolean | null; capacity?: number | null; reg_count?: number | null;
  cancelled?: boolean | null; field_name?: string | null; host_name?: string | null; km?: number | null;
}
export interface Cfg {
  site_name: string; app_url: string; functions_url: string; mail_from: string; reply_to?: string | null;
  postal_address?: string | null; email_mode: string; sms_mode: string; social_mode?: string;
  sms_mms?: boolean; rcs_content_sid?: string | null; site_tz?: string; social_tags?: string; share_pages?: boolean;
}
export interface Job {
  id: number; channel: "email" | "sms" | "social"; kind: string; attempt: number; created_at: string; to: string;
  user: { id: string; name: string; tz: string };
  event?: Ev | null; events?: Ev[] | null; payload: Record<string, unknown>;
  unsub?: { scope: string; token: string } | null;
  target?: { id: string; kind: string; label: string; config: Record<string, string> } | null;
  cfg: Cfg;
}
export interface Email {
  subject: string; text: string; html: string; headers: Record<string, string>;
  attachments: { filename: string; content: string; content_type: string }[];
}
export interface Sms { body: string; mediaUrl: string[]; card: { title: string; body: string; url: string; eventId: string } | null }

// ---------- formatting ----------
const oneLine = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();
export const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function dt(iso: string, tz: string, o: Intl.DateTimeFormatOptions): string {
  let s: string;
  try {
    s = new Intl.DateTimeFormat("en-US", { timeZone: tz, ...o }).format(new Date(iso));
  } catch {
    s = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...o }).format(new Date(iso));
  }
  return s.replace(/[\u202f\u00a0]/g, " ");
}
function zone(iso: string, tz: string): string {
  try {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" }).formatToParts(new Date(iso));
    return p.find((x) => x.type === "timeZoneName")?.value ?? "";
  } catch {
    return "UTC";
  }
}
function ymd(iso: string | number, tz: string): number {
  const s = dt(new Date(iso).toISOString(), tz, { year: "numeric", month: "2-digit", day: "2-digit" }); // MM/DD/YYYY
  const [m, d, y] = s.split("/").map(Number);
  return Date.UTC(y, m - 1, d) / 864e5;
}
export function dayWord(iso: string, tz: string, now = Date.now()): string {
  const n = ymd(iso, tz) - ymd(now, tz);
  if (n === 0) return "today";
  if (n === 1) return "tomorrow";
  if (n > 1 && n < 7) return "on " + dt(iso, tz, { weekday: "long" });
  return "on " + day(iso, tz, now);
}
function day(iso: string, tz: string, now = Date.now()): string {
  const sameYear = dt(iso, tz, { year: "numeric" }) === dt(new Date(now).toISOString(), tz, { year: "numeric" });
  return dt(iso, tz, sameYear ? { weekday: "short", month: "short", day: "numeric" } : { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}
const time = (iso: string, tz: string) => dt(iso, tz, { hour: "numeric", minute: "2-digit" });

export function when(ev: { starts_at: string; ends_at?: string | null }, tz: string, now = Date.now()): string {
  const d1 = day(ev.starts_at, tz, now), t1 = time(ev.starts_at, tz), z = zone(ev.starts_at, tz);
  if (!ev.ends_at) return `${d1}, ${t1} ${z}`;
  const d2 = day(ev.ends_at, tz, now), t2 = time(ev.ends_at, tz);
  return d1 === d2 ? `${d1}, ${t1} to ${t2} ${z}` : `${d1}, ${t1} to ${d2}, ${t2} ${z}`;
}
export function place(ev: { field_name?: string | null; venue?: string | null; city?: string | null }): string {
  const parts: string[] = [];
  for (const p of [ev.field_name, ev.venue, ev.city]) {
    const v = oneLine(p);
    if (v && !parts.some((x) => x.toLowerCase() === v.toLowerCase())) parts.push(v);
  }
  return parts.join(", ");
}
const money = (cents: number) => new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(cents / 100);

// Keeps our own text inside the GSM-7 alphabet, so a text costs 1 segment per 160 characters instead of 70.
export function gsm(s: string): string {
  return s.replace(/[\u2018\u2019\u201b\u2032]/g, "'").replace(/[\u201c\u201d\u2033]/g, '"').replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u2026/g, "...").replace(/[\u00a0\u2007\u202f\u2009]/g, " ").replace(/\s+/g, " ").trim();
}
function clip(s: string, n: number): string {
  const a = Array.from(s);
  return a.length <= n ? s : a.slice(0, n - 1).join("") + "...";
}

// ---------- links ----------
export function links(j: Job) {
  const app = j.cfg.app_url.endsWith("/") ? j.cfg.app_url : j.cfg.app_url + "/";
  const fn = j.cfg.functions_url.replace(/\/$/, "") + "/notify";
  const ev = j.event;
  return {
    app,
    events: app + "#events",
    messages: app + "#messages",
    settings: app + "#profile",
    following: app + "#following",
    field: (id: string) => app + "#field/" + id,
    event: (id: string) => app + "#event/" + id,
    map: (e: Ev) => `https://www.openstreetmap.org/?mlat=${e.lat}&mlon=${e.lng}#map=15/${e.lat}/${e.lng}`,
    ics: (id: string) => fn + "/ics?e=" + encodeURIComponent(id),
    unsubPage: j.unsub ? app + "#unsubscribe/" + encodeURIComponent(j.unsub.token) : null,
    unsubPost: j.unsub ? fn + "/unsub?t=" + encodeURIComponent(j.unsub.token) : null,
    evUrl: ev ? app + "#event/" + ev.id : app + "#events",
  };
}
const hostOf = (url: string) => {
  try {
    return new URL(url).host || "hub";
  } catch {
    return "hub";
  }
};

// ---------- email ----------
export interface FPost { id: string; field_id: string; field_name?: string; kind: string; url?: string | null; title?: string; body?: string; posted_at?: string }
export const NETWORK: Record<string, string> = { youtube: "YouTube", bluesky: "Bluesky", mastodon: "Mastodon", rss: "their website", x: "X", announcement: "Airsoft Hub" };
// Where a post lives, in words. Shared news is named after the site it links to.
export function netName(p: { kind: string; url?: string | null }): string {
  if (p.kind !== "shared") return NETWORK[p.kind] ?? "the web";
  let h = "";
  try {
    h = new URL(String(p.url ?? "")).hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
  } catch { /* not a link */ }
  const named: [RegExp, string][] = [[/(^|\.)(facebook\.com|fb\.com|fb\.watch)$/, "Facebook"], [/(^|\.)instagram\.com$/, "Instagram"],
    [/(^|\.)tiktok\.com$/, "TikTok"], [/(^|\.)(youtube\.com|youtu\.be)$/, "YouTube"], [/(^|\.)(x\.com|twitter\.com)$/, "X"],
    [/(^|\.)threads\.(net|com)$/, "Threads"], [/(^|\.)reddit\.com$/, "Reddit"], [/(^|\.)discord\.(gg|com)$/, "Discord"]];
  for (const [re, name] of named) if (re.test(h)) return name;
  return h || "the web";
}
const postLine = (p: FPost) => oneLine(p.title || "") || clip(oneLine(p.body || ""), 140) || "New post";
interface Mail {
  subject: string; preheader: string; heading: string; paras: (string | null | false | undefined)[];
  event?: Ev | null; changes?: { was: string; now: string } | null; list?: Ev[] | null; posts?: FPost[] | null;
  cta?: { label: string; url: string } | null; reason: string; ics?: boolean;
}

const REASONS: Record<string, string> = {
  remind: "you registered for this event",
  updates: "you are registered for this event",
  nearby: "you asked for emails about new events near you",
  dm: "you get an email when someone messages you",
  host: "you asked for an email when someone registers for your events",
  fields: "you follow this field",
  all: "you asked for a test email",
};

function mailFor(j: Job, now: number): Mail {
  const site = j.cfg.site_name, tz = j.user.tz, ev = j.event as Ev, L = links(j), p = j.payload ?? {};
  const name = oneLine(j.user.name), title = ev ? oneLine(ev.title) : "";
  const party = Number(p.party_size || 1);
  // Someone on the waitlist isn't going yet: say so, and don't hand them a calendar entry.
  const onWait = !!p.waitlisted && j.kind !== "host_registration";
  const scope = j.unsub?.scope ?? "all";
  const reason = onWait && (scope === "remind" || scope === "updates") ? "you are on the waitlist for this event" : REASONS[scope] ?? REASONS.all;
  const view = ev ? { label: "View event", url: L.evUrl } : null;
  switch (j.kind) {
    case "registered":
      return {
        subject: `You're registered: ${title}`, preheader: `${when(ev, tz, now)} at ${place(ev)}`, heading: "You're registered",
        paras: [`Hi ${name}, you're registered for ${title}.`, party > 1 ? `Your group: ${party} players.` : null,
          ev.prepay_required && !p.paid ? "The host asks for payment before the day. Their payment details are on the event page." : null,
          "A calendar file is attached so you can add it to your calendar."],
        event: ev, cta: view, reason, ics: true,
      };
    case "waitlisted":
      return {
        subject: `You're on the waitlist: ${title}`, preheader: "We'll email you if a spot opens up.", heading: "You're on the waitlist",
        paras: [`Hi ${name}, ${title} is full, so you're on the waitlist.`, "If a spot opens up you'll be moved in automatically, and we'll email you."],
        event: ev, cta: view, reason,
      };
    case "promoted":
      return {
        subject: `You're in: a spot opened up for ${title}`, preheader: `${when(ev, tz, now)} at ${place(ev)}`, heading: "A spot opened up",
        paras: [`Hi ${name}, a spot opened up and you've been moved off the waitlist. You're now registered for ${title}.`,
          "A calendar file is attached so you can add it to your calendar."],
        event: ev, cta: view, reason, ics: true,
      };
    case "reminder":
      return {
        subject: `Reminder: ${title} is ${dayWord(ev.starts_at, tz, now)} at ${time(ev.starts_at, tz)}`,
        preheader: `${place(ev)}`, heading: `See you ${dayWord(ev.starts_at, tz, now)}`,
        paras: [`Hi ${name}, this is a reminder that ${title} starts ${dayWord(ev.starts_at, tz, now)} at ${time(ev.starts_at, tz)}.`,
          ev.prepay_required && !p.paid ? "The host hasn't marked your payment as received yet. Check the event page for their payment details." : null,
          "If you can't make it, cancel your spot on the event page so someone on the waitlist can take it."],
        event: ev, cta: view, reason,
      };
    case "changed": {
      const b = (p.before ?? {}) as Record<string, string>;
      const before = { ...ev, starts_at: b.starts_at ?? ev.starts_at, ends_at: b.ends_at ?? null, venue: b.venue ?? ev.venue, city: b.city ?? ev.city };
      return {
        subject: `Changed: ${title}`, preheader: `Now ${when(ev, tz, now)}`, heading: "The event details changed",
        paras: [`Hi ${name}, the host changed the time or place of ${title}, which you're ${onWait ? "on the waitlist for" : "registered for"}.`,
          onWait ? null : "An updated calendar file is attached."],
        changes: { was: `${when(before, tz, now)}, ${place(before)}`, now: `${when(ev, tz, now)}, ${place(ev)}` },
        event: ev, cta: view, reason, ics: !onWait,
      };
    }
    case "cancelled":
      return {
        subject: `Cancelled: ${title}`, preheader: `${when(ev, tz, now)} is off.`, heading: "The event was cancelled",
        paras: [`Hi ${name}, the host cancelled ${title}, which was on ${when(ev, tz, now)}.`,
          !onWait && (ev.prepay_required || p.paid) ? "If you paid in advance, contact the host about a refund." : null,
          onWait ? null : "The attached calendar file marks it as cancelled."],
        event: ev, cta: view, reason, ics: !onWait,
      };
    case "reopened":
      return {
        subject: `Back on: ${title}`, preheader: `${when(ev, tz, now)} at ${place(ev)}`, heading: "The event is back on",
        paras: [`Hi ${name}, the host reopened ${title}. ${onWait ? "You're still on the waitlist." : "You're still registered."}`,
          onWait ? null : "An updated calendar file is attached."],
        event: ev, cta: view, reason, ics: !onWait,
      };
    case "host_registration": {
      const who = oneLine(p.who_name || "Someone");
      const wl = !!p.waitlisted;
      const spots = ev.capacity ? `${ev.reg_count ?? 0} of ${ev.capacity} spots are taken.` : `${ev.reg_count ?? 0} players registered so far.`;
      return {
        subject: `${who} ${wl ? "joined the waitlist for" : "registered for"} ${title}`, preheader: spots,
        heading: wl ? "New on the waitlist" : "New registration",
        paras: [`${who} ${wl ? "joined the waitlist for" : "registered for"} ${title}${party > 1 ? `, with a group of ${party}` : ""}.`, spots],
        event: ev, cta: { label: "Manage registrations", url: L.evUrl }, reason,
      };
    }
    case "nearby": {
      const list = (j.events ?? []) as Ev[];
      const n = list.length;
      return {
        subject: n === 1 ? `New event near you: ${oneLine(list[0].title)}` : `${n} new events near you`,
        preheader: list.slice(0, 3).map((e) => oneLine(e.title)).join(", "),
        heading: n === 1 ? "A new event near you" : `${n} new events near you`,
        paras: [`Hi ${name}, ${n === 1 ? "this event was" : "these events were"} posted near you.`],
        list: list.slice(0, 10),
        cta: { label: n > 10 ? `See all ${n} events` : "See events near you", url: L.events }, reason,
      };
    }
    case "dm": {
      const who = oneLine(p.sender_name || "Someone");
      return {
        subject: `${who} sent you a message on ${site}`, preheader: "Open Messages to read it and reply.", heading: "You have a new message",
        paras: [`Hi ${name}, ${who} sent you a message. Open Messages to read it and reply.`],
        cta: { label: "Open messages", url: L.messages }, reason,
      };
    }
    case "field_event": {
      const fn = oneLine((p.field as { name?: string })?.name || "a field you follow");
      return {
        subject: `New at ${fn}: ${title}`, preheader: `${when(ev, tz, now)}`, heading: `New event at ${fn}`,
        paras: [`Hi ${name}, ${fn} has a new event: ${title}.`, "Register on the event page if you'd like to go."],
        event: ev, cta: view, reason,
      };
    }
    case "field_event_changed": {
      const fn = oneLine((p.field as { name?: string })?.name || "a field you follow");
      const b = (p.before ?? {}) as Record<string, string>;
      const before = { ...ev, starts_at: b.starts_at ?? ev.starts_at, ends_at: b.ends_at ?? null, venue: b.venue ?? ev.venue, city: b.city ?? ev.city };
      return {
        subject: `Changed: ${title} at ${fn}`, preheader: `Now ${when(ev, tz, now)}`, heading: "An event you heard about changed",
        paras: [`Hi ${name}, the time or place of ${title} at ${fn} changed.`],
        changes: { was: `${when(before, tz, now)}, ${place(before)}`, now: `${when(ev, tz, now)}, ${place(ev)}` },
        event: ev, cta: view, reason,
      };
    }
    case "field_event_cancelled": {
      const fn = oneLine((p.field as { name?: string })?.name || "a field you follow");
      return {
        subject: `Cancelled: ${title} at ${fn}`, preheader: `${when(ev, tz, now)} is off.`, heading: "An event you heard about was cancelled",
        paras: [`Hi ${name}, ${title} at ${fn}, which was on ${when(ev, tz, now)}, was cancelled.`],
        event: ev, cta: { label: `Open ${fn}`, url: L.field(String((p.field as { id?: string })?.id ?? p.field_id ?? "")) }, reason,
      };
    }
    case "field_announcement": {
      const f = (p.field ?? {}) as { id?: string; name?: string };
      const fn = oneLine(f.name || "A field you follow");
      const post = (p.post ?? {}) as FPost;
      const head = oneLine(post.title || "");
      const parts = String(post.body ?? "").split(/\n{2,}/).map((x) => oneLine(x)).filter(Boolean).slice(0, 8);
      return {
        subject: `${fn}: ${head || clip(oneLine(post.body || ""), 70)}`, preheader: clip(oneLine(post.body || ""), 120), heading: head || `News from ${fn}`,
        paras: [`${fn} posted an update:`, ...parts],
        cta: { label: `Open ${fn}`, url: L.field(String(f.id ?? p.field_id ?? "")) }, reason,
      };
    }
    case "field_digest": {
      const posts = ((p.posts ?? []) as FPost[]).slice(0, 20);
      const names = [...new Set(posts.map((x) => oneLine(x.field_name || "")).filter(Boolean))];
      return {
        subject: names.length === 1 ? `New from ${names[0]}` : `New from ${names.length} fields you follow`,
        preheader: posts.slice(0, 2).map(postLine).join(" · "),
        heading: names.length === 1 ? `New from ${names[0]}` : "New from fields you follow",
        paras: [`Hi ${name}, here's what ${names.length === 1 ? names[0] + " has" : "the fields you follow have"} posted since yesterday.`],
        posts, cta: { label: "See everything you follow", url: L.following }, reason: names.length === 1 ? reason : "you follow these fields",
      };
    }
    case "test":
      return {
        subject: `Test email from ${site}`, preheader: "Email alerts are working.", heading: "Email alerts are working",
        paras: [`Hi ${name}, this is the test email you asked for. If you can read it, email alerts reach you.`],
        cta: { label: "Change email settings", url: L.settings }, reason,
      };
  }
  throw new Error("No email template for " + j.kind);
}

function eventBox(ev: Ev, j: Job, html: boolean, now: number): string {
  const tz = j.user.tz, L = links(j);
  const rows: [string, string][] = [["When", when(ev, tz, now)], ["Where", place(ev) || "See the event page"]];
  if (ev.host_name) rows.push(["Host", oneLine(ev.host_name)]);
  if (ev.price_cents) rows.push(["Price", money(ev.price_cents) + (ev.prepay_required ? ", paid in advance" : "")]);
  if (ev.km != null && j.kind === "nearby") rows.push(["Distance", `${ev.km} km from your area`]);
  if (!html) {
    return [oneLine(ev.title), ...rows.map(([k, v]) => `${k}: ${v}`), `Map: ${L.map(ev)}`, ...(j.kind === "nearby" ? [`Event page: ${L.event(ev.id)}`] : [])].join("\n");
  }
  const a = (href: string, t: string) => `<a href="${esc(href)}" style="color:#c2410c">${esc(t)}</a>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;border:1px solid #e3e5e8;border-radius:6px">` +
    `<tr><td style="padding:14px 16px;font:15px/1.5 Arial,Helvetica,sans-serif;color:#1f2328">` +
    `<div style="font-weight:700;font-size:16px;margin-bottom:6px">${j.kind === "nearby" ? a(L.event(ev.id), oneLine(ev.title)) : esc(oneLine(ev.title))}</div>` +
    rows.map(([k, v]) => `<div><span style="color:#5f6670">${esc(k)}:</span> ${esc(v)}</div>`).join("") +
    `<div style="margin-top:8px">${a(L.map(ev), "Open the map")}${j.kind === "nearby" || j.kind === "cancelled" || j.kind === "field_event_cancelled" || (j.payload?.waitlisted && j.kind !== "host_registration") ? "" : " &nbsp; " + a(L.ics(ev.id), "Add to calendar")}</div>` +
    `</td></tr></table>`;
}

export function renderEmail(j: Job, now = Date.now()): Email {
  const m = mailFor(j, now), L = links(j), site = j.cfg.site_name;
  const paras = m.paras.filter((x): x is string => !!x);
  const address = oneLine(j.cfg.postal_address || "");
  const subject = oneLine(m.subject);

  // Plain text
  const t: string[] = [m.heading, "", ...paras.flatMap((x) => [x, ""])];
  if (m.changes) t.push(`Was: ${m.changes.was}`, `Now: ${m.changes.now}`, "");
  if (m.event && j.kind !== "nearby") t.push(eventBox(m.event, j, false, now), "");
  if (m.list) for (const e of m.list) t.push(eventBox(e, j, false, now), "");
  if (m.posts) {
    let last = "";
    for (const ps of m.posts) {
      const fname = oneLine(ps.field_name || "");
      if (fname && fname !== last) t.push(fname, "-".repeat(Math.min(fname.length, 40)));
      last = fname;
      t.push(`${postLine(ps)} (on ${netName(ps)})`);
      if (ps.title && ps.body) t.push(clip(oneLine(ps.body), 200));
      if (ps.url && /^https?:\/\//.test(ps.url)) t.push(ps.url);
      t.push("");
    }
  }
  if (m.cta) t.push(`${m.cta.label}: ${m.cta.url}`, "");
  t.push("--", `You're getting this because ${m.reason}.`, `Change what we email you: ${L.settings}`);
  if (L.unsubPage) t.push(`Unsubscribe from these emails: ${L.unsubPage}`);
  t.push(address ? `${site}, ${address}` : site);
  const text = t.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";

  // HTML
  const P = (s: string) => `<p style="margin:0 0 12px">${esc(s)}</p>`;
  let body = `<h1 style="margin:0 0 14px;font:700 21px/1.3 Arial,Helvetica,sans-serif;color:#1f2328">${esc(m.heading)}</h1>` + paras.map(P).join("");
  if (m.changes) {
    body += `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 4px;font:15px/1.5 Arial,Helvetica,sans-serif">` +
      `<tr><td style="padding:2px 12px 2px 0;color:#5f6670;vertical-align:top">Was</td><td style="padding:2px 0;color:#5f6670;text-decoration:line-through">${esc(m.changes.was)}</td></tr>` +
      `<tr><td style="padding:2px 12px 2px 0;color:#5f6670;vertical-align:top">Now</td><td style="padding:2px 0;font-weight:700">${esc(m.changes.now)}</td></tr></table>`;
  }
  if (m.event && j.kind !== "nearby") body += eventBox(m.event, j, true, now);
  if (m.list) body += m.list.map((e) => eventBox(e, j, true, now)).join("");
  if (m.posts) {
    let last = "";
    for (const ps of m.posts) {
      const fname = oneLine(ps.field_name || "");
      if (fname && fname !== last) {
        body += `<h2 style="margin:18px 0 6px;font:700 16px/1.3 Arial,Helvetica,sans-serif;color:#1f2328">${ps.field_id ? `<a href="${esc(L.field(ps.field_id))}" style="color:#1f2328">${esc(fname)}</a>` : esc(fname)}</h2>`;
      }
      last = fname;
      const link = ps.url && /^https?:\/\//.test(ps.url) ? ps.url : null;
      body += `<div style="margin:0 0 12px;padding:10px 12px;border:1px solid #e3e5e8;border-radius:6px">` +
        `<div style="font-weight:700">${esc(postLine(ps))}</div>` +
        (ps.title && ps.body ? `<div style="color:#3d434b;margin-top:4px">${esc(clip(oneLine(ps.body), 200))}</div>` : "") +
        `<div style="margin-top:6px;font-size:13px;color:#5f6670">On ${esc(netName(ps))}${link ? ` &middot; <a href="${esc(link)}" style="color:#c2410c">Open it</a>` : ""}</div></div>`;
    }
  }
  if (m.cta) {
    body += `<p style="margin:20px 0 4px"><a href="${esc(m.cta.url)}" style="display:inline-block;background:#c2410c;color:#ffffff;text-decoration:none;font-weight:700;padding:11px 20px;border-radius:6px">${esc(m.cta.label)}</a></p>`;
  }
  const foot = `You're getting this because ${esc(m.reason)}. ` +
    `<a href="${esc(L.settings)}" style="color:#5f6670">Change what we email you</a>` +
    (L.unsubPage ? `, or <a href="${esc(L.unsubPage)}" style="color:#5f6670">unsubscribe from these emails</a>.` : ".") +
    `<br>${esc(site)}${address ? ", " + esc(address) : ""}`;
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light"><title>${esc(subject)}</title></head>` +
    `<body style="margin:0;padding:0;background:#f2f3f5">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f2f3f5">${esc(oneLine(m.preheader))}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3f5"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e3e5e8;border-radius:8px">` +
    `<tr><td style="padding:18px 24px;border-bottom:3px solid #c2410c;font:700 17px/1.3 Arial,Helvetica,sans-serif;color:#1f2328">${esc(site)}</td></tr>` +
    `<tr><td style="padding:24px;font:15px/1.55 Arial,Helvetica,sans-serif;color:#1f2328">${body}</td></tr>` +
    `<tr><td style="padding:16px 24px;border-top:1px solid #e3e5e8;font:12px/1.5 Arial,Helvetica,sans-serif;color:#5f6670">${foot}</td></tr>` +
    `</table></td></tr></table></body></html>`;

  const headers: Record<string, string> = {};
  if (L.unsubPost) {
    headers["List-Unsubscribe"] = `<${L.unsubPost}>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  const attachments: Email["attachments"] = [];
  if (m.ics && m.event) {
    const ics = buildIcs({ ...m.event, cancelled: j.kind === "cancelled" }, { host: hostOf(L.app), site, url: L.event(m.event.id), now, alarmMin: j.kind === "cancelled" ? 0 : 120 });
    attachments.push({ filename: slug(m.event.title) + ".ics", content: b64(new TextEncoder().encode(ics)), content_type: "text/calendar; charset=utf-8" });
  }
  return { subject, text, html, headers, attachments };
}

export function slug(s: string): string {
  return oneLine(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "event";
}

// ---------- text messages ----------
export function renderSms(j: Job, now = Date.now()): Sms {
  const site = j.cfg.site_name, tz = j.user.tz, ev = j.event as Ev, L = links(j), p = j.payload ?? {};
  const title = ev ? clip(oneLine(ev.title), 60) : "";
  const stop = " Reply STOP to opt out.";
  let body: string, card: Sms["card"] = null;
  const mk = (t: string, b: string, id: string) => ({ title: t, body: b + stop, url: L.event(id), eventId: id });
  switch (j.kind) {
    case "soon":
      body = `${site}: ${title} starts ${dayWord(ev.starts_at, tz, now)} at ${time(ev.starts_at, tz)}, ${clip(place(ev), 60)}. ${L.evUrl}${stop}`;
      card = mk(title, `Starts ${dayWord(ev.starts_at, tz, now)} at ${time(ev.starts_at, tz)}. ${clip(place(ev), 80)}.`, ev.id);
      break;
    case "promoted":
      body = `${site}: A spot opened up. You're in for ${title}, ${day(ev.starts_at, tz, now)} at ${time(ev.starts_at, tz)}. ${L.evUrl}${stop}`;
      card = mk(`You're in: ${title}`, `${when(ev, tz, now)}. ${clip(place(ev), 80)}.`, ev.id);
      break;
    case "cancelled":
      body = `${site}: ${title} on ${day(ev.starts_at, tz, now)} was cancelled by the host. ${L.evUrl}${stop}`;
      card = mk(`Cancelled: ${title}`, `${when(ev, tz, now)} is off.`, ev.id);
      break;
    case "changed":
      body = `${site}: ${title} changed. Now ${when(ev, tz, now)}, ${clip(place(ev), 60)}. ${L.evUrl}${stop}`;
      card = mk(`Changed: ${title}`, `Now ${when(ev, tz, now)}. ${clip(place(ev), 80)}.`, ev.id);
      break;
    case "nearby": {
      const list = (j.events ?? []) as Ev[];
      const first = list[0];
      if (list.length === 1) {
        body = `${site}: New event near you: ${clip(oneLine(first.title), 60)}, ${day(first.starts_at, tz, now)}. ${L.event(first.id)}${stop}`;
        card = mk(`New event near you: ${clip(oneLine(first.title), 60)}`, `${when(first, tz, now)}. ${clip(place(first), 80)}.`, first.id);
      } else {
        body = `${site}: ${list.length} new events near you, starting with ${clip(oneLine(first.title), 50)} on ${day(first.starts_at, tz, now)}. ${L.events}${stop}`;
      }
      break;
    }
    case "field_event": {
      const fn = clip(oneLine((p.field as { name?: string })?.name || "A field you follow"), 40);
      body = `${site}: New at ${fn}: ${title}, ${day(ev.starts_at, tz, now)} at ${time(ev.starts_at, tz)}. ${L.evUrl}${stop}`;
      card = mk(`New at ${fn}: ${title}`, `${when(ev, tz, now)}. ${clip(place(ev), 80)}.`, ev.id);
      break;
    }
    case "field_event_cancelled": {
      const fn = clip(oneLine((p.field as { name?: string })?.name || "a field you follow"), 40);
      body = `${site}: ${title} at ${fn} on ${day(ev.starts_at, tz, now)} was cancelled. ${L.evUrl}${stop}`;
      card = mk(`Cancelled: ${title}`, `${when(ev, tz, now)} at ${fn} is off.`, ev.id);
      break;
    }
    case "field_announcement": {
      const f = (p.field ?? {}) as { id?: string; name?: string };
      const post = (p.post ?? {}) as FPost;
      body = `${site}: ${clip(oneLine(f.name || "A field you follow"), 40)}: ${clip(postLine(post), 110)} ${L.field(String(f.id ?? p.field_id ?? ""))}${stop}`;
      break;
    }
    case "test":
      body = `${site}: This is your test text. Alerts are working.${stop} Reply HELP for help.`;
      break;
    case "phone_code":
      body = `${site} code: ${String(p.code ?? "")}. It expires in 10 minutes. Don't share it with anyone.`;
      break;
    default:
      throw new Error("No text template for " + j.kind);
  }
  // MMS (optional, off by default): attach the calendar file when someone gets a spot or the time changes.
  const mediaUrl = j.cfg.sms_mms && ev && (j.kind === "promoted" || j.kind === "changed") && !j.payload?.waitlisted ? [L.ics(ev.id)] : [];
  body = gsm(body);
  if (card) card = { ...card, title: gsm(card.title), body: gsm(card.body) };
  return { body, mediaUrl, card };
}

// ---------- social posts ----------
export function shareUrl(j: Job, id: string): string {
  const app = links(j).app;
  return j.cfg.share_pages ? `${app}e/${id}/` : `${app}#event/${id}`;
}
export function renderSocial(j: Job): Post {
  const L = links(j), ev = j.event, tz = j.cfg.site_tz || "America/Toronto", site = j.cfg.site_name;
  const tags = String(j.cfg.social_tags ?? "").split(/\s+/).filter((t) => /^#[\p{L}\p{N}_]{1,64}$/u.test(t)).slice(0, 5);
  if (j.kind === "field_post") {
    const post = (j.payload?.post ?? {}) as FPost;
    const f = (j.payload?.field ?? {}) as { id?: string; name?: string };
    const fn = oneLine(f.name || "A field");
    const url = post.url && /^https?:\/\//.test(post.url) ? post.url : links(j).field(String(f.id ?? post.field_id ?? ""));
    return {
      kind: "field_post", title: `${fn}: ${postLine(post)}`,
      when: post.kind === "announcement" ? `Update from ${fn}` : post.kind === "shared" ? `News about ${fn}, from ${netName(post)}` : `${fn} posted on ${netName(post)}`,
      place: "", price: "", description: post.title ? oneLine(post.body || "") : "", url, startsAt: post.posted_at ?? null, tags, site,
      event: { field_id: f.id ?? post.field_id, field_name: fn, post_id: post.id, network: post.kind, title: post.title ?? "", body: post.body ?? "", url, posted_at: post.posted_at ?? null },
    };
  }
  if (!ev || j.kind === "social_test") {
    return { kind: "social_test", title: "", when: "", place: "", price: "", description: "", url: L.app, startsAt: null, tags, site, event: null };
  }
  const url = shareUrl(j, ev.id);
  return {
    kind: j.kind === "cancelled_event" ? "cancelled_event" : "new_event",
    title: oneLine(ev.title), when: when(ev, tz), place: place(ev),
    price: ev.price_cents ? money(ev.price_cents) + (ev.prepay_required ? ", paid in advance" : "") : "Free",
    description: oneLine(ev.description), url, startsAt: ev.starts_at, tags, site,
    event: {
      id: ev.id, title: ev.title, description: ev.description ?? "", starts_at: ev.starts_at, ends_at: ev.ends_at ?? null,
      venue: ev.venue ?? "", city: ev.city ?? "", postal_code: ev.postal_code ?? "", lat: ev.lat, lng: ev.lng,
      price_cents: ev.price_cents ?? 0, cancelled: !!ev.cancelled, url, app_url: L.event(ev.id),
    },
  };
}
