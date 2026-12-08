-- 0017 Notifications: email (and the shared plumbing that text messages and social posts reuse).
--
-- How it works
--   1. Producers put rows in notify.outbox: database triggers (registrations, event changes, direct messages)
--      and notify.tick(), which pg_cron runs every minute (reminders and the daily "events near you" digest).
--   2. notify.tick() calls the "notify" edge function (/notify/dispatch) whenever something is due.
--   3. The edge function claims rows with public.notif_claim(), renders and sends them, and reports back with
--      public.notif_done(). Delivery receipts, bounces and STOP replies come back through the same function.
--   Every decision about whether a message should still go out (event cancelled, setting turned off, quiet hours,
--   address bounced, ...) is made in SQL by notify.prepare(), so it can be tested without sending anything.
--
-- Nothing in schema "notify" is reachable through the public API. The functions the edge function calls are in
-- "public" but only the service role may execute them.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

create schema if not exists notify;
revoke all on schema notify from public, anon, authenticated;

-- ===== Site settings for notifications (one row). Change these with SQL; none of them is secret. =====
create table if not exists notify.config (
  id boolean primary key default true check (id),
  site_name text not null default 'Airsoft Hub',
  app_url text not null default 'https://dragankov.github.io/HostHub/',
  functions_url text not null default 'https://bbrlqxfenmmrffvsgdpr.supabase.co/functions/v1',
  -- The From address. Resend's shared sender (onboarding@resend.dev) only delivers to the Resend account's own
  -- address; set this to an address on a domain you have verified in Resend before inviting anyone else.
  mail_from text not null default 'Airsoft Hub <onboarding@resend.dev>',
  reply_to text,
  -- Canada's anti-spam law (CASL) wants a mailing address in every commercial email. Put one here before launch.
  postal_address text not null default '',
  -- live: use the real provider (needs its API key secret). sink: send to the built-in test sink. off: send nothing.
  email_mode text not null default 'live' check (email_mode in ('live','sink','off')),
  sms_mode text not null default 'live' check (sms_mode in ('live','sink','off')),
  social_mode text not null default 'live' check (social_mode in ('live','sink','off')),
  digest_hour smallint not null default 9 check (digest_hour between 0 and 23),
  quiet_start smallint not null default 21 check (quiet_start between 0 and 23),
  quiet_end smallint not null default 8 check (quiet_end between 0 and 23),
  sms_prefixes text[] not null default '{+1}',
  sms_mms boolean not null default false,
  rcs_content_sid text,
  max_attempts smallint not null default 5 check (max_attempts between 1 and 10),
  -- Public posts (social) show times in this zone, since an event has no zone of its own.
  site_tz text not null default 'America/Toronto',
  social_tags text not null default '#airsoft',
  social_delay_min smallint not null default 10 check (social_delay_min between 0 and 1440),
  -- Link shares to e/<id>/ pages (with previews) that the share-pages GitHub workflow builds. Off: link to #event/<id>.
  share_pages boolean not null default true
);
insert into notify.config default values on conflict do nothing;

-- ===== The outbox: one row per message to one person (or one social post). =====
create table if not exists notify.outbox (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete cascade,
  channel text not null check (channel in ('email','sms','social')),
  kind text not null,
  ref_id uuid,
  target_id uuid,
  dedupe_key text not null unique,
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued','sending','sent','delivered','failed','skipped','cancelled')),
  attempts integer not null default 0,
  not_before timestamptz not null default now(),
  provider text,
  provider_id text,
  detail text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz
);
create index if not exists outbox_due on notify.outbox (not_before, id) where status = 'queued';
create index if not exists outbox_user on notify.outbox (user_id, id desc);
create index if not exists outbox_ref on notify.outbox (ref_id, kind) where status = 'queued';
create index if not exists outbox_provider on notify.outbox (provider, provider_id) where provider_id is not null;

-- Health of each channel, written by the edge function each run, so the app can say whether email or texts are set up.
create table if not exists notify.health (
  channel text primary key,
  ready boolean not null default false,
  detail text,
  checked_at timestamptz not null default now(),
  last_sent_at timestamptz
);

-- Requests captured by the test sink (only used while a mode is 'sink'). Kept for 3 days.
create table if not exists notify.sink (
  id bigint generated always as identity primary key,
  path text not null,
  headers jsonb not null default '{}',
  body text,
  created_at timestamptz not null default now()
);

alter table notify.config enable row level security;
alter table notify.outbox enable row level security;
alter table notify.health enable row level security;
alter table notify.sink enable row level security;

-- ===== Secrets the database generates for itself (never leave the database) =====
do $$ begin
  if not exists (select 1 from vault.secrets where name = 'notify_cron_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'notify_cron_secret', 'Sent by pg_cron to the notify edge function');
  end if;
  if not exists (select 1 from vault.secrets where name = 'notify_unsub_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'notify_unsub_key', 'Signs unsubscribe links');
  end if;
end $$;

create or replace function notify.secret(p_name text) returns text
language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = p_name
$$;

-- ===== Preferences =====
alter table public.user_settings
  add column if not exists tz text not null default 'America/Toronto',
  add column if not exists remind_email boolean not null default true,
  add column if not exists remind_sms boolean not null default false,
  add column if not exists updates_email boolean not null default true,
  add column if not exists updates_sms boolean not null default false,
  add column if not exists dm_email boolean not null default true,
  add column if not exists host_email boolean not null default false,
  add column if not exists phone_verified_at timestamptz,
  add column if not exists sms_consent_at timestamptz,
  add column if not exists sms_opted_out_at timestamptz,
  add column if not exists email_suppressed_at timestamptz,
  add column if not exists email_suppressed_reason text;

-- People may change their own choices, but not their verified phone number, consent record or bounce status.
-- Those are set only by the phone check and by delivery reports.
revoke insert, update on public.user_settings from anon, authenticated;
revoke insert (phone, phone_verified_at, sms_consent_at, sms_opted_out_at, email_suppressed_at, email_suppressed_reason, updated_at) on public.user_settings from anon, authenticated;
revoke update (phone, phone_verified_at, sms_consent_at, sms_opted_out_at, email_suppressed_at, email_suppressed_reason, updated_at) on public.user_settings from anon, authenticated;
grant insert (user_id, postal_code, lat, lng, radius_km, notify_email, notify_sms, notify_days, tz, remind_email, remind_sms, updates_email, updates_sms, dm_email, host_email) on public.user_settings to authenticated;
grant update (user_id, postal_code, lat, lng, radius_km, notify_email, notify_sms, notify_days, tz, remind_email, remind_sms, updates_email, updates_sms, dm_email, host_email) on public.user_settings to authenticated;

-- Unknown time zones fall back to Toronto instead of breaking reminders.
create or replace function notify.settings_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.tz is null or not exists (select 1 from pg_catalog.pg_timezone_names where name = new.tz) then
    new.tz := case when tg_op = 'UPDATE' then old.tz else 'America/Toronto' end;
  end if;
  return new;
end $$;
drop trigger if exists settings_guard on public.user_settings;
create trigger settings_guard before insert or update on public.user_settings for each row execute function notify.settings_guard();

-- Everyone's effective preferences, with defaults for people who never opened their settings.
create or replace view notify.prefs as
select u.id as user_id,
  u.email::text as email,
  (u.email is not null and u.email_confirmed_at is not null and coalesce(u.is_anonymous, false) = false) as email_ok,
  coalesce(pr.username, 'there') as username,
  coalesce(s.tz, 'America/Toronto') as tz,
  coalesce(s.notify_email, false) as nearby_email,
  coalesce(s.notify_sms, false) as nearby_sms,
  coalesce(s.remind_email, true) as remind_email,
  coalesce(s.remind_sms, false) as remind_sms,
  coalesce(s.updates_email, true) as updates_email,
  coalesce(s.updates_sms, false) as updates_sms,
  coalesce(s.dm_email, true) as dm_email,
  coalesce(s.host_email, false) as host_email,
  case when s.phone is not null and s.phone_verified_at is not null and s.sms_opted_out_at is null then s.phone end as sms_phone,
  s.email_suppressed_at,
  s.email_suppressed_reason,
  s.lat, s.lng,
  coalesce(s.radius_km, 50) as radius_km,
  coalesce(s.notify_days, 7) as notify_days
from auth.users u
left join public.profiles pr on pr.id = u.id
left join public.user_settings s on s.user_id = u.id;
revoke all on notify.prefs from public, anon, authenticated;

-- Which setting covers which kind of message, per channel.
create or replace function notify.wants(p notify.prefs, k text, ch text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(case
    when k in ('test','phone_code') then true
    when k in ('registered','waitlisted','reminder') then ch = 'email' and p.remind_email
    when k = 'promoted' then (ch = 'email' and p.remind_email) or (ch = 'sms' and p.remind_sms)
    when k = 'soon' then ch = 'sms' and p.remind_sms
    when k in ('cancelled','changed') then (ch = 'email' and p.updates_email) or (ch = 'sms' and p.updates_sms)
    when k = 'reopened' then ch = 'email' and p.updates_email
    when k = 'nearby' then (ch = 'email' and p.nearby_email) or (ch = 'sms' and p.nearby_sms)
    when k = 'dm' then ch = 'email' and p.dm_email
    when k = 'host_registration' then ch = 'email' and p.host_email
    else false end, false)
$$;

-- The unsubscribe group a kind belongs to.
create or replace function notify.category(k text) returns text
language sql immutable set search_path = '' as $$
  select case
    when k in ('registered','waitlisted','promoted','reminder','soon') then 'remind'
    when k in ('cancelled','changed','reopened') then 'updates'
    when k = 'nearby' then 'nearby'
    when k = 'dm' then 'dm'
    when k = 'host_registration' then 'host'
    else 'all' end
$$;

create or replace function notify.km(a_lat double precision, a_lng double precision, b_lat double precision, b_lng double precision)
returns double precision language sql immutable set search_path = '' as $$
  select 12742 * asin(sqrt(power(sin(radians(b_lat - a_lat) / 2), 2)
    + cos(radians(a_lat)) * cos(radians(b_lat)) * power(sin(radians(b_lng - a_lng) / 2), 2)))
$$;

create or replace function notify.epoch(t timestamptz) returns bigint
language sql immutable set search_path = '' as $$ select floor(extract(epoch from t))::bigint $$;

-- ===== Enqueueing =====
create or replace function notify.enqueue(p_user uuid, p_channel text, p_kind text, p_ref uuid, p_key text, p_payload jsonb, p_at timestamptz)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v bigint;
begin
  insert into notify.outbox (user_id, channel, kind, ref_id, dedupe_key, payload, not_before)
  values (p_user, p_channel, p_kind, p_ref, p_key, coalesce(p_payload, '{}'::jsonb), coalesce(p_at, now()))
  on conflict (dedupe_key) do nothing
  returning id into v;
  return v;
end $$;

-- Queue a message for one person on every channel they want it on. Returns how many rows were queued.
create or replace function notify.to_user(p_user uuid, p_kind text, p_ref uuid, p_key text, p_payload jsonb, p_at timestamptz)
returns integer language plpgsql security definer set search_path = '' as $$
declare p notify.prefs; ch text; n integer := 0;
begin
  select * into p from notify.prefs where user_id = p_user;
  if not found then return 0; end if;
  foreach ch in array array['email','sms'] loop
    if notify.wants(p, p_kind, ch)
       and ((ch = 'email' and p.email_ok and p.email_suppressed_at is null) or (ch = 'sms' and p.sms_phone is not null)) then
      if notify.enqueue(p_user, ch, p_kind, p_ref, p_kind || ':' || ch || ':' || p_user || ':' || p_key, p_payload, p_at) is not null then
        n := n + 1;
      end if;
    end if;
  end loop;
  return n;
end $$;

-- ===== Producers (triggers). They never block the action that fired them. =====
create or replace function notify.on_registration() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_host uuid; k text;
begin
  begin
    select host into v_host from public.events where id = new.event_id;
    if tg_op = 'INSERT' then
      if new.user_id <> v_host then
        k := new.event_id || ':' || notify.epoch(new.created_at);
        perform notify.to_user(new.user_id, case when new.waitlisted then 'waitlisted' else 'registered' end, new.event_id, k, '{}'::jsonb, now());
        perform notify.to_user(v_host, 'host_registration', new.event_id, new.user_id || ':' || k,
          jsonb_build_object('who', new.user_id), now() + interval '1 minute');
      end if;
    elsif tg_op = 'UPDATE' and old.waitlisted and not new.waitlisted and new.user_id <> v_host then
      perform notify.to_user(new.user_id, 'promoted', new.event_id, new.event_id || ':' || gen_random_uuid(), '{}'::jsonb, now());
    end if;
  exception when others then
    raise warning 'notify.on_registration failed: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists notify_out on public.registrations;
create trigger notify_out after insert or update of waitlisted on public.registrations
  for each row execute function notify.on_registration();

create or replace function notify.on_event_update() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record; prev jsonb; stamp text := gen_random_uuid()::text;
begin
  begin
    if new.cancelled and not old.cancelled then
      update notify.outbox set status = 'cancelled', detail = 'The event was cancelled.', updated_at = now()
        where ref_id = new.id and status = 'queued' and kind in ('registered','waitlisted','promoted','reminder','soon','changed','reopened','host_registration');
      for r in select user_id from public.registrations where event_id = new.id and user_id <> new.host loop
        perform notify.to_user(r.user_id, 'cancelled', new.id, new.id || ':' || stamp, '{}'::jsonb, now());
      end loop;
    elsif old.cancelled and not new.cancelled then
      update notify.outbox set status = 'cancelled', detail = 'The event was reopened.', updated_at = now()
        where ref_id = new.id and status = 'queued' and kind = 'cancelled';
      for r in select user_id from public.registrations where event_id = new.id and user_id <> new.host loop
        perform notify.to_user(r.user_id, 'reopened', new.id, new.id || ':' || stamp, '{}'::jsonb, now());
      end loop;
    elsif not new.cancelled and (new.starts_at is distinct from old.starts_at or new.ends_at is distinct from old.ends_at
          or new.venue is distinct from old.venue or new.city is distinct from old.city) then
      for r in select user_id from public.registrations where event_id = new.id and user_id <> new.host loop
        -- Several quick edits become one email: keep the oldest "before" and wait 5 minutes after the last edit.
        select payload -> 'before' into prev from notify.outbox
          where ref_id = new.id and user_id = r.user_id and kind = 'changed' and status = 'queued' order by id limit 1;
        update notify.outbox set status = 'cancelled', detail = 'Replaced by a later change.', updated_at = now()
          where ref_id = new.id and user_id = r.user_id and kind = 'changed' and status = 'queued';
        perform notify.to_user(r.user_id, 'changed', new.id, new.id || ':' || stamp,
          jsonb_build_object('before', coalesce(prev, jsonb_build_object('starts_at', old.starts_at, 'ends_at', old.ends_at, 'venue', old.venue, 'city', old.city))),
          now() + interval '5 minutes');
      end loop;
    end if;
  exception when others then
    raise warning 'notify.on_event_update failed: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists notify_out on public.events;
create trigger notify_out after update on public.events for each row execute function notify.on_event_update();

create or replace function notify.on_message() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    if new.recipient <> new.sender then
      -- At most one email per sender per hour, sent 10 minutes later and only if it is still unread.
      perform notify.to_user(new.recipient, 'dm', new.id, new.sender || ':' || to_char(now() at time zone 'UTC', 'YYYYMMDDHH24'),
        jsonb_build_object('sender', new.sender), now() + interval '10 minutes');
    end if;
  exception when others then
    raise warning 'notify.on_message failed: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists notify_out on public.messages;
create trigger notify_out after insert on public.messages for each row execute function notify.on_message();

-- ===== Quiet hours for text messages =====
create or replace function notify.in_quiet(p_at timestamptz, p_tz text, c notify.config) returns boolean
language plpgsql stable set search_path = '' as $$
declare h int := extract(hour from (p_at at time zone p_tz))::int;
begin
  if c.quiet_start = c.quiet_end then return false; end if;
  if c.quiet_start > c.quiet_end then return h >= c.quiet_start or h < c.quiet_end; end if;
  return h >= c.quiet_start and h < c.quiet_end;
end $$;

-- The next time quiet hours end, after p_at.
create or replace function notify.quiet_end_after(p_at timestamptz, p_tz text, c notify.config) returns timestamptz
language plpgsql stable set search_path = '' as $$
declare loc timestamp := p_at at time zone p_tz; cand timestamp;
begin
  cand := date_trunc('day', loc) + make_interval(hours => c.quiet_end);
  if cand <= loc then cand := cand + interval '1 day'; end if;
  return cand at time zone p_tz;
end $$;

-- When to text a reminder aimed at p_target: the target itself, or if that falls in quiet hours, 30 minutes before quiet hours began.
create or replace function notify.sms_slot(p_target timestamptz, p_tz text, c notify.config) returns timestamptz
language plpgsql stable set search_path = '' as $$
declare loc timestamp := p_target at time zone p_tz; h int := extract(hour from loc)::int; d timestamp;
begin
  if not notify.in_quiet(p_target, p_tz, c) then return p_target; end if;
  d := date_trunc('day', loc);
  if c.quiet_start > c.quiet_end and h < c.quiet_end then d := d - interval '1 day'; end if;
  return (d + make_interval(hours => c.quiet_start) - interval '30 minutes') at time zone p_tz;
end $$;

-- ===== Unsubscribe links =====
create or replace function notify.unsub_token(p_user uuid, p_scope text) returns text
language sql stable security definer set search_path = '' as $$
  select p_user::text || '.' || p_scope || '.' ||
    substr(encode(extensions.hmac(p_user::text || '.' || p_scope, notify.secret('notify_unsub_key'), 'sha256'), 'hex'), 1, 32)
$$;

create or replace function public.unsubscribe(p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare parts text[] := string_to_array(coalesce(p_token, ''), '.'); uid uuid; sc text;
begin
  if coalesce(array_length(parts, 1), 0) <> 3 or length(p_token) > 120 then
    return jsonb_build_object('ok', false, 'error', 'This unsubscribe link is not complete. Open it again from the email, or change your email settings on your profile.');
  end if;
  begin uid := parts[1]::uuid; exception when others then
    return jsonb_build_object('ok', false, 'error', 'This unsubscribe link is not valid.');
  end;
  sc := parts[2];
  if sc not in ('nearby','remind','updates','dm','host','all') or notify.unsub_token(uid, sc) <> p_token then
    return jsonb_build_object('ok', false, 'error', 'This unsubscribe link is not valid.');
  end if;
  if not exists (select 1 from public.profiles where id = uid) then
    return jsonb_build_object('ok', false, 'error', 'That account no longer exists.');
  end if;
  insert into public.user_settings (user_id) values (uid) on conflict (user_id) do nothing;
  update public.user_settings set
    notify_email = case when sc in ('nearby','all') then false else notify_email end,
    remind_email = case when sc in ('remind','all') then false else remind_email end,
    updates_email = case when sc in ('updates','all') then false else updates_email end,
    dm_email = case when sc in ('dm','all') then false else dm_email end,
    host_email = case when sc in ('host','all') then false else host_email end
  where user_id = uid;
  update notify.outbox set status = 'cancelled', detail = 'Unsubscribed.', updated_at = now()
    where user_id = uid and channel = 'email' and status = 'queued' and kind not in ('test')
      and (sc = 'all' or notify.category(kind) = sc);
  return jsonb_build_object('ok', true, 'scope', sc);
end $$;
revoke execute on function public.unsubscribe(text) from public;
grant execute on function public.unsubscribe(text) to anon, authenticated, service_role;

-- ===== What the app shows =====
create or replace function public.my_notifications(p_limit integer default 25)
returns table (id bigint, channel text, kind text, status text, detail text, created_at timestamptz, sent_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select o.id, o.channel, o.kind, o.status, o.detail, o.created_at, o.sent_at from notify.outbox o
  where o.user_id = auth.uid() and o.kind <> 'phone_code'
  order by o.id desc limit least(greatest(coalesce(p_limit, 25), 1), 100)
$$;
revoke execute on function public.my_notifications(integer) from public, anon;
grant execute on function public.my_notifications(integer) to authenticated;

create or replace function public.notify_site_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'email', coalesce((select ready from notify.health where channel = 'email'), false) and (select email_mode <> 'off' from notify.config),
    'sms', coalesce((select ready from notify.health where channel = 'sms'), false) and (select sms_mode <> 'off' from notify.config),
    'social', coalesce((select ready from notify.health where channel = 'social'), false) and (select social_mode <> 'off' from notify.config),
    'checked_at', (select max(checked_at) from notify.health))
$$;
revoke execute on function public.notify_site_status() from public;
grant execute on function public.notify_site_status() to anon, authenticated, service_role;

-- Send yourself a test. At most 3 an hour.
create or replace function public.notify_test(p_channel text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); p notify.prefs;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  if p_channel not in ('email','sms') then raise exception 'Choose email or sms.'; end if;
  select * into p from notify.prefs where user_id = me;
  if p_channel = 'email' and not p.email_ok then raise exception 'Confirm your email address first.'; end if;
  if p_channel = 'email' and p.email_suppressed_at is not null then raise exception 'Email is paused for your address. Turn it back on first.'; end if;
  if p_channel = 'sms' and p.sms_phone is null then raise exception 'Add and verify a mobile number first.'; end if;
  if (select count(*) from notify.outbox where user_id = me and kind = 'test' and created_at > now() - interval '1 hour') >= 3 then
    raise exception 'You can send 3 tests an hour. Try again later.';
  end if;
  perform notify.enqueue(me, p_channel, 'test', null, 'test:' || p_channel || ':' || me || ':' || gen_random_uuid(), '{}'::jsonb, now());
  return jsonb_build_object('ok', true);
end $$;
revoke execute on function public.notify_test(text) from public, anon;
grant execute on function public.notify_test(text) to authenticated;

-- Turn email back on after a bounce or spam report paused it.
create or replace function public.email_resume() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  update public.user_settings set email_suppressed_at = null, email_suppressed_reason = null where user_id = auth.uid();
end $$;
revoke execute on function public.email_resume() from public, anon;
grant execute on function public.email_resume() to authenticated;

-- ===== Building one message for the edge function =====
create or replace function notify.event_json(ev public.events, p_lat double precision default null, p_lng double precision default null) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', ev.id, 'title', ev.title, 'description', left(coalesce(ev.description, ''), 600),
    'starts_at', ev.starts_at, 'ends_at', ev.ends_at, 'venue', ev.venue, 'city', ev.city, 'postal_code', ev.postal_code,
    'lat', ev.lat, 'lng', ev.lng, 'price_cents', ev.price_cents, 'prepay_required', ev.prepay_required,
    'capacity', ev.capacity, 'reg_count', ev.reg_count, 'cancelled', ev.cancelled,
    'field_name', (select f.name from public.fields f where f.id = ev.field_id),
    'host_name', (select pr.username from public.profiles pr where pr.id = ev.host),
    'km', case when p_lat is not null and p_lng is not null then round(notify.km(p_lat, p_lng, ev.lat, ev.lng)::numeric, 1) end)
$$;

create or replace function notify.cfg_json(c notify.config) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('site_name', c.site_name, 'app_url', c.app_url, 'functions_url', c.functions_url,
    'mail_from', c.mail_from, 'reply_to', c.reply_to, 'postal_address', c.postal_address,
    'email_mode', c.email_mode, 'sms_mode', c.sms_mode, 'social_mode', c.social_mode,
    'sms_mms', c.sms_mms, 'rcs_content_sid', c.rcs_content_sid, 'site_tz', c.site_tz,
    'social_tags', c.social_tags, 'share_pages', c.share_pages)
$$;

-- Social posts are prepared in 0018_social.sql, which replaces this.
create or replace function notify.prepare_social(o notify.outbox, c notify.config) returns jsonb
language sql stable set search_path = '' as $$ select jsonb_build_object('skip', 'Social posting is not set up.') $$;

create or replace function notify.skip(p_why text) returns jsonb
language sql immutable set search_path = '' as $$ select jsonb_build_object('skip', p_why) $$;

-- Decide whether an outbox row should still go out, and gather everything needed to render it.
-- Returns {"skip": reason}, {"defer": timestamp, "why": reason}, or the job.
create or replace function notify.prepare(o notify.outbox) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  c notify.config; p notify.prefs; ev public.events; reg public.registrations;
  v_to text; e jsonb; evs jsonb; extra jsonb := '{}'::jsonb; nxt timestamptz; cat text; who uuid;
begin
  select * into c from notify.config;
  if o.channel = 'social' then
    return notify.prepare_social(o, c);
  end if;
  select * into p from notify.prefs where user_id = o.user_id;
  if not found then return notify.skip('The account was deleted.'); end if;

  if o.channel = 'email' then
    if c.email_mode = 'off' then return notify.skip('Email is turned off for this site.'); end if;
    if not p.email_ok then return notify.skip('The email address is not confirmed.'); end if;
    if p.email_suppressed_at is not null then
      return notify.skip('Email is paused for this address (' || coalesce(p.email_suppressed_reason, 'delivery problem') || ').');
    end if;
    v_to := p.email;
  else
    if c.sms_mode = 'off' then return notify.skip('Text messages are turned off for this site.'); end if;
    v_to := case when o.kind = 'phone_code' then o.payload ->> 'phone' else p.sms_phone end;
    if v_to is null then return notify.skip('No verified mobile number, or texts were stopped.'); end if;
    if not exists (select 1 from unnest(c.sms_prefixes) x where v_to like x || '%') then
      return notify.skip('Texts to this country are not enabled on this site.');
    end if;
  end if;

  if not notify.wants(p, o.kind, o.channel) then return notify.skip('Turned off in settings.'); end if;

  if o.kind in ('registered','waitlisted','promoted','reminder','soon','changed','cancelled','reopened','host_registration') then
    select * into ev from public.events where id = o.ref_id;
    if not found then return notify.skip('The event was deleted.'); end if;
    if o.kind = 'cancelled' then
      if not ev.cancelled then return notify.skip('The event was reopened.'); end if;
      if ev.starts_at < now() - interval '12 hours' then return notify.skip('The event is over.'); end if;
    else
      if ev.cancelled then return notify.skip('The event was cancelled.'); end if;
      if coalesce(ev.ends_at, ev.starts_at + interval '12 hours') < now() then return notify.skip('The event is over.'); end if;
    end if;
    who := case when o.kind = 'host_registration' then (o.payload ->> 'who')::uuid else o.user_id end;
    select * into reg from public.registrations where event_id = ev.id and user_id = who;
    if o.kind in ('registered','waitlisted','promoted','reminder','soon','changed','host_registration') and reg.user_id is null then
      return notify.skip('No longer registered.');
    end if;
    if o.kind in ('registered','promoted','reminder','soon') and reg.waitlisted then return notify.skip('On the waitlist.'); end if;
    if o.kind = 'waitlisted' and not reg.waitlisted then return notify.skip('Already moved off the waitlist.'); end if;
    if o.kind in ('reminder','soon') and (o.payload ->> 'at')::bigint is distinct from notify.epoch(ev.starts_at) then
      return notify.skip('The start time changed.');
    end if;
    if o.kind = 'changed'
       and (o.payload -> 'before' ->> 'starts_at')::timestamptz is not distinct from ev.starts_at
       and (o.payload -> 'before' ->> 'ends_at')::timestamptz is not distinct from ev.ends_at
       and (o.payload -> 'before' ->> 'venue') is not distinct from ev.venue
       and (o.payload -> 'before' ->> 'city') is not distinct from ev.city then
      return notify.skip('The changes were undone.');
    end if;
    e := notify.event_json(ev, p.lat, p.lng);
    if reg.user_id is not null then
      extra := extra || jsonb_build_object('party_size', reg.party_size, 'paid', reg.paid, 'waitlisted', reg.waitlisted);
    end if;
    if o.kind = 'host_registration' then
      extra := extra || jsonb_build_object('who_name', (select username from public.profiles where id = who));
    end if;
  elsif o.kind = 'nearby' then
    select jsonb_agg(notify.event_json(x, p.lat, p.lng) order by x.starts_at) into evs from public.events x
      where x.id in (select (jsonb_array_elements_text(o.payload -> 'events'))::uuid) and not x.cancelled and x.starts_at > now();
    if evs is null then return notify.skip('Those events were cancelled or have started.'); end if;
  elsif o.kind = 'dm' then
    if not exists (select 1 from public.messages m where m.recipient = o.user_id and m.sender = (o.payload ->> 'sender')::uuid and m.read_at is null) then
      return notify.skip('The message was already read.');
    end if;
    extra := extra || jsonb_build_object('sender_name', (select username from public.profiles where id = (o.payload ->> 'sender')::uuid));
  elsif o.kind not in ('test','phone_code') then
    return notify.skip('Unknown kind of message.');
  end if;

  -- Quiet hours for texts. Codes, tests and reminders are exempt (reminders are already timed around quiet hours),
  -- and so is anything about an event that starts before quiet hours end.
  if o.channel = 'sms' and o.kind not in ('test','phone_code','soon') and notify.in_quiet(now(), p.tz, c) then
    nxt := notify.quiet_end_after(now(), p.tz, c);
    if ev.id is null or ev.starts_at >= nxt + interval '1 hour' then
      return jsonb_build_object('defer', nxt, 'why', 'Waiting for quiet hours to end.');
    end if;
  end if;

  cat := notify.category(o.kind);
  return jsonb_build_object(
    'id', o.id, 'channel', o.channel, 'kind', o.kind, 'attempt', o.attempts, 'created_at', o.created_at, 'to', v_to,
    'user', jsonb_build_object('id', p.user_id, 'name', p.username, 'tz', p.tz),
    'event', e, 'events', evs, 'payload', o.payload || extra,
    'unsub', case when o.channel = 'email' then jsonb_build_object('scope', cat, 'token', notify.unsub_token(p.user_id, cat)) end,
    'cfg', notify.cfg_json(c));
end $$;

-- ===== The calls the edge function makes (service role only) =====
create or replace function public.notif_cron_ok(p_secret text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(length(p_secret) = 64 and p_secret = notify.secret('notify_cron_secret'), false)
$$;

create or replace function public.notif_claim(p_limit integer default 20) returns setof jsonb
language plpgsql security definer set search_path = '' as $$
declare o notify.outbox; j jsonb; c notify.config;
begin
  select * into c from notify.config;
  -- A run that died mid-send leaves rows in 'sending'; put them back (the provider's idempotency key stops duplicates).
  update notify.outbox set status = 'queued', updated_at = now(), detail = 'Retrying after an interrupted send.'
    where status = 'sending' and updated_at < now() - interval '10 minutes';
  update notify.outbox set status = 'failed', updated_at = now(), detail = coalesce(detail, '') || ' Gave up after ' || attempts || ' tries.'
    where status = 'queued' and attempts >= c.max_attempts;
  for o in
    update notify.outbox x set status = 'sending', attempts = x.attempts + 1, updated_at = now()
    where x.id in (select y.id from notify.outbox y where y.status = 'queued' and y.not_before <= now()
                   order by y.not_before, y.id limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked)
    returning x.*
  loop
    j := notify.prepare(o);
    if j ? 'skip' then
      update notify.outbox set status = 'skipped', detail = j ->> 'skip', updated_at = now() where id = o.id;
    elsif j ? 'defer' then
      update notify.outbox set status = 'queued', not_before = (j ->> 'defer')::timestamptz, attempts = attempts - 1,
        detail = j ->> 'why', updated_at = now() where id = o.id;
    else
      return next j;
    end if;
  end loop;
end $$;

-- p_status: sent | skipped | failed | retry
create or replace function public.notif_done(p_id bigint, p_status text, p_provider text, p_provider_id text, p_detail text, p_retry_seconds integer)
returns void language plpgsql security definer set search_path = '' as $$
declare c notify.config; o notify.outbox;
begin
  select * into c from notify.config;
  select * into o from notify.outbox where id = p_id;
  if not found then return; end if;
  -- A verification code is only kept until it has been handed to the provider.
  if o.kind = 'phone_code' and p_status <> 'retry' then
    update notify.outbox set payload = payload - 'code' where id = p_id;
  end if;
  if p_status = 'sent' then
    update notify.outbox set status = 'sent', sent_at = now(), provider = p_provider, provider_id = p_provider_id,
      detail = p_detail, updated_at = now() where id = p_id;
    update notify.health set last_sent_at = now() where channel = o.channel;
  elsif p_status = 'retry' and o.attempts < c.max_attempts then
    update notify.outbox set status = 'queued', not_before = now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 60), 30)),
      provider = p_provider, detail = p_detail, updated_at = now() where id = p_id;
  else
    update notify.outbox set status = case when p_status = 'skipped' then 'skipped' else 'failed' end,
      provider = p_provider, provider_id = coalesce(p_provider_id, provider_id), detail = p_detail, updated_at = now() where id = p_id;
  end if;
end $$;

create or replace function public.notif_health(p_channel text, p_ready boolean, p_detail text) returns void
language sql security definer set search_path = '' as $$
  insert into notify.health (channel, ready, detail, checked_at) values (p_channel, p_ready, p_detail, now())
  on conflict (channel) do update set ready = excluded.ready, detail = excluded.detail, checked_at = now()
$$;

-- Delivery reports from providers. p_event: delivered | failed | bounced | complained | suppressed | opted_out
create or replace function public.notif_provider_event(p_provider text, p_provider_id text, p_event text, p_detail text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o notify.outbox;
begin
  select * into o from notify.outbox where provider = p_provider and provider_id = p_provider_id order by id desc limit 1;
  if not found then return jsonb_build_object('found', false); end if;
  if p_event = 'delivered' then
    update notify.outbox set status = 'delivered', updated_at = now(), detail = coalesce(p_detail, detail)
      where id = o.id and status in ('sending','sent');
  elsif p_event in ('failed','bounced','complained','suppressed','opted_out') then
    if p_event <> 'complained' then
      update notify.outbox set status = 'failed', updated_at = now(), detail = coalesce(p_detail, p_event)
        where id = o.id and status in ('sending','sent','delivered');
    end if;
    if o.channel = 'email' and p_event in ('bounced','complained','suppressed') and o.user_id is not null then
      insert into public.user_settings (user_id) values (o.user_id) on conflict (user_id) do nothing;
      update public.user_settings set email_suppressed_at = now(),
        email_suppressed_reason = case p_event when 'bounced' then 'bounced' when 'complained' then 'marked as spam' else 'blocked by the mail provider' end
        where user_id = o.user_id and email_suppressed_at is null;
    end if;
    if o.channel = 'sms' and p_event = 'opted_out' and o.user_id is not null then
      update public.user_settings set sms_opted_out_at = now() where user_id = o.user_id and sms_opted_out_at is null;
    end if;
  end if;
  return jsonb_build_object('found', true, 'id', o.id);
end $$;

create or replace function public.notif_sink_add(p_path text, p_headers jsonb, p_body text) returns bigint
language sql security definer set search_path = '' as $$
  insert into notify.sink (path, headers, body) values (left(p_path, 500), coalesce(p_headers, '{}'::jsonb), left(p_body, 100000)) returning id
$$;

-- Site settings for the edge function (nothing secret lives in notify.config).
create or replace function public.notif_config() returns jsonb
language sql stable security definer set search_path = '' as $$
  select to_jsonb(c) - 'id' from notify.config c
$$;

-- A text to our number. p_word: stop | start. Twilio blocks texts to a number that replied STOP on its side;
-- this keeps our records in step so the app shows texts as stopped and queued texts are dropped.
create or replace function public.notif_sms_inbound(p_from text, p_word text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer := 0;
begin
  if p_word = 'stop' then
    update public.user_settings set sms_opted_out_at = now() where phone = p_from and sms_opted_out_at is null;
    get diagnostics n = row_count;
    update notify.outbox set status = 'cancelled', detail = 'Texts were stopped.', updated_at = now()
      where channel = 'sms' and status = 'queued' and kind <> 'phone_code'
        and user_id in (select user_id from public.user_settings where phone = p_from);
  elsif p_word = 'start' then
    update public.user_settings set sms_opted_out_at = null where phone = p_from and phone_verified_at is not null and sms_opted_out_at is not null;
    get diagnostics n = row_count;
  end if;
  return jsonb_build_object('matched', n);
end $$;

do $$ declare f text; begin
  foreach f in array array['notif_cron_ok(text)','notif_config()','notif_sms_inbound(text,text)','notif_claim(integer)','notif_done(bigint,text,text,text,text,integer)',
    'notif_health(text,boolean,text)','notif_provider_event(text,text,text,text)','notif_sink_add(text,jsonb,text)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ===== The scheduler =====
create or replace function notify.tick() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c notify.config; r record; n_rem int := 0; n_soon int := 0; n_near int := 0; ids uuid[]; slot timestamptz; called boolean := false;
begin
  select * into c from notify.config;

  -- 1. Email reminder about a day before. Skipped for people who registered within the last day (they just got a confirmation).
  for r in
    select reg.user_id, e.id, e.starts_at from public.registrations reg join public.events e on e.id = reg.event_id
    where not e.cancelled and not reg.waitlisted and reg.user_id <> e.host
      and e.starts_at > now() + interval '3 hours' and e.starts_at <= now() + interval '24 hours'
      and reg.created_at <= e.starts_at - interval '25 hours'
      and not exists (select 1 from notify.outbox o where o.dedupe_key = 'reminder:email:' || reg.user_id || ':' || e.id || ':' || notify.epoch(e.starts_at))
  loop
    n_rem := n_rem + notify.to_user(r.user_id, 'reminder', r.id, r.id || ':' || notify.epoch(r.starts_at),
      jsonb_build_object('at', notify.epoch(r.starts_at)), now());
  end loop;

  -- 2. Text reminder about 3 hours before (or the evening before, if that would land in quiet hours).
  for r in
    select reg.user_id, reg.created_at, e.id, e.starts_at, p.tz from public.registrations reg
    join public.events e on e.id = reg.event_id join notify.prefs p on p.user_id = reg.user_id
    where p.remind_sms and p.sms_phone is not null and not e.cancelled and not reg.waitlisted and reg.user_id <> e.host
      and e.starts_at > now() + interval '30 minutes' and e.starts_at <= now() + interval '30 hours'
      and not exists (select 1 from notify.outbox o where o.dedupe_key = 'soon:sms:' || reg.user_id || ':' || e.id || ':' || notify.epoch(e.starts_at))
  loop
    slot := notify.sms_slot(r.starts_at - interval '3 hours', r.tz, c);
    if slot <= now() and r.created_at <= slot - interval '1 hour' then
      n_soon := n_soon + notify.to_user(r.user_id, 'soon', r.id, r.id || ':' || notify.epoch(r.starts_at),
        jsonb_build_object('at', notify.epoch(r.starts_at)), now());
    end if;
  end loop;

  -- 3. Daily "events near you" digest, at digest_hour in each person's time zone.
  for r in
    select p.* from notify.prefs p
    where (p.nearby_email or (p.nearby_sms and p.sms_phone is not null)) and p.lat is not null and p.lng is not null
      and extract(hour from (now() at time zone p.tz))::int = c.digest_hour
      and not exists (select 1 from notify.outbox o where o.user_id = p.user_id and o.kind = 'nearby' and o.created_at > now() - interval '20 hours')
  loop
    select array_agg(e.id order by e.starts_at) into ids from (
      select e.id, e.starts_at from public.events e
      where not e.cancelled and e.host <> r.user_id and e.starts_at > now() and e.starts_at <= now() + make_interval(days => r.notify_days)
        and notify.km(r.lat, r.lng, e.lat, e.lng) <= r.radius_km
        and not exists (select 1 from public.alerts_sent a where a.user_id = r.user_id and a.event_id = e.id)
        and not exists (select 1 from public.registrations g where g.event_id = e.id and g.user_id = r.user_id)
      order by e.starts_at limit 20) e;
    if ids is not null then
      if notify.to_user(r.user_id, 'nearby', null, to_char(now() at time zone r.tz, 'YYYY-MM-DD'), jsonb_build_object('events', to_jsonb(ids)), now()) > 0 then
        insert into public.alerts_sent (user_id, event_id) select r.user_id, x from unnest(ids) x on conflict do nothing;
        n_near := n_near + 1;
      end if;
    end if;
  end loop;

  -- 4. Housekeeping, once an hour.
  if extract(minute from now())::int = 7 then
    delete from notify.outbox where created_at < now() - interval '90 days' and status in ('sent','delivered','failed','skipped','cancelled');
    delete from notify.sink where created_at < now() - interval '3 days';
  end if;

  -- 5. Wake the sender when something is due (and every 10 minutes, so the app knows whether providers are set up).
  if exists (select 1 from notify.outbox where status = 'queued' and not_before <= now()) or extract(minute from now())::int % 10 = 0 then
    perform net.http_post(
      url := c.functions_url || '/notify/dispatch',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', notify.secret('notify_cron_secret')),
      timeout_milliseconds := 10000);
    called := true;
  end if;
  return jsonb_build_object('reminders', n_rem, 'texts', n_soon, 'digests', n_near, 'dispatched', called);
end $$;
revoke execute on function notify.tick() from public;

do $$ begin
  if exists (select 1 from cron.job where jobname = 'notify-tick') then perform cron.unschedule('notify-tick'); end if;
  perform cron.schedule('notify-tick', '* * * * *', 'select notify.tick()');
end $$;
