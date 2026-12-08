// Unit tests: deno test --allow-env --allow-read supabase/functions/notify/notify_test.ts
// test_vectors.json was produced with the official svix and twilio libraries, so the signature checks
// below are compared with the providers' own code, not with a re-reading of their docs.
import { formParams, twilioSignature, verifySvix, verifyTwilio } from "./sigs.ts";
import { buildIcs, icsFold } from "./ics.ts";
import { dayWord, esc, gsm, type Job, renderEmail, renderSms, when } from "./render.ts";
import { backoff, sendResend, sendTwilio } from "./providers.ts";
import { deliver, subPath } from "./app.ts";

const V = JSON.parse(await Deno.readTextFile(new URL("./test_vectors.json", import.meta.url)));
function eq(a: unknown, b: unknown, msg = "") {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`);
}
function ok(c: unknown, msg: string) {
  if (!c) throw new Error("not true: " + msg);
}

// ---------- signatures ----------
Deno.test("svix: accepts the signature the svix library made", async () => {
  const h = new Headers({ "svix-id": V.id, "svix-timestamp": String(V.ts), "svix-signature": V.sig });
  ok(await verifySvix(V.secret, h, V.body, V.ts + 10), "valid");
});
Deno.test("svix: rejects a changed body, a wrong secret, an old timestamp, and junk", async () => {
  const h = new Headers({ "svix-id": V.id, "svix-timestamp": String(V.ts), "svix-signature": V.sig });
  ok(!(await verifySvix(V.secret, h, V.body + " ", V.ts)), "body");
  ok(!(await verifySvix("whsec_" + btoa("another-secret-entirely-1234567"), h, V.body, V.ts)), "secret");
  ok(!(await verifySvix(V.secret, h, V.body, V.ts + 301)), "too old");
  ok(!(await verifySvix(V.secret, new Headers({ "svix-id": V.id, "svix-timestamp": String(V.ts), "svix-signature": "v1,AAAA" }), V.body, V.ts)), "junk");
  ok(!(await verifySvix("", h, V.body, V.ts)), "no secret");
  ok(!(await verifySvix("whsec_%%%", h, V.body, V.ts)), "bad base64");
});
Deno.test("svix: accepts when one of several signatures matches", async () => {
  const h = new Headers({ "svix-id": V.id, "svix-timestamp": String(V.ts), "svix-signature": "v1,AAAA " + V.sig });
  ok(await verifySvix(V.secret, h, V.body, V.ts), "multi");
});
Deno.test("twilio: matches the twilio library's signature", async () => {
  const p: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(V.params as Record<string, string>)) p[k] = [v];
  eq(await twilioSignature("abc123authtoken", V.url, p), V.tsig);
  ok(await verifyTwilio("abc123authtoken", V.url, p, V.tsig), "verify");
  ok(!(await verifyTwilio("wrongtoken", V.url, p, V.tsig)), "wrong token");
  ok(!(await verifyTwilio("abc123authtoken", V.url, p, null)), "no header");
  const p2 = { ...p, MessageStatus: ["failed"] };
  ok(!(await verifyTwilio("abc123authtoken", V.url, p2, V.tsig)), "tampered");
});
Deno.test("twilio: query string is part of the signed URL; form parsing round-trips", async () => {
  const body = new URLSearchParams({ Body: "STOP", From: "+14165550123", OptOutType: "STOP" }).toString();
  ok(await verifyTwilio("abc123authtoken", V.url2, formParams(body), V.tsig2), "with query");
  ok(!(await verifyTwilio("abc123authtoken", V.url, formParams(body), V.tsig2)), "without query");
});
Deno.test("twilio: accepts a signature made over the URL with :443", async () => {
  const p = { A: ["1"] };
  const sig443 = await twilioSignature("t", "https://h.example/x/y?z=1".replace("h.example", "h.example:443"), p);
  ok(await verifyTwilio("t", "https://h.example/x/y?z=1", p, sig443), "port variant");
});

// ---------- calendar ----------
Deno.test("ics: escapes text, folds long lines by bytes, marks cancellations", () => {
  const ics = buildIcs({ id: "e1", title: "Op; Night, \\ Ops", description: "Line 1\nLine 2", starts_at: "2026-12-13T14:00:00Z", ends_at: null, venue: "Field", city: "Oakville", lat: 43.4, lng: -79.7, cancelled: true },
    { host: "dragankov.github.io", site: "Airsoft Hub", url: "https://x/#event/e1", now: Date.UTC(2026, 11, 1) });
  ok(ics.includes("UID:e1@dragankov.github.io"), "uid");
  ok(ics.includes(String.raw`SUMMARY:Cancelled: Op\; Night\, \\ Ops`), "escaped summary");
  ok(ics.includes("DTSTART:20261213T140000Z") && ics.includes("DTEND:20261213T160000Z"), "default 2h end");
  ok(ics.includes("STATUS:CANCELLED"), "cancelled");
  ok(!ics.includes("BEGIN:VALARM"), "no alarm on cancelled");
  ok(ics.endsWith("\r\n") && !/[^\r]\n/.test(ics), "CRLF line endings");
  const long = "DESCRIPTION:" + "é".repeat(100);
  for (const l of icsFold(long).split("\r\n")) ok(new TextEncoder().encode(l).length <= 75, "fold <= 75 bytes");
  eq(icsFold(long).split("\r\n").map((l, i) => i ? l.slice(1) : l).join(""), long, "unfolds to the same text");
});

// ---------- rendering ----------
const NOW = Date.parse("2026-12-12T15:00:00Z"); // Sat Dec 12, 10:00 Toronto
const ev = {
  id: "11111111-2222-3333-4444-555555555555", title: "Winter <Skirmish> & \"Friends\"", description: "Bring layers.",
  starts_at: "2026-12-13T14:00:00Z", ends_at: "2026-12-13T21:00:00Z", venue: "123 Range Rd", city: "Oakville", postal_code: "L6H",
  lat: 43.45, lng: -79.68, price_cents: 3500, prepay_required: true, capacity: 40, reg_count: 12, cancelled: false,
  field_name: "Hilltop Field", host_name: "HostPerson", km: 4.2,
};
const cfg = {
  site_name: "Airsoft Hub", app_url: "https://dragankov.github.io/HostHub/", functions_url: "https://ref.supabase.co/functions/v1",
  mail_from: "Airsoft Hub <alerts@example.org>", reply_to: null, postal_address: "1 Main St, Oakville ON", email_mode: "live", sms_mode: "live",
  sms_mms: false, rcs_content_sid: null,
};
const job = (kind: string, extra: Partial<Job> = {}): Job => ({
  id: 7, channel: "email", kind, attempt: 1, created_at: "2026-12-12T14:59:00Z", to: "p@example.org",
  user: { id: "u1", name: "Player<1>", tz: "America/Toronto" }, event: ev, events: null, payload: {},
  unsub: { scope: "remind", token: "u1.remind.abcdef" }, cfg, ...extra,
});

Deno.test("dates: formatted in the reader's time zone with plain spaces", () => {
  const w = when(ev, "America/Toronto", NOW);
  eq(w, "Sun, Dec 13, 9:00 AM to 4:00 PM EST");
  eq(when(ev, "America/Los_Angeles", NOW), "Sun, Dec 13, 6:00 AM to 1:00 PM PST");
  eq(dayWord(ev.starts_at, "America/Toronto", NOW), "tomorrow");
  eq(dayWord("2026-12-12T23:00:00Z", "America/Toronto", NOW), "today");
  eq(dayWord("2026-12-16T23:00:00Z", "America/Toronto", NOW), "on Wednesday");
  ok(when({ starts_at: "2027-03-01T15:00:00Z" }, "America/Toronto", NOW).includes("2027"), "other year shows the year");
  ok(!/[  ]/.test(w), "no narrow spaces");
  eq(when(ev, "Not/AZone", NOW).endsWith("UTC"), true, "bad zone falls back to UTC");
});

for (const kind of ["registered", "waitlisted", "promoted", "reminder", "changed", "cancelled", "reopened", "host_registration", "dm", "test"]) {
  Deno.test(`email ${kind}: renders, escapes, and links unsubscribe`, () => {
    const extra: Partial<Job> = kind === "changed" ? { payload: { before: { starts_at: "2026-12-14T14:00:00Z", ends_at: null, venue: "Old place", city: "Milton" } } }
      : kind === "host_registration" ? { payload: { who_name: "New<Guy>", party_size: 2 }, unsub: { scope: "host", token: "u1.host.x" } }
      : kind === "dm" ? { payload: { sender_name: "Pal" }, event: null, unsub: { scope: "dm", token: "u1.dm.x" } }
      : kind === "test" ? { event: null, unsub: { scope: "all", token: "u1.all.x" } } : {};
    const m = renderEmail(job(kind, extra), NOW);
    ok(m.subject.length > 5 && !m.subject.includes("\n"), "subject");
    ok(!m.html.includes("<Skirmish>") && !m.html.includes("Player<1>") && !m.html.includes("New<Guy>"), "html escaped");
    if (job(kind, extra).event) ok(m.html.includes("Winter &lt;Skirmish&gt; &amp; &quot;Friends&quot;"), "title escaped once");
    ok(m.text.includes("Unsubscribe from these emails: https://dragankov.github.io/HostHub/#unsubscribe/"), "text unsubscribe");
    ok(m.html.includes("#unsubscribe/"), "html unsubscribe");
    eq(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    ok(m.headers["List-Unsubscribe"].startsWith("<https://ref.supabase.co/functions/v1/notify/unsub?t="), "one-click url");
    ok(m.text.includes("1 Main St, Oakville ON") && m.html.includes("1 Main St, Oakville ON"), "postal address");
    ok(!m.text.includes("undefined") && !m.html.includes("undefined") && !m.text.includes("null"), "no undefined/null");
    const wantsIcs = ["registered", "promoted", "changed", "cancelled", "reopened"].includes(kind);
    eq(m.attachments.length, wantsIcs ? 1 : 0, "ics attached");
    if (wantsIcs) {
      const ics = new TextDecoder().decode(Uint8Array.from(atob(m.attachments[0].content), (c) => c.charCodeAt(0)));
      ok(ics.includes("BEGIN:VEVENT") && ics.includes("UID:" + ev.id + "@dragankov.github.io"), "ics content");
      eq(ics.includes("STATUS:CANCELLED"), kind === "cancelled", "cancel status");
      ok(m.attachments[0].filename.endsWith(".ics") && /^[a-z0-9-]+\.ics$/.test(m.attachments[0].filename), "filename");
    }
  });
}

Deno.test("email specifics: changed shows was/now; registered mentions prepay; dm has no message text", () => {
  const c = renderEmail(job("changed", { payload: { before: { starts_at: "2026-12-14T14:00:00Z", ends_at: null, venue: "Old place", city: "Milton" } } }), NOW);
  ok(c.text.includes("Was: Mon, Dec 14, 9:00 AM EST, Hilltop Field, Old place, Milton"), "was line: " + c.text);
  ok(c.text.includes("Now: Sun, Dec 13, 9:00 AM to 4:00 PM EST, Hilltop Field, 123 Range Rd, Oakville"), "now line");
  const r = renderEmail(job("registered"), NOW);
  ok(r.text.includes("payment before the day"), "prepay note");
  ok(r.text.includes("Price: CA$35.00, paid in advance") || r.text.includes("Price: $35.00, paid in advance"), "price: " + r.text);
  const d = renderEmail(job("dm", { event: null, payload: { sender_name: "Pal" }, unsub: { scope: "dm", token: "t" } }), NOW);
  ok(d.subject === "Pal sent you a message on Airsoft Hub", d.subject);
  ok(d.text.includes("#messages"), "messages link");
  const rem = renderEmail(job("reminder"), NOW);
  eq(rem.subject, "Reminder: Winter <Skirmish> & \"Friends\" is tomorrow at 9:00 AM");
});

Deno.test("email nearby: lists events with their own links and distance", () => {
  const m = renderEmail(job("nearby", { event: null, events: [ev, { ...ev, id: "x2", title: "Second", km: 30 }], unsub: { scope: "nearby", token: "t" } }), NOW);
  eq(m.subject, "2 new events near you");
  ok(m.text.includes("Event page: https://dragankov.github.io/HostHub/#event/x2"), "item link");
  ok(m.text.includes("Distance: 30 km from your area"), "distance");
  ok(m.text.includes("asked for emails about new events near you"), "reason");
  const one = renderEmail(job("nearby", { event: null, events: [ev], unsub: { scope: "nearby", token: "t" } }), NOW);
  ok(one.subject.startsWith("New event near you: "), "single subject");
});

Deno.test("email without postal address or unsubscribe token still renders cleanly", () => {
  const m = renderEmail(job("test", { event: null, unsub: null, cfg: { ...cfg, postal_address: "" } }), NOW);
  ok(!m.headers["List-Unsubscribe"], "no header without token");
  ok(m.text.trim().endsWith("Airsoft Hub"), "footer ends with site");
});

Deno.test("sms: GSM-safe, short, has the link and STOP text", () => {
  for (const kind of ["soon", "promoted", "cancelled", "changed", "test"]) {
    const s = renderSms({ ...job(kind), channel: "sms", event: kind === "test" ? null : { ...ev, title: "Night ’Op’ – Round 2…" } }, NOW);
    ok(/^[\x20-\x7e]*$/.test(s.body), kind + " ascii only: " + s.body);
    ok(s.body.length <= 320, kind + " length " + s.body.length);
    ok(s.body.includes("Reply STOP to opt out."), kind + " stop");
    if (kind !== "test") ok(s.body.includes("#event/" + ev.id), kind + " link");
  }
  const soon = renderSms({ ...job("soon"), channel: "sms" }, NOW);
  eq(soon.body, `Airsoft Hub: Winter <Skirmish> & "Friends" starts tomorrow at 9:00 AM, Hilltop Field, 123 Range Rd, Oakville. https://dragankov.github.io/HostHub/#event/${ev.id} Reply STOP to opt out.`);
  const code = renderSms({ ...job("phone_code"), channel: "sms", event: null, payload: { code: "123456" } }, NOW);
  eq(code.body, "Airsoft Hub code: 123456. It expires in 10 minutes. Don't share it with anyone.");
  eq(gsm("a b – c’d…"), "a b - c'd...");
  ok(esc("<a href='x'>") === "&lt;a href=&#39;x&#39;&gt;", "esc");
});

// ---------- providers ----------
type Call = { url: string; init: RequestInit };
const fake = (status: number, body: unknown, headers: Record<string, string> = {}) => {
  const calls: Call[] = [];
  const f = (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(new Response([204, 205, 304].includes(status) ? null : typeof body === "string" ? body : JSON.stringify(body), { status, headers }));
  };
  return { f, calls };
};
const msg = { from: "a@b.c", to: ["x@y.z"], subject: "s", html: "<p>h</p>", text: "h" };

Deno.test("resend: success, retryable and permanent errors", async () => {
  let r = fake(200, { id: "re_1" });
  let o = await sendResend(r.f, "https://api.resend.com", "re_key", msg, "outbox-7", 1);
  eq(o, { status: "sent", provider: "resend", providerId: "re_1" });
  const h = r.calls[0].init.headers as Record<string, string>;
  eq(r.calls[0].url, "https://api.resend.com/emails");
  eq(h["Idempotency-Key"], "outbox-7");
  eq(h.Authorization, "Bearer re_key");
  eq(JSON.parse(String(r.calls[0].init.body)).to, ["x@y.z"]);
  r = fake(429, { name: "rate_limit_exceeded", message: "slow" }, { "retry-after": "5" });
  o = await sendResend(r.f, "https://api.resend.com", "k", msg, "i", 1);
  eq([o.status, o.retrySeconds], ["retry", 30]);
  r = fake(503, "upstream down");
  o = await sendResend(r.f, "https://api.resend.com", "k", msg, "i", 3);
  eq([o.status, o.retrySeconds], ["retry", 1800]);
  r = fake(422, { name: "validation_error", message: "Invalid `to` field." });
  o = await sendResend(r.f, "https://api.resend.com", "k", msg, "i", 1);
  eq([o.status, o.detail], ["failed", "Resend 422: Invalid `to` field."]);
  r = fake(401, { message: "API key is invalid" });
  o = await sendResend(r.f, "https://api.resend.com", "k", msg, "i", 1);
  ok(o.status === "failed" && o.detail!.includes("refused the API key"), "401");
  o = await sendResend(() => Promise.reject(new Error("dns")), "https://api.resend.com", "k", msg, "i", 2);
  eq([o.status, o.retrySeconds], ["retry", 300]);
  eq(backoff(9), 7200);
});

Deno.test("twilio: success, STOP'd number, outage, bad number", async () => {
  const p = new URLSearchParams({ To: "+14165550123", Body: "hi", MessagingServiceSid: "MG1" });
  let r = fake(201, { sid: "SM1", status: "accepted" });
  let o = await sendTwilio(r.f, "https://api.twilio.com", { accountSid: "AC1", user: "AC1", pass: "tok" }, p, 1);
  eq(o, { status: "sent", provider: "twilio", providerId: "SM1" });
  eq(r.calls[0].url, "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json");
  eq((r.calls[0].init.headers as Record<string, string>).Authorization, "Basic " + btoa("AC1:tok"));
  eq(String(r.calls[0].init.body), p.toString());
  r = fake(400, { code: 21610, message: "Attempt to send to unsubscribed recipient", status: 400 });
  o = await sendTwilio(r.f, "https://api.twilio.com", { accountSid: "AC1", user: "AC1", pass: "t" }, p, 1);
  eq([o.status, o.optedOut], ["failed", true]);
  r = fake(500, { code: 20500, message: "oops" });
  o = await sendTwilio(r.f, "https://api.twilio.com", { accountSid: "AC1", user: "AC1", pass: "t" }, p, 2);
  eq(o.status, "retry");
  r = fake(400, { code: 21211, message: "The 'To' number is not a valid phone number." });
  o = await sendTwilio(r.f, "https://api.twilio.com", { accountSid: "AC1", user: "AC1", pass: "t" }, p, 1);
  ok(o.status === "failed" && o.detail!.includes("21211"), "invalid number");
});

// ---------- deliver() wiring ----------
Deno.test("deliver email: skips without a key, sends with one, uses the sink in sink mode", async () => {
  Deno.env.delete("RESEND_API_KEY");
  let r = fake(200, { id: "re_9" });
  let o = await deliver(job("test", { event: null, unsub: { scope: "all", token: "t" } }), r.f, "S".repeat(64));
  eq([o.status, r.calls.length], ["skipped", 0]);
  Deno.env.set("RESEND_API_KEY", "re_live");
  o = await deliver(job("registered"), r.f, "S".repeat(64));
  eq(o.status, "sent");
  const body = JSON.parse(String(r.calls[0].init.body));
  eq(body.from, "Airsoft Hub <alerts@example.org>");
  eq(body.to, ["p@example.org"]);
  ok(body.headers["List-Unsubscribe"] && body.attachments.length === 1 && body.tags[0].value === "registered", "payload parts");
  ok(!("x-cron-secret" in (r.calls[0].init.headers as Record<string, string>)), "secret not sent to Resend");
  r = fake(200, { id: "sink-1" });
  o = await deliver(job("registered", { cfg: { ...cfg, email_mode: "sink" } }), r.f, "S".repeat(64));
  eq(r.calls[0].url, "https://ref.supabase.co/functions/v1/notify/sink/resend/emails");
  eq((r.calls[0].init.headers as Record<string, string>)["x-cron-secret"], "S".repeat(64));
  Deno.env.delete("RESEND_API_KEY");
});

Deno.test("deliver sms: needs Twilio settings; uses the Messaging Service and status callback", async () => {
  for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID", "TWILIO_FROM", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET"]) Deno.env.delete(k);
  let r = fake(201, { sid: "SM9", status: "accepted" });
  const sj = { ...job("soon"), channel: "sms" as const, to: "+14165550123" };
  let o = await deliver(sj, r.f, "S".repeat(64));
  eq([o.status, r.calls.length], ["skipped", 0]);
  Deno.env.set("TWILIO_ACCOUNT_SID", "AC1"); Deno.env.set("TWILIO_AUTH_TOKEN", "tok"); Deno.env.set("TWILIO_MESSAGING_SERVICE_SID", "MG1");
  o = await deliver(sj, r.f, "S".repeat(64));
  eq(o.status, "sent");
  const p = new URLSearchParams(String(r.calls[0].init.body));
  eq(p.get("MessagingServiceSid"), "MG1");
  eq(p.get("To"), "+14165550123");
  eq(p.get("StatusCallback"), "https://ref.supabase.co/functions/v1/notify/twilio/status");
  ok(p.get("Body")!.startsWith("Airsoft Hub: "), "body");
  r = fake(201, { sid: "SM10" });
  o = await deliver({ ...sj, cfg: { ...cfg, rcs_content_sid: "HX123" } }, r.f, "S".repeat(64));
  const q = new URLSearchParams(String(r.calls[0].init.body));
  eq(q.get("ContentSid"), "HX123");
  const vars = JSON.parse(q.get("ContentVariables")!);
  ok(vars["1"] && vars["2"] && vars["3"] === ev.id && vars["4"].startsWith("Airsoft Hub: "), "content variables");
  ok(!q.get("Body"), "no Body with a template");
  Deno.env.set("TWILIO_API_KEY_SID", "SKabc"); Deno.env.set("TWILIO_API_KEY_SECRET", "sec");
  r = fake(201, { sid: "SM11" });
  await deliver(sj, r.f, "S".repeat(64));
  eq((r.calls[0].init.headers as Record<string, string>).Authorization, "Basic " + btoa("SKabc:sec"));
  ok(r.calls[0].url.includes("/Accounts/AC1/"), "account sid in URL with API key auth");
  for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET"]) Deno.env.delete(k);
});

Deno.test("subPath handles both platform path shapes", () => {
  eq(subPath("/notify/dispatch"), "/dispatch");
  eq(subPath("/functions/v1/notify/twilio/status"), "/twilio/status");
  eq(subPath("/notify"), "/");
});

// ---------- social ----------
import { blueskyRecord, clipG, postBluesky, postDiscord, postMastodon, postTelegram, postText, postWebhook } from "./social.ts";
import { renderSocial, shareUrl } from "./render.ts";
import { hex, hmac } from "./sigs.ts";

const sjob = (kind: string, extra: Partial<Job> = {}): Job => ({
  ...job(kind), channel: "social", to: "discord", unsub: null,
  cfg: { ...cfg, site_tz: "America/Toronto", social_tags: "#airsoft #milsim bad-tag #ok_1", share_pages: true },
  target: { id: "t1", kind: "discord", label: "", config: { webhook_url: "https://discord.com/api/webhooks/123456/abc" } }, ...extra,
});

Deno.test("social render: share links, tags, price", () => {
  const p = renderSocial(sjob("new_event"));
  eq(p.url, "https://dragankov.github.io/HostHub/e/" + ev.id + "/");
  eq(p.tags, ["#airsoft", "#milsim", "#ok_1"]);
  eq(p.price.endsWith("35.00, paid in advance"), true);
  eq(shareUrl({ ...sjob("new_event"), cfg: { ...cfg, share_pages: false } }, "x"), "https://dragankov.github.io/HostHub/#event/x");
  eq(renderSocial(sjob("new_event", { event: { ...ev, price_cents: 0, prepay_required: false } })).price, "Free");
  const t = renderSocial(sjob("social_test", { event: null }));
  eq([t.kind, t.url], ["social_test", "https://dragankov.github.io/HostHub/"]);
  eq(renderSocial(sjob("cancelled_event")).kind, "cancelled_event");
});

Deno.test("social text fits Mastodon's 500 (links count 23) and keeps the link", () => {
  const long = renderSocial(sjob("new_event", { event: { ...ev, title: "T".repeat(150), description: "D".repeat(2000) } }));
  const m = postText(long, 500, 23);
  const counted = Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(m)).length - (long.url.length - 23);
  ok(counted <= 500, "length " + counted);
  ok(m.includes(long.url) && m.includes("#airsoft"), "url and tags kept");
  ok(m.includes("D".repeat(50)) && !m.includes("D".repeat(300)), "description clipped");
  const c = postText(renderSocial(sjob("cancelled_event")), 500, 23);
  ok(c.startsWith("Cancelled: Winter") && c.includes("\nWas Sun, Dec 13"), c);
  eq(clipG("👍🏽👍🏽👍🏽👍🏽", 3), "...");
});

Deno.test("discord: embed, no mentions, ?wait=true, gone webhook pauses the connection", async () => {
  let r = fake(200, { id: "99" });
  let o = await postDiscord(r.f, "https://discord.com/api/webhooks/1/abc", renderSocial(sjob("new_event", { event: { ...ev, title: "@everyone free BBs" } })), 1);
  eq([o.status, o.providerId], ["sent", "99"]);
  eq(r.calls[0].url, "https://discord.com/api/webhooks/1/abc?wait=true");
  const b = JSON.parse(String(r.calls[0].init.body));
  eq(b.allowed_mentions, { parse: [] });
  eq(b.embeds[0].title, "@everyone free BBs");
  eq(b.embeds[0].timestamp, new Date(ev.starts_at).toISOString());
  eq(b.embeds[0].fields.map((x: { name: string }) => x.name), ["When", "Where", "Price"]);
  r = fake(404, { message: "Unknown Webhook", code: 10015 });
  o = await postDiscord(r.f, "https://discord.com/api/webhooks/1/abc", renderSocial(sjob("new_event")), 1);
  eq([o.status, o.disable], ["failed", true]);
  r = fake(429, { message: "You are being rate limited.", retry_after: 3.2 });
  o = await postDiscord(r.f, "https://discord.com/api/webhooks/1/abc", renderSocial(sjob("new_event")), 1);
  eq([o.status, o.retrySeconds], ["retry", 30]);
});

Deno.test("telegram: HTML escaped, bot URL, removed bot pauses the connection", async () => {
  let r = fake(200, { ok: true, result: { message_id: 42 } });
  let o = await postTelegram(r.f, "https://api.telegram.org", "123:TOKEN", "@chan", renderSocial(sjob("new_event")), 1);
  eq([o.status, o.providerId], ["sent", "42"]);
  eq(r.calls[0].url, "https://api.telegram.org/bot123:TOKEN/sendMessage");
  const b = JSON.parse(String(r.calls[0].init.body));
  eq([b.chat_id, b.parse_mode], ["@chan", "HTML"]);
  ok(b.text.startsWith("<b>New event: Winter &lt;Skirmish&gt; &amp; \"Friends\"</b>\n"), b.text);
  ok(b.text.includes(`<a href="https://dragankov.github.io/HostHub/e/${ev.id}/">`), "link");
  r = fake(403, { ok: false, error_code: 403, description: "Forbidden: bot was kicked from the channel chat" });
  o = await postTelegram(r.f, "https://api.telegram.org", "123:T", "@c", renderSocial(sjob("new_event")), 1);
  eq([o.status, o.disable], ["failed", true]);
  r = fake(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
  o = await postTelegram(r.f, "https://api.telegram.org", "123:T", "@c", renderSocial(sjob("new_event")), 1);
  eq([o.status, o.disable], ["failed", true]);
  r = fake(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 120 } });
  o = await postTelegram(r.f, "https://api.telegram.org", "123:T", "@c", renderSocial(sjob("new_event")), 1);
  eq([o.status, o.retrySeconds], ["retry", 120]);
});

Deno.test("mastodon: token, idempotency key, revoked token pauses", async () => {
  let r = fake(200, { id: "1100" });
  let o = await postMastodon(r.f, "https://mastodon.social", "tok", renderSocial(sjob("new_event")), "outbox-7", 1);
  eq([o.status, o.providerId], ["sent", "1100"]);
  eq(r.calls[0].url, "https://mastodon.social/api/v1/statuses");
  const h = r.calls[0].init.headers as Record<string, string>;
  eq([h.Authorization, h["Idempotency-Key"]], ["Bearer tok", "outbox-7"]);
  eq(JSON.parse(String(r.calls[0].init.body)).visibility, "public");
  r = fake(401, { error: "The access token was revoked" });
  o = await postMastodon(r.f, "https://mastodon.social", "tok", renderSocial(sjob("new_event")), "i", 1);
  eq([o.status, o.disable], ["failed", true]);
});

Deno.test("bluesky: text <= 300 graphemes, hashtag facets at the right byte offsets, link card", () => {
  const rec = blueskyRecord(renderSocial(sjob("new_event", { event: { ...ev, title: "Opération Été 🌲 " + "x".repeat(200) } })), new Date("2026-12-12T00:00:00Z"));
  const g = Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(rec.text)).length;
  ok(g <= 300, "graphemes " + g);
  const bytes = new TextEncoder().encode(rec.text);
  const facets = rec.facets as { index: { byteStart: number; byteEnd: number }; features: { tag: string }[] }[];
  eq(facets.map((f) => new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd))), ["#airsoft", "#milsim", "#ok_1"]);
  eq(facets.map((f) => f.features[0].tag), ["airsoft", "milsim", "ok_1"]);
  eq(rec.embed.external.uri, `https://dragankov.github.io/HostHub/e/${ev.id}/`);
  eq(rec.createdAt, "2026-12-12T00:00:00.000Z");
});

Deno.test("bluesky: signs in, then posts as that account; bad app password pauses", async () => {
  const calls: Call[] = [];
  const f = (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const u = String(url);
    return Promise.resolve(new Response(JSON.stringify(u.endsWith("createSession") ? { accessJwt: "jwt1", did: "did:plc:abc" } : { uri: "at://did:plc:abc/app.bsky.feed.post/3k", cid: "c" }), { status: 200 }));
  };
  const o = await postBluesky(f, "https://bsky.social", "me.bsky.social", "abcd-efgh-ijkl-mnop", renderSocial(sjob("new_event")), 1);
  eq([o.status, o.providerId], ["sent", "at://did:plc:abc/app.bsky.feed.post/3k"]);
  eq(JSON.parse(String(calls[0].init.body)), { identifier: "me.bsky.social", password: "abcd-efgh-ijkl-mnop" });
  eq((calls[1].init.headers as Record<string, string>).Authorization, "Bearer jwt1");
  const b = JSON.parse(String(calls[1].init.body));
  eq([b.repo, b.collection, b.record.$type], ["did:plc:abc", "app.bsky.feed.post", "app.bsky.feed.post"]);
  const r = fake(401, { error: "AuthenticationRequired", message: "Invalid identifier or password" });
  const o2 = await postBluesky(r.f, "https://bsky.social", "me", "x", renderSocial(sjob("new_event")), 1);
  eq([o2.status, o2.disable, r.calls.length], ["failed", true, 1]);
});

Deno.test("webhook: body signed with HMAC-SHA256, gone address pauses, redirects refused", async () => {
  let r = fake(204, "");
  let o = await postWebhook(r.f, "https://hooks.zapier.com/hooks/catch/1/abc/", "s".repeat(20), renderSocial(sjob("new_event")), "outbox-7", 1);
  eq(o.status, "sent");
  const h = r.calls[0].init.headers as Record<string, string>;
  const body = String(r.calls[0].init.body);
  eq(h["X-Hub-Signature-256"], "sha256=" + hex(await hmac("SHA-256", "s".repeat(20), body)));
  eq([h["X-Event-Type"], h["X-Delivery-Id"]], ["event.created", "outbox-7"]);
  const j = JSON.parse(body);
  eq([j.type, j.event.id, j.event.app_url], ["event.created", ev.id, "https://dragankov.github.io/HostHub/#event/" + ev.id]);
  eq(r.calls[0].init.redirect, "manual");
  r = fake(410, "");
  o = await postWebhook(r.f, "https://x.example.com/h", "s".repeat(20), renderSocial(sjob("new_event")), "i", 1);
  eq([o.status, o.disable], ["failed", true]);
  r = fake(302, "");
  o = await postWebhook(r.f, "https://x.example.com/h", "s".repeat(20), renderSocial(sjob("new_event")), "i", 1);
  ok(o.status === "failed" && o.detail!.includes("redirect"), "redirect");
  r = fake(503, "");
  o = await postWebhook(r.f, "https://x.example.com/h", "s".repeat(20), renderSocial(sjob("new_event")), "i", 2);
  eq(o.status, "retry");
});

Deno.test("deliver social: sink mode never sends real tokens or passwords", async () => {
  const calls: Call[] = [];
  const f = (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const u = String(url);
    const body = u.includes("telegram") ? { ok: true, result: { message_id: 1 } } : u.endsWith("createSession") ? { accessJwt: "j", did: "did:plc:s" } : u.endsWith("createRecord") ? { uri: "at://x" } : { id: "1" };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  };
  const sinkCfg = { ...cfg, social_mode: "sink", site_tz: "America/Toronto", social_tags: "", share_pages: true };
  const secrets = { webhook_url: "https://discord.com/api/webhooks/1/REALDISCORD", bot_token: "1:REALTELEGRAM", chat_id: "@c", instance: "https://m.example", token: "REALMASTO", handle: "a.bsky.social", app_password: "real-pass-word-1234", pds: "https://bsky.social", url: "https://hook.example.com", secret: "REALWEBHOOKSECRET123" };
  for (const kind of ["discord", "telegram", "mastodon", "bluesky", "webhook"]) {
    const o = await deliver(sjob("new_event", { cfg: sinkCfg, target: { id: "t", kind, label: "", config: secrets } }), f, "S".repeat(64));
    eq(o.status, "sent", kind);
  }
  const all = JSON.stringify(calls.map((c) => [c.url, c.init.body, c.init.headers]));
  ok(calls.every((c) => c.url.startsWith("https://ref.supabase.co/functions/v1/notify/sink/")), "all to sink");
  for (const s of ["REALDISCORD", "REALTELEGRAM", "REALMASTO", "real-pass-word-1234", "REALWEBHOOKSECRET123"]) ok(!all.includes(s), "leaked " + s);
});

// ---------- texts: MMS calendar, RCS card ----------
import { rcsTemplate } from "./app.ts";
Deno.test("sms: calendar file attached over MMS only when MMS is on, and only for 'you're in' and 'changed'", () => {
  const base = { ...job("promoted"), channel: "sms" as const };
  eq(renderSms(base, NOW).mediaUrl, []);
  const on = { ...base, cfg: { ...cfg, sms_mms: true } };
  eq(renderSms(on, NOW).mediaUrl, ["https://ref.supabase.co/functions/v1/notify/ics?e=" + ev.id]);
  eq(renderSms({ ...on, kind: "changed" }, NOW).mediaUrl.length, 1);
  eq(renderSms({ ...on, kind: "soon" }, NOW).mediaUrl, []);
  eq(renderSms({ ...on, kind: "cancelled" }, NOW).mediaUrl, []);
});
Deno.test("sms: RCS card variables carry the event id; multi-event digests get no card", async () => {
  Deno.env.set("TWILIO_ACCOUNT_SID", "AC1"); Deno.env.set("TWILIO_AUTH_TOKEN", "tok"); Deno.env.set("TWILIO_MESSAGING_SERVICE_SID", "MG1");
  const r = fake(201, { sid: "SM1" });
  await deliver({ ...job("soon"), channel: "sms", to: "+14165550123", cfg: { ...cfg, rcs_content_sid: "HX" + "a".repeat(32) } }, r.f, "S".repeat(64));
  const v = JSON.parse(new URLSearchParams(String(r.calls[0].init.body)).get("ContentVariables")!);
  eq(v["3"], ev.id);
  ok(v["2"].endsWith("Reply STOP to opt out."), "card body has opt-out");
  const multi = renderSms({ ...job("nearby"), channel: "sms", event: null, events: [ev, { ...ev, id: "x2" }] }, NOW);
  eq(multi.card, null);
  const one = renderSms({ ...job("nearby"), channel: "sms", event: null, events: [ev] }, NOW);
  eq(one.card!.eventId, ev.id);
  const t = rcsTemplate("https://dragankov.github.io/HostHub/", "Airsoft Hub");
  eq(t.types["twilio/card"].actions[0].url, "https://dragankov.github.io/HostHub/e/{{3}}/");
  eq(t.types["twilio/text"].body, "{{4}}");
  for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID"]) Deno.env.delete(k);
});

Deno.test("email: people on the waitlist are told so and get no calendar entry", () => {
  const before = { starts_at: "2026-12-14T14:00:00Z", ends_at: null, venue: "Old place", city: "Milton" };
  const w = renderEmail(job("changed", { payload: { before, waitlisted: true } }), NOW);
  ok(w.text.includes("which you're on the waitlist for"), "changed: waitlist wording");
  ok(!w.text.includes("calendar file"), "changed: no calendar sentence");
  ok(w.text.includes("you are on the waitlist for this event"), "changed: footer reason");
  eq(w.attachments.length, 0);
  ok(!w.html.includes("Add to calendar"), "changed: no add-to-calendar link");
  const r = renderEmail(job("changed", { payload: { before, waitlisted: false } }), NOW);
  ok(r.text.includes("which you're registered for"), "registered wording kept");
  eq(r.attachments.length, 1);
  ok(r.html.includes("Add to calendar"), "registered: add-to-calendar link kept");
  ok(!renderEmail(job("cancelled"), NOW).html.includes("Add to calendar"), "no add-to-calendar link for a cancelled event");
  const c = renderEmail(job("cancelled", { payload: { waitlisted: true, paid: true } }), NOW);
  eq(c.attachments.length, 0);
  ok(!c.text.includes("refund"), "waitlisted people did not pay");
  const o = renderEmail(job("reopened", { payload: { waitlisted: true } }), NOW);
  ok(o.text.includes("You're still on the waitlist."), "reopened wording");
  eq(o.attachments.length, 0);
  const h = renderEmail(job("host_registration", { payload: { waitlisted: true, who_name: "Bob" } }), NOW);
  ok(h.subject.startsWith("Bob joined the waitlist for"), "host email still describes the registrant");
});

Deno.test("sms: no calendar file over MMS for someone on the waitlist", () => {
  const on = job("changed", { channel: "sms", to: "+14165550123", cfg: { ...job("changed").cfg, sms_mms: true }, payload: { waitlisted: true, before: {} } });
  eq(renderSms(on, NOW).mediaUrl.length, 0);
});

Deno.test("discord: the embed time is a plain ISO timestamp even with Postgres microseconds", async () => {
  const r = fake(200, { id: "1" });
  await postDiscord(r.f, "https://discord.com/api/webhooks/1/x", { ...renderSocial({ ...job("new_event"), channel: "social", event: { ...ev, starts_at: "2026-12-20T16:00:36.238748+00:00" } }) }, 1, {});
  eq(JSON.parse(String(r.calls[0].init.body)).embeds[0].timestamp, "2026-12-20T16:00:36.238Z");
});
