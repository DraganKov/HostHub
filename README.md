# Airsoft Hub (HostHub)

A generic, hobby-agnostic community site: feed, groups, messages, reputation (up/down votes), events with registration and prepay tracking, postal-code and distance search, .ics calendar export, field maps with game-mode layers, and finances (admin-only for now).

Built entirely on open source: Supabase (Postgres, Auth, Realtime), Leaflet and Leaflet.draw, OpenStreetMap, Esri imagery tiles, zippopotam.us (postal geocoding), RFC 5545 iCalendar. No build step: static files.

## Run it
1. Create a Supabase project (hosted, or self-hosted with the official docker setup: https://supabase.com/docs/guides/self-hosting/docker).
2. Run the files in `supabase/migrations` in order. (0001 to 0003, the original schema, still need to be exported into this folder.)
3. Put your project URL and anon key in `config.js`.
4. Serve the folder from any static host: GitHub Pages, or a field owner's own machine (`python3 -m http.server`).

## Maps
Field owners draw the playing area and any number of game-mode layers: zones, out-of-bounds areas, routes, phase lines, range rings, objectives, spawns and NATO-style unit symbols (milsymbol). Viewers get street, topo and satellite basemaps, a measure tool, live lat/lng and MGRS (mgrs) readout, find-me, full screen, and KML/GeoJSON export. KML opens in ATAK and Google Earth; owners can import KML or GeoJSON.

## Polls
Any member can build a poll: 2 to 10 choices, single or multiple choice (with a cap), optional close time (up to 90 days), optional member-added choices, and a results rule (always, after voting, or after closing) that the database enforces. A live preview shows what voters will see. Authors can close or delete their polls. Run migration 0011 first.

## Area map
The top of the Maps tab is a pan-and-zoom OpenStreetMap of your area (street, topo and satellite layers) with a pin for every published field, store and upcoming event. It centres on the postal code and distance set on the Events tab, "Use my location" recentres it on your device (not saved anywhere), and "Only list what’s on the map" makes the list below follow whatever part of the map you are looking at. It works for guests too. Code is in `areamap.js`.

## Importing listings
Admins can bulk-import fields and stores (CSV, JSON, GeoJSON or KML) from the Maps tab. Listings without coordinates are placed by postal code, duplicates (same name and postal code) are skipped, and each import is credited to a source name.

## Security
- Every table has row-level security. Clients can only change content columns; rep, scores, capacity counts, paid flags, publishing state, verified owner and admin rights are changed only by database functions.
- Two-factor sign-in is enforced by the database for every write once a user turns it on. Posts, comments, messages and groups have per-person rate limits (migration 0010).
- The page ships a Content-Security-Policy (index.html) and pinned, integrity-checked libraries. **Self-hosting:** change `bbrlqxfenmmrffvsgdpr.supabase.co` in the CSP `connect-src` to your own Supabase address, and update an integrity hash whenever you change a library version.
- Third parties the browser contacts: Supabase, the map tile servers (OpenStreetMap, OpenTopoMap, Esri) and zippopotam.us (postal code lookup). They can see a visitor's IP address; none receive account details.
- In the Supabase dashboard (not settable from code): require a minimum password length of 10, turn on leaked-password protection (Pro plan), add CAPTCHA on sign-up, and restrict redirect URLs to your site. Keep the service-role key out of the repo; only the `notify` edge function uses it (Supabase supplies it to the function). The scheduler's secret and the unsubscribe-link key are generated inside the database and kept in Supabase Vault.

## Verified accounts
Anyone can browse. To create, change or delete anything (posts, comments, votes, groups, polls, events, registrations, fields, maps, listings, messages, finances), a person must be signed in with a confirmed email or phone number. This is enforced in the database (`supabase/migrations/0015_verified_writes.sql`: an `is_verified()` check as a restrictive policy on every write, and at the start of every write function), not just in the page. Unconfirmed accounts see a banner with a "Resend the email" button. Personal alert settings can still be saved so a phone number can be set up.

## When should I leave?
Event cards and field or store pages have a trip planner for signed-in people. Pick where you start (your saved area, where you are now, or a postal code), how you travel (drive, bike or walk), extra time for traffic and parking, and for events how early you want to arrive. It shows the latest time to set off, the route on a map, a link to OpenStreetMap directions, and a calendar reminder file with an alarm. Routes come from the free OpenStreetMap routing service at routing.openstreetmap.de, which has no live traffic, so there is a cushion setting and a rush-hour warning. Your start point and the destination are sent to that service only when you press the button, and nothing is saved. Code is in `commute.js`.

## Privacy
Usernames only. Email, phone and home postal code are private to the account. Alert settings are visible only to their owner. To deliver notifications, a person's email address goes to Resend and their verified mobile number goes to Twilio; hosts see only the username of who registered. Social posts contain only the event's public details.

## Still to configure
- OAuth providers (Supabase dashboard), then list them in `OAUTH` in `config.js`; set the Site URL.
- Notifications: provider accounts and secrets (see "Turning notifications on" below).
- Payments: prepay is tracking only; hosts mark attendees paid after e-transfer or similar. No payment processor is wired in.
- Geocoding covers Canadian and US postal codes only.

## Events, registration, rules and event maps

- **Hosting:** create, edit, duplicate, cancel, reopen and delete events. Location and field are fixed once an event exists. Everyone registered or waitlisted is notified when the time, place or title changes, or the event is cancelled or reopened.
- **Registration:** choose a group size (1 to 10) and add a note. When an event is full, people join a waitlist. They move up automatically, oldest first, when a spot opens or the host raises the capacity. People can edit or cancel their registration.
- **Host tools:** attendee list with group size and notes, paid and check-in toggles, waitlist, remove, and a CSV export with usernames only.
- **Rules:** start from a template (open play, milsim, CQB, new players) or write your own. Every rule can carry a quiz question.
- **Rules check (optional):** when the host turns it on, each person answers 3 randomly picked multiple-choice questions before they can register or join the waitlist. Answers are graded in the database (`get_event_quiz`, `submit_event_quiz`) and never reach the browser. Every try gets new questions, and tries are limited per hour.
- **Event map:** the field's playing area and the event's game-mode map on OpenStreetMap, with KML export for ATAK and Google Earth, GeoJSON export, and directions on OpenStreetMap.
- Migrations `0012_events_registrations_crud.sql` and `0013_rules_and_quiz.sql`.

## Directory
The Directory tab shows every field and store as a card grid, closest first once you set your area (postal or ZIP code, or "Use my location"; the same saved area the Events tab uses). Each card has a colour tile with the distance, badges, a short description and links. Without a saved area it falls back to A to Z and offers a "Show what’s closest to me" button. Filters cover outdoor, indoor, stores and province, plus search. Anyone can browse. Signed-in, verified members can add a listing (fields start as drafts until the playing area is drawn; stores go live straight away), edit their own and delete them. Admins can edit or delete any listing. Links are only shown if they are plain `http(s)` addresses. The Partners tab shows active partners as cards in the same grid; admins add, edit, hide, reorder and delete them. Partners show an initial tile, never an externally hosted logo. Database changes are in `supabase/migrations/0014_directory.sql`.

## Finances (admin-only for now)
The Finances page is hidden from everyone except site admins: no menu tab, and anyone else who opens the link sees "only available to site admins". This is enforced in the database too (`supabase/migrations/0016_finances_admin_only.sql` replaces the member read policy on `ledger` with an admin-only one), so members cannot read the ledger through the API either. To make it public to signed-in members again, remove `admin:true` from the `registerView("finances", ...)` call in `finance.js` and restore the policy as described at the top of that migration.

## Map tiles and the OpenStreetMap usage policy
Street maps use OpenStreetMap's public tile server, which expects tile requests to identify the app (we send a referrer policy and request tiles in CORS mode so an Origin header is always present). OSM's policy requires a Referer header (see its tile usage policy). Some privacy settings and extensions strip that header, and OSM then returns an error picture ("403 Forbidden, app not following usage rules"). The app checks once per visit; if OSM refuses, every street layer switches to CARTO's Voyager tiles, which are drawn from the same OpenStreetMap data and need no Referer (attribution is shown). The topo and satellite layers are unchanged. The public OSM server is for light use. Once traffic grows, point `TILES.osm.url` in `maps.js` at a tile provider you have an account with, or a tile server you host.
The layer menu on every map also has "Street map (alternate)", which always uses CARTO, so anyone who sees an OpenStreetMap error picture can switch by hand.

## Dark mode
The app opens in dark mode whatever the system setting is. A sun or moon button at the foot of the left sidebar (bottom right on phones) switches to light and back, on every page and for guests too. The choice is stored on this device only (`hub-theme` in local storage); nothing is sent to the server. `theme.js` loads in the page head so there is no flash of the wrong theme.

## Notifications: email, texts and social posts
Migrations `0017_notifications.sql`, `0018_social.sql` and `0019_sms.sql`, and the edge function `supabase/functions/notify`.

**What gets sent.** By email: registration confirmations, waitlist and "a spot opened up" notices (with a calendar file), a reminder the day before, change notices (time or place; several quick edits become one email), cancellations and reopenings, a daily "new events near you" digest, an alert when someone messages you, and for hosts an email per registration. By text, for people who add and verify a mobile number: a "starts in about 3 hours" reminder, "you're in", change and cancellation notices, and the nearby digest. Each person chooses what they get in Profile > Notification settings, and can see what was sent under "Recent notifications". Every email has a one-click unsubscribe (RFC 8058) for that kind of email, and every text ends with "Reply STOP to opt out". STOP, START and HELP work by text.

**Social posts.** Members can connect Discord (webhook), Telegram (bot), Mastodon, Bluesky (app password) or any webhook in Profile > "Post my events to social media". New events are posted 10 minutes after they are created (so a quick fix or cancel goes out first), with a link to a share page (`e/<id>/`) that shows a preview card. If a posted event is cancelled, a follow-up is posted. Hosts connect accounts for their own events, field owners for every event at their field, and admins for every event on the site. Credentials are kept in Supabase Vault, never in a table, and a connection pauses itself after 10 failures in a row. Any member can also share an event from its Share button (X, Facebook, Reddit, WhatsApp, Telegram, Bluesky, LinkedIn, email or copy link); nothing is contacted until they pick one.

**How it works.** Database triggers and a one-minute `pg_cron` job (`notify.tick()`) put messages in `notify.outbox`. The job wakes the edge function, which claims due messages, renders them, sends them through Resend, Twilio or the social APIs, and reports back. Checks happen at send time: a message is skipped if the person changed their settings, left the event, the event was cancelled, or the change was undone. Failed sends retry with backoff (1, 5, 30 and 120 minutes, then give up after 5 tries) using the same idempotency key, so a retry is never sent twice. Texts other than codes and imminent reminders wait out quiet hours (9 pm to 8 am in the person's time zone). Bounces and spam reports pause email to that address until the person turns it back on in their settings.

**Turning notifications on.**
1. Email: create a Resend account and verify a sending domain. In Supabase > Edge Functions > Secrets add `RESEND_API_KEY`. Add a Resend webhook to `https://<project>.supabase.co/functions/v1/notify/resend` for delivered, bounced, complained, failed and suppressed events, and add its signing secret as `RESEND_WEBHOOK_SECRET`. Then set the sender and your mailing address (Canada's anti-spam law, CASL, requires the address in every email): `update notify.config set mail_from = 'Airsoft Hub <alerts@yourdomain>', postal_address = 'Your mailing address';`
2. Texts: in Twilio, create a Messaging Service with a sender (a toll-free number that has passed toll-free verification, or a 10DLC number with a registered campaign). Add `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_MESSAGING_SERVICE_SID` as secrets. On the Messaging Service set the incoming-message webhook to `.../functions/v1/notify/twilio/inbound`. Delivery reports come back to `.../notify/twilio/status` on their own. Optional: add an RCS sender to the Messaging Service, then run `select notify.create_rcs_card();` once so phones with RCS get a card with a "View event" button (others get the plain text). Optional: `update notify.config set sms_mms = true;` attaches a calendar file to "you're in" and change texts.
3. Social posting needs no site setup; members connect their own accounts.
4. Testing without providers: `update notify.config set email_mode = 'sink', sms_mode = 'sink', social_mode = 'sink';` sends everything to a test recorder (`notify.sink`) instead. Set the modes back to `live` when done. `off` stops a channel entirely.

The edge function is deployed with JWT verification off because Resend and Twilio cannot send a Supabase token; every route checks its own signature or secret instead (Svix signatures for Resend, X-Twilio-Signature for Twilio, a Vault secret for the scheduler).

**Tests.** `deno test --allow-env --allow-read supabase/functions/notify/notify_test.ts` covers rendering, signatures, calendar files, provider calls and every social adapter.

**Share pages.** `.github/workflows/share-pages.yml` runs `scripts/share-pages.mjs` twice an hour to write a small `e/<event id>/index.html` per upcoming event with Open Graph tags, so links posted to social sites show a preview. `404.html` sends links that don't have a page yet to the event in the app.

## Following fields
Migration `0020_follows.sql`, the `notify` function's `/notify/feeds` route (`feeds.ts`), and `follows.js`.

Any signed-in, verified member can follow a field from its page (`#field/<id>`). Followers get:
- an email when the field gets a new event (and a text, if they turned texts on for that field),
- the owner's announcements, written on the field page (email, and optionally a text),
- a notice if an event they were told about changes or is cancelled (unless they registered; then they get the regular event emails),
- one email a day with what the field posted on its other accounts,
- any of these in their own Discord, Telegram, Mastodon, Bluesky or webhook, by connecting one with "Fields I follow" under "Post my events to social media".

Texts from followed fields are capped at 3 a day per person. Every follow email has a one-click "unsubscribe from field updates" link. The Following tab shows what's coming up and the latest posts from every field you follow. The field's own connected accounts (connected by its owner) get its announcements too.

**The field's other accounts.** On the field page, the owner (or an admin, for listings nobody has claimed) adds the accounts its feed reads from: a YouTube channel, Bluesky, Mastodon, any website or blog with an RSS or Atom feed (most do: WordPress, Wix, Squarespace, Substack, Blogger), and X if the site has an X API key. They're checked about every 30 minutes (X hourly). The first read fills the feed without notifying anyone, and posts older than 3 days never notify. Posts are stored as text with a link to the original; no images are copied or loaded from those sites. Posts that link back to this site are ignored, so an announcement that went out to the field's Mastodon doesn't come back in as a new post. Owners can hide any post from their page.

**Facebook and Instagram** can't be read by other sites without Meta's app review. Instead, the field page offers the field's Facebook timeline through Facebook's own page plugin, loaded only when someone clicks "Show its Facebook posts" (so Facebook isn't contacted otherwise). Instagram and Discord show as links. Reddit stopped offering feeds in November 2026, so it can't be added.

**X (optional).** X charges per post read. To allow X accounts, add an `X_BEARER_TOKEN` secret to the edge functions; until then the option isn't shown.

## Share kit, and shared news
`share.js`, migration `0021_shared_news.sql`, `follows.js`.

**Share kit.** Nothing is posted to other networks from the hub's accounts. Instead, every event (the Share button), every post in a field's feed, and the **Share kit** page (signed-in members) give text made for each network, ready to paste and post with your own login: Facebook, Instagram, X, Threads, Bluesky, Mastodon, Reddit, Discord, WhatsApp, Telegram and email. Each version respects that network's length limit and link rules (X and Mastodon count links as 23 characters; Instagram captions can't hold tappable links, so the kit offers the hub's picture, `share/hub-card.jpg`, to post with). The text can be edited before copying. "Open X" (and Threads, Bluesky, Reddit, WhatsApp, Telegram, Facebook, email) opens the network with the text or link filled in; Mastodon and Discord are paste-only. The Share kit page lists upcoming events and the last two weeks of field news (all fields, or the fields you follow), with a "Posted to …" tick per network, remembered on that device, so whoever runs the hub's accounts can keep track. Hashtags come from `HUB_CONFIG.SHARE_TAGS` (default `#airsoft`).

**Shared news.** Facebook and Instagram can't be read automatically, so any verified member can share a post about a field from the field's page ("Share news about this field": a link and a line about it). The field's owner approves it from the field page (admins, for listings they hold); everyone who can review also sees the queue on their profile. Approved news shows in the field's feed as "From Facebook", "From Instagram" and so on, goes to followers in their daily email and to members' "fields I follow" connections, and appears in the Share kit. Owners' and admins' own shares go up straight away.

## Like and dislike
Migration `0022_dislikes.sql`; `app.js`.

Posts have Like and Dislike buttons (the same +1/-1 votes as before, so scores and rep work as they did). If you dislike two posts by the same person, their posts leave **your** feed for 30 days, counted from your latest dislike of one of their posts. After the 30 days their posts come back; disliking another one starts a new 30 days. "Hidden from your feed" on the feed lists who is hidden and until when, with "Show their posts again" to bring someone back early (a later dislike hides them again). Only you can see who you've hidden; nobody is told. Votes cast before this change count as old, so nobody is hidden on the day it goes live. Their posts still show on their profile and in groups; only the feed hides them.

## Listed events (games run by other organizers)
Admins can list games that other organizers run, for example from milsim-hub.ca, with `import_events(rows, source)` (migration 0023). A listed event shows "Organized by … · listed from …", links to the organizer's own registration page instead of taking sign-ups on the hub, and its emails name the organizer. Importing the same listing again (same source and reference) updates it. Only admins can set the organizer, source and link; hosts can't.

## Editing your own posts and comments
Members can edit or delete their own posts and comments; edits are marked "edited". Editing needs migration 0024 (`supabase/migrations/0024_edit_own_posts.sql`); until it is applied the Edit buttons stay hidden and everything else works.
