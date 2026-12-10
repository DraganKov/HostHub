// Tests for news shared by members: how it reads in emails and in members' connections.
import { type Job, netName, renderEmail, renderSocial } from "./render.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c {
  if (!c) throw new Error(msg);
}
function assertEquals(a: unknown, b: unknown) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const assertStringIncludes = (s: string, part: string) => assert(s.includes(part), `${JSON.stringify(s)} does not include ${JSON.stringify(part)}`);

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
