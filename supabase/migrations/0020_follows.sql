-- 0020 Following fields: members follow a field to hear what's going on there, wherever they want to hear it.
--
-- What a follower gets
--   * A new event at the field (email, and a text if they turned texts on for that field).
--   * The owner's announcements, written on the site (email, and optionally a text).
--   * Changes to, and cancellation of, events at the field that they were told about, if they aren't registered
--     (registered people already get the regular event updates).
--   * A daily email of what the field posted on its own social accounts.
--   * Any of the above in their own Discord, Telegram, Mastodon, Bluesky or webhook ("fields I follow" connections).
--
-- The field's social accounts ("sources") are read on a schedule by the notify edge function (/notify/feeds):
-- YouTube channels, Bluesky, Mastodon, any website or blog feed (RSS/Atom), and X when the site has an X API key.
-- Facebook and Instagram can't be read without Meta's app review, so the field page shows the Facebook timeline
-- through Facebook's own page plugin instead, loaded only when someone asks for it.

-- ===== Settings =====
alter table notify.config
  add column if not exists feed_poll_min smallint not null default 30 check (feed_poll_min between 5 and 1440),
  add column if not exists x_poll_min smallint not null default 60 check (x_poll_min between 15 and 1440);

-- ===== Follows =====
create table if not exists public.field_follows (
  user_id uuid not null references public.profiles(id) on delete cascade,
  field_id uuid not null references public.fields(id) on delete cascade,
  email boolean not null default true,
  sms boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (user_id, field_id)
);
create index if not exists field_follows_field on public.field_follows (field_id);
alter table public.field_follows enable row level security;
revoke all on public.field_follows from public, anon, authenticated;
grant select on public.field_follows to authenticated;
drop policy if exists "see own follows" on public.field_follows;
create policy "see own follows" on public.field_follows for select to authenticated using (user_id = (select auth.uid()));

-- ===== The field's social accounts =====
create table if not exists public.field_sources (
  id uuid primary key default gen_random_uuid(),
  field_id uuid not null references public.fields(id) on delete cascade,
  kind text not null check (kind in ('youtube','bluesky','mastodon','rss','x')),
  handle text not null check (char_length(handle) between 1 and 300),   -- shown to people
  target text not null check (char_length(target) between 1 and 300),   -- what the reader asks for
  resolved text,                                                        -- YouTube channel ID, X user ID, or the feed a website points to
  added_by uuid references public.profiles(id) on delete set null,
  active boolean not null default true,
  primed boolean not null default false,                                -- the first read only fills the feed; it doesn't notify anyone
  next_check_at timestamptz not null default now(),
  checked_at timestamptz,
  last_ok_at timestamptz,
  last_error text,
  fail_count integer not null default 0,
  etag text,
  last_modified text,
  cursor text,
  created_at timestamptz not null default now(),
  unique (field_id, kind, target)
);
create index if not exists field_sources_due on public.field_sources (next_check_at) where active;
alter table public.field_sources enable row level security;
revoke all on public.field_sources from public, anon, authenticated;

-- ===== The field's feed: announcements written on the site, and posts read from its accounts =====
create table if not exists public.field_posts (
  id uuid primary key default gen_random_uuid(),
  field_id uuid not null references public.fields(id) on delete cascade,
  source_id uuid references public.field_sources(id) on delete cascade,
  kind text not null check (kind in ('announcement','youtube','bluesky','mastodon','rss','x')),
  external_id text check (external_id is null or char_length(external_id) <= 300),
  url text check (url is null or (url ~ '^https?://' and char_length(url) <= 500)),
  title text not null default '' check (char_length(title) <= 200),
  body text not null default '' check (char_length(body) <= 2000),
  author uuid references public.profiles(id) on delete set null,
  posted_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  quiet boolean not null default false,    -- shown in the feed but not sent to anyone (first read, or old)
  hidden boolean not null default false,   -- removed by the owner or an admin (kept so it isn't read again)
  unique (source_id, external_id),
  check ((kind = 'announcement') = (source_id is null))
);
create index if not exists field_posts_field on public.field_posts (field_id, posted_at desc);
alter table public.field_posts enable row level security;
revoke all on public.field_posts from public, anon, authenticated;
grant select on public.field_posts to anon, authenticated;
drop policy if exists "read posts of visible fields" on public.field_posts;
create policy "read posts of visible fields" on public.field_posts for select to anon, authenticated
  using (not hidden and exists (select 1 from public.fields f where f.id = field_id));

-- Members' own social connections can relay the fields they follow.
alter table notify.social_targets drop constraint if exists social_targets_scope_check;
alter table notify.social_targets add constraint social_targets_scope_check check (scope in ('site','field','host','follows'));

-- ===== Helpers =====
create or replace function notify.can_manage_field(p_field uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.fields f where f.id = p_field and (f.owner = auth.uid() or public.is_admin()))
$$;

create or replace function notify.post_json(fp public.field_posts) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', fp.id, 'field_id', fp.field_id, 'kind', fp.kind, 'url', fp.url, 'title', fp.title,
    'body', left(fp.body, 600), 'posted_at', fp.posted_at)
$$;

-- Checks what someone typed for a source. Returns {target, handle}.
create or replace function notify.source_check(p_kind text, p_input text) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare v text := btrim(coalesce(p_input, '')); m text[]; host text;
begin
  if v = '' then raise exception 'Enter the account or address.'; end if;
  if length(v) > 300 then raise exception 'That address is too long.'; end if;
  if p_kind = 'youtube' then
    m := regexp_match(v, '^(?:https?://)?(?:www\.|m\.)?youtube\.com/channel/(UC[A-Za-z0-9_-]{22})/?(?:[?#].*)?$');
    if m is null then m := regexp_match(v, '^(UC[A-Za-z0-9_-]{22})$'); end if;
    if m is not null then return jsonb_build_object('target', m[1], 'handle', 'youtube.com/channel/' || m[1]); end if;
    m := regexp_match(v, '^(?:https?://)?(?:www\.|m\.)?youtube\.com/@([A-Za-z0-9._-]{3,30})/?(?:[?#/].*)?$');
    if m is null then m := regexp_match(v, '^@([A-Za-z0-9._-]{3,30})$'); end if;
    if m is null then raise exception 'Paste the channel''s address, like youtube.com/@yourfield, or its @handle.'; end if;
    return jsonb_build_object('target', '@' || lower(m[1]), 'handle', '@' || m[1]);
  elsif p_kind = 'bluesky' then
    v := lower(regexp_replace(v, '^(?:https?://)?(?:www\.)?bsky\.app/profile/', '', 'i'));
    v := regexp_replace(regexp_replace(v, '^@', ''), '/.*$', '');
    if v ~ '^did:plc:[a-z2-7]{24}$' then return jsonb_build_object('target', v, 'handle', v); end if;
    if v !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' then
      raise exception 'Enter the Bluesky handle, like yourfield.bsky.social.';
    end if;
    return jsonb_build_object('target', v, 'handle', '@' || v);
  elsif p_kind = 'mastodon' then
    m := regexp_match(v, '^@?([A-Za-z0-9_]{1,30})@([A-Za-z0-9.-]+\.[A-Za-z]{2,24})$');
    if m is null then
      m := regexp_match(v, '^(?:https?://)?([A-Za-z0-9.-]+\.[A-Za-z]{2,24})/@([A-Za-z0-9_]{1,30})/?(?:[?#].*)?$');
      if m is not null then m := array[m[2], m[1]]; end if;
    end if;
    if m is null then raise exception 'Enter the account like @yourfield@mastodon.social, or paste its address.'; end if;
    host := lower(m[2]);
    return jsonb_build_object('target', 'https://' || host || '/@' || m[1] || '.rss', 'handle', '@' || m[1] || '@' || host);
  elsif p_kind = 'rss' then
    if v !~* '^https?://' then v := 'https://' || v; end if;
    host := lower(substring(v from '^[Hh][Tt][Tt][Pp][Ss]?://([^/?#:]+)(?:[/?#]|$)'));
    if host is null or v ~ '\s' then raise exception 'Enter the website or its feed address.'; end if;
    if host !~ '\.[a-z]{2,24}$' or host ~ '(^|\.)(localhost|local|internal)$' then raise exception 'Use a public web address.'; end if;
    if host ~ '(^|\.)reddit\.com$' then raise exception 'Reddit stopped offering feeds in November 2026, so it can''t be followed here.'; end if;
    if host ~ '(^|\.)(facebook\.com|fb\.com|instagram\.com)$' then
      raise exception 'Facebook and Instagram can''t be read automatically. Add the link to the listing instead; the Facebook timeline shows on the field page.';
    end if;
    return jsonb_build_object('target', v, 'handle', regexp_replace(v, '^https?://(www\.)?', '', 'i'));
  elsif p_kind = 'x' then
    m := regexp_match(v, '^(?:https?://)?(?:www\.|mobile\.)?(?:x|twitter)\.com/([A-Za-z0-9_]{1,15})/?(?:[?#].*)?$');
    if m is null then m := regexp_match(v, '^@?([A-Za-z0-9_]{1,15})$'); end if;
    if m is null then raise exception 'Enter the X username, like @yourfield.'; end if;
    return jsonb_build_object('target', lower(m[1]), 'handle', '@' || m[1]);
  end if;
  raise exception 'Choose YouTube, Bluesky, Mastodon, a website feed or X.';
end $$;

-- ===== What members call =====
-- Follow or unfollow. Returns the new state and the follower count.
create or replace function public.field_follow(p_field uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'Sign in first.'; end if;
  if coalesce(p_on, false) then
    perform public.assert_verified();
    if not exists (select 1 from public.fields f where f.id = p_field and f.published) then raise exception 'That field isn''t listed.'; end if;
    if (select count(*) from public.field_follows where user_id = me) >= 200 then raise exception 'You can follow up to 200 fields.'; end if;
    insert into public.field_follows (user_id, field_id) values (me, p_field) on conflict do nothing;
  else
    delete from public.field_follows where user_id = me and field_id = p_field;
    update notify.outbox set status = 'cancelled', detail = 'Unfollowed.', updated_at = now()
      where user_id = me and status = 'queued' and kind like 'field\_%' and kind <> 'field_digest' and payload ->> 'field_id' = p_field::text;
  end if;
  return jsonb_build_object('following', coalesce(p_on, false),
    'followers', (select count(*) from public.field_follows where field_id = p_field));
end $$;

-- How one follow is delivered. Texts need a verified mobile number.
create or replace function public.field_follow_prefs(p_field uuid, p_email boolean, p_sms boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'Sign in first.'; end if;
  if coalesce(p_sms, false) and not exists (select 1 from notify.prefs where user_id = me and sms_phone is not null) then
    raise exception 'Add and verify a mobile number in your notification settings first.';
  end if;
  update public.field_follows set email = coalesce(p_email, email), sms = coalesce(p_sms, sms) where user_id = me and field_id = p_field;
  if not found then raise exception 'Follow the field first.'; end if;
end $$;

create or replace function public.field_follow_counts(p_fields uuid[]) returns table (field_id uuid, followers integer)
language sql stable security definer set search_path = '' as $$
  select ff.field_id, count(*)::integer from public.field_follows ff
  where ff.field_id = any(p_fields[1:500]) group by ff.field_id
$$;

-- The accounts a field's feed is read from. Problems are shown only to the people who can fix them.
create or replace function public.field_sources_of(p_field uuid)
returns table (id uuid, kind text, handle text, active boolean, last_ok_at timestamptz, last_error text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select s.id, s.kind, s.handle, s.active, s.last_ok_at,
    case when notify.can_manage_field(p_field) then s.last_error end, s.created_at
  from public.field_sources s
  where s.field_id = p_field
    and exists (select 1 from public.fields f where f.id = p_field and (f.published or notify.can_manage_field(p_field)))
  order by s.created_at
$$;

create or replace function public.field_source_add(p_field uuid, p_kind text, p_input text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); chk jsonb; new_id uuid;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  perform public.assert_verified();
  if not public.mfa_ok() then raise exception 'Finish two-factor sign-in first.'; end if;
  if not notify.can_manage_field(p_field) then raise exception 'Only the field''s owner or an admin can add its accounts.'; end if;
  if (select count(*) from public.field_sources where field_id = p_field) >= 8 then raise exception 'A field can have up to 8 accounts.'; end if;
  chk := notify.source_check(p_kind, p_input);
  if exists (select 1 from public.field_sources where field_id = p_field and kind = p_kind and target = chk ->> 'target') then
    raise exception 'That account is already added.';
  end if;
  insert into public.field_sources (field_id, kind, handle, target, added_by)
  values (p_field, p_kind, chk ->> 'handle', chk ->> 'target', me) returning id into new_id;
  return new_id;
end $$;

create or replace function public.field_source_remove(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fid uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  select field_id into fid from public.field_sources where id = p_id;
  if fid is null or not notify.can_manage_field(fid) then raise exception 'That account doesn''t exist or isn''t yours to remove.'; end if;
  delete from public.field_sources where id = p_id;
end $$;

-- Read an account again now (after fixing a problem). At most once every 5 minutes.
create or replace function public.field_source_check_now(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.field_sources;
begin
  select * into s from public.field_sources where id = p_id;
  if not found or not notify.can_manage_field(s.field_id) then raise exception 'That account doesn''t exist or isn''t yours.'; end if;
  if s.checked_at > now() - interval '5 minutes' then raise exception 'It was just checked. Try again in a few minutes.'; end if;
  update public.field_sources set next_check_at = now(), active = true where id = p_id;
end $$;

-- An announcement from the owner (or an admin). Followers hear about it; so do the field's own connected accounts.
create or replace function public.field_announce(p_field uuid, p_title text, p_body text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); new_id uuid; t text := btrim(coalesce(p_title, '')); b text := btrim(coalesce(p_body, ''));
begin
  if me is null then raise exception 'Sign in first.'; end if;
  perform public.assert_verified();
  if not public.mfa_ok() then raise exception 'Finish two-factor sign-in first.'; end if;
  if not notify.can_manage_field(p_field) then raise exception 'Only the field''s owner or an admin can post announcements.'; end if;
  if not exists (select 1 from public.fields f where f.id = p_field and f.published) then raise exception 'Publish the field first.'; end if;
  if char_length(b) < 5 then raise exception 'Write a little more (at least 5 characters).'; end if;
  if char_length(b) > 2000 or char_length(t) > 120 then raise exception 'Keep the title under 120 characters and the text under 2000.'; end if;
  if (select count(*) from public.field_posts where field_id = p_field and kind = 'announcement' and created_at > now() - interval '24 hours') >= 5 then
    raise exception 'You can post 5 announcements a day.';
  end if;
  insert into public.field_posts (field_id, kind, title, body, author) values (p_field, 'announcement', t, b, me) returning id into new_id;
  return new_id;
end $$;

-- Remove a post from the field's feed: announcements are deleted, posts read from accounts are hidden.
create or replace function public.field_post_remove(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fp public.field_posts;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  select * into fp from public.field_posts where id = p_id;
  if not found or not notify.can_manage_field(fp.field_id) then raise exception 'That post doesn''t exist or isn''t yours to remove.'; end if;
  update notify.outbox set status = 'cancelled', detail = 'The post was removed.', updated_at = now()
    where status = 'queued' and kind in ('field_announcement','field_post') and ref_id = p_id;
  if fp.kind = 'announcement' then delete from public.field_posts where id = p_id;
  else update public.field_posts set hidden = true where id = p_id; end if;
end $$;

-- Permissions for everything above (Supabase opens new public functions to everyone by default).
do $$ declare f text; begin
  foreach f in array array['field_follow(uuid,boolean)','field_follow_prefs(uuid,boolean,boolean)','field_source_add(uuid,text,text)',
    'field_source_remove(uuid)','field_source_check_now(uuid)','field_announce(uuid,text,text)','field_post_remove(uuid)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
  foreach f in array array['field_follow_counts(uuid[])','field_sources_of(uuid)'] loop
    execute format('revoke execute on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated, service_role', f);
  end loop;
end $$;

-- ===== Queueing for followers =====
-- Queue an update about a field for one follower, on the channels they chose for that field.
-- Texts: only new events, announcements and cancellations, and at most 3 field texts a day per person.
create or replace function notify.to_follower(p_user uuid, p_field uuid, p_kind text, p_ref uuid, p_key text, p_payload jsonb, p_at timestamptz)
returns integer language plpgsql security definer set search_path = '' as $$
declare ff public.field_follows; p notify.prefs; n integer := 0; pl jsonb := coalesce(p_payload, '{}'::jsonb) || jsonb_build_object('field_id', p_field);
begin
  select * into ff from public.field_follows where user_id = p_user and field_id = p_field;
  if not found then return 0; end if;
  select * into p from notify.prefs where user_id = p_user;
  if not found then return 0; end if;
  if ff.email and p.email_ok and p.email_suppressed_at is null then
    if notify.enqueue(p_user, 'email', p_kind, p_ref, p_kind || ':email:' || p_user || ':' || p_key, pl, p_at) is not null then n := n + 1; end if;
  end if;
  if ff.sms and p.sms_phone is not null and p_kind in ('field_event','field_announcement','field_event_cancelled')
     and (select count(*) from notify.outbox o where o.user_id = p_user and o.channel = 'sms' and o.kind like 'field\_%' and o.created_at > now() - interval '1 day') < 3 then
    if notify.enqueue(p_user, 'sms', p_kind, p_ref, p_kind || ':sms:' || p_user || ':' || p_key, pl, p_at) is not null then n := n + 1; end if;
  end if;
  -- Someone told about a new event here doesn't need it again in their "events near you" email.
  if n > 0 and p_kind = 'field_event' then
    insert into public.alerts_sent (user_id, event_id) values (p_user, p_ref) on conflict do nothing;
  end if;
  return n;
end $$;

-- New posts: announcements go to followers now (fetched posts wait for the daily email); both go to connected accounts.
create or replace function notify.on_field_post() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  begin
    if new.quiet or new.hidden then return null; end if;
    if new.kind = 'announcement' then
      for r in select ff.user_id from public.field_follows ff where ff.field_id = new.field_id and ff.user_id is distinct from new.author loop
        perform notify.to_follower(r.user_id, new.field_id, 'field_announcement', new.id, new.id::text, '{}'::jsonb, now());
      end loop;
    end if;
    for r in
      select st.id, st.owner from notify.social_targets st
      where st.active and (
        (st.scope = 'follows' and exists (select 1 from public.field_follows ff where ff.user_id = st.owner and ff.field_id = new.field_id))
        or (new.kind = 'announcement' and st.scope = 'field' and st.field_id = new.field_id))
    loop
      insert into notify.outbox (user_id, channel, kind, ref_id, target_id, dedupe_key, not_before)
      values (r.owner, 'social', 'field_post', new.id, r.id, 'social:fpost:' || r.id || ':' || new.id, now())
      on conflict (dedupe_key) do nothing;
    end loop;
  exception when others then
    raise warning 'notify.on_field_post failed: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists notify_out on public.field_posts;
create trigger notify_out after insert on public.field_posts for each row execute function notify.on_field_post();

-- A new event at a followed field (sent after the same short delay as social posts, so quick fixes go out first).
create or replace function notify.on_event_follow() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record; c notify.config;
begin
  begin
    if new.cancelled or new.field_id is null or new.starts_at <= now() then return null; end if;
    select * into c from notify.config;
    for r in select ff.user_id from public.field_follows ff where ff.field_id = new.field_id and ff.user_id <> new.host loop
      perform notify.to_follower(r.user_id, new.field_id, 'field_event', new.id, new.id::text, '{}'::jsonb, now() + make_interval(mins => c.social_delay_min));
    end loop;
  exception when others then
    raise warning 'notify.on_event_follow failed: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists notify_follow on public.events;
create trigger notify_follow after insert on public.events for each row execute function notify.on_event_follow();

-- Event changes and cancellations (replaces 0017's version): registrants as before, plus followers who were told
-- about the event and aren't registered.
create or replace function notify.on_event_update() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record; prev jsonb; stamp text := gen_random_uuid()::text;
begin
  begin
    if new.cancelled and not old.cancelled then
      update notify.outbox set status = 'cancelled', detail = 'The event was cancelled.', updated_at = now()
        where ref_id = new.id and status = 'queued'
          and kind in ('registered','waitlisted','promoted','reminder','soon','changed','reopened','host_registration','field_event','field_event_changed');
      for r in select user_id from public.registrations where event_id = new.id and user_id <> new.host loop
        perform notify.to_user(r.user_id, 'cancelled', new.id, new.id || ':' || stamp, '{}'::jsonb, now());
      end loop;
      if new.field_id is not null then
        for r in select distinct o.user_id from notify.outbox o
                 where o.ref_id = new.id and o.kind = 'field_event' and o.status in ('sent','delivered') and o.user_id <> new.host
                   and not exists (select 1 from public.registrations g where g.event_id = new.id and g.user_id = o.user_id) loop
          perform notify.to_follower(r.user_id, new.field_id, 'field_event_cancelled', new.id, new.id || ':' || stamp, '{}'::jsonb, now());
        end loop;
      end if;
    elsif old.cancelled and not new.cancelled then
      update notify.outbox set status = 'cancelled', detail = 'The event was reopened.', updated_at = now()
        where ref_id = new.id and status = 'queued' and kind in ('cancelled','field_event_cancelled');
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
      if new.field_id is not null then
        for r in select distinct o.user_id from notify.outbox o
                 where o.ref_id = new.id and o.kind = 'field_event' and o.status in ('sent','delivered') and o.user_id <> new.host
                   and not exists (select 1 from public.registrations g where g.event_id = new.id and g.user_id = o.user_id) loop
          select payload -> 'before' into prev from notify.outbox
            where ref_id = new.id and user_id = r.user_id and kind = 'field_event_changed' and status = 'queued' order by id limit 1;
          update notify.outbox set status = 'cancelled', detail = 'Replaced by a later change.', updated_at = now()
            where ref_id = new.id and user_id = r.user_id and kind = 'field_event_changed' and status = 'queued';
          perform notify.to_follower(r.user_id, new.field_id, 'field_event_changed', new.id, new.id || ':' || stamp,
            jsonb_build_object('before', coalesce(prev, jsonb_build_object('starts_at', old.starts_at, 'ends_at', old.ends_at, 'venue', old.venue, 'city', old.city))),
            now() + interval '5 minutes');
        end loop;
      end if;
    end if;
  exception when others then
    raise warning 'notify.on_event_update failed: %', sqlerrm;
  end;
  return null;
end $$;

-- ===== Which setting covers which kind (replaces 0017's versions) =====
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
    -- Followed fields: each follow has its own email and text switches, checked in notify.prepare().
    when k in ('field_event','field_announcement','field_event_cancelled') then ch in ('email','sms')
    when k in ('field_event_changed','field_digest') then ch = 'email'
    else false end, false)
$$;

create or replace function notify.category(k text) returns text
language sql immutable set search_path = '' as $$
  select case
    when k in ('registered','waitlisted','promoted','reminder','soon') then 'remind'
    when k in ('cancelled','changed','reopened') then 'updates'
    when k = 'nearby' then 'nearby'
    when k = 'dm' then 'dm'
    when k = 'host_registration' then 'host'
    when k in ('field_event','field_event_changed','field_event_cancelled','field_announcement','field_digest') then 'fields'
    else 'all' end
$$;

-- Unsubscribe links (replaces 0017's version): adds "fields", which turns off email for every field followed.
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
  if sc not in ('nearby','remind','updates','dm','host','fields','all') or notify.unsub_token(uid, sc) <> p_token then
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
  if sc in ('fields','all') then
    update public.field_follows set email = false where user_id = uid;
  end if;
  update notify.outbox set status = 'cancelled', detail = 'Unsubscribed.', updated_at = now()
    where user_id = uid and channel = 'email' and status = 'queued' and kind not in ('test')
      and (sc = 'all' or notify.category(kind) = sc);
  return jsonb_build_object('ok', true, 'scope', sc);
end $$;
revoke execute on function public.unsubscribe(text) from public;
grant execute on function public.unsubscribe(text) to anon, authenticated, service_role;

-- ===== Building one message (replaces 0017's version) =====
create or replace function notify.prepare(o notify.outbox) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  c notify.config; p notify.prefs; ev public.events; reg public.registrations; ff public.field_follows; fp public.field_posts;
  v_to text; e jsonb; evs jsonb; posts jsonb; extra jsonb := '{}'::jsonb; nxt timestamptz; cat text; who uuid; fid uuid;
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

  -- Updates about one followed field: the person must still follow it, with this channel switched on.
  if o.kind in ('field_event','field_event_changed','field_event_cancelled','field_announcement') then
    fid := (o.payload ->> 'field_id')::uuid;
    select * into ff from public.field_follows where user_id = o.user_id and field_id = fid;
    if not found then return notify.skip('No longer following this field.'); end if;
    if (o.channel = 'email' and not ff.email) or (o.channel = 'sms' and not ff.sms) then return notify.skip('Turned off for this field.'); end if;
    extra := extra || jsonb_build_object('field', (select jsonb_build_object('id', f.id, 'name', f.name) from public.fields f where f.id = fid));
  end if;

  if o.kind in ('registered','waitlisted','promoted','reminder','soon','changed','cancelled','reopened','host_registration',
                'field_event','field_event_changed','field_event_cancelled') then
    select * into ev from public.events where id = o.ref_id;
    if not found then return notify.skip('The event was deleted.'); end if;
    if o.kind in ('cancelled','field_event_cancelled') then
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
    if o.kind in ('field_event','field_event_changed','field_event_cancelled') then
      if ev.host = o.user_id then return notify.skip('You host this event.'); end if;
      if reg.user_id is not null then return notify.skip('Registered, so the regular event updates cover it.'); end if;
    end if;
    if o.kind in ('reminder','soon') and (o.payload ->> 'at')::bigint is distinct from notify.epoch(ev.starts_at) then
      return notify.skip('The start time changed.');
    end if;
    if o.kind in ('changed','field_event_changed')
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
  elsif o.kind = 'field_announcement' then
    select * into fp from public.field_posts where id = o.ref_id;
    if not found or fp.hidden then return notify.skip('The announcement was removed.'); end if;
    extra := extra || jsonb_build_object('post', notify.post_json(fp));
  elsif o.kind = 'field_digest' then
    select jsonb_agg(x.j order by x.posted_at desc) into posts from (
      select notify.post_json(fp2) || jsonb_build_object('field_name', f.name) as j, fp2.posted_at
      from public.field_posts fp2
      join public.fields f on f.id = fp2.field_id
      join public.field_follows ff2 on ff2.field_id = fp2.field_id and ff2.user_id = o.user_id and ff2.email
      where fp2.id in (select (jsonb_array_elements_text(o.payload -> 'posts'))::uuid) and not fp2.hidden) x;
    if posts is null then return notify.skip('Nothing left to send.'); end if;
    extra := extra || jsonb_build_object('posts', posts);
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

-- ===== Social posting (replaces 0018's versions) =====
create or replace function public.social_target_save(p_id uuid, p_kind text, p_scope text, p_field uuid, p_label text, p_config jsonb, p_active boolean)
returns uuid language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); t notify.social_targets; chk jsonb; sid uuid; new_id uuid;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  perform public.assert_verified();
  if not public.mfa_ok() then raise exception 'Finish two-factor sign-in first.'; end if;
  if p_scope not in ('site','field','host','follows') then raise exception 'Choose which events to post.'; end if;
  if p_scope = 'site' and not exists (select 1 from public.admins a where a.user_id = me) then raise exception 'Only admins can post every event.'; end if;
  if p_scope = 'field' and not exists (select 1 from public.fields f where f.id = p_field and f.owner = me) then raise exception 'You can only post events for fields you own.'; end if;
  if p_scope <> 'field' then p_field := null; end if;
  if p_id is null then
    if (select count(*) from notify.social_targets where owner = me) >= 10 then raise exception 'You can connect up to 10 accounts.'; end if;
    chk := notify.social_check(p_kind, coalesce(p_config, '{}'::jsonb));
    new_id := gen_random_uuid();
    sid := vault.create_secret((chk -> 'config')::text, 'social_target_' || new_id, 'Social posting credentials');
    insert into notify.social_targets (id, owner, scope, field_id, kind, label, secret_id, hint, active)
    values (new_id, me, p_scope, p_field, p_kind, left(btrim(coalesce(p_label, '')), 60), sid, chk ->> 'hint', coalesce(p_active, true));
    return new_id;
  end if;
  select * into t from notify.social_targets where id = p_id and owner = me for update;
  if not found then raise exception 'That connection doesn''t exist or isn''t yours.'; end if;
  if p_kind is distinct from t.kind and (p_config is null or p_config = '{}'::jsonb) then raise exception 'Enter the new account''s details.'; end if;
  if p_config is not null and p_config <> '{}'::jsonb then
    chk := notify.social_check(p_kind, p_config);
    perform vault.update_secret(t.secret_id, (chk -> 'config')::text);
    update notify.social_targets set kind = p_kind, hint = chk ->> 'hint', fail_count = 0, last_error = null where id = t.id;
  end if;
  update notify.social_targets set scope = p_scope, field_id = p_field, label = left(btrim(coalesce(p_label, '')), 60),
    active = coalesce(p_active, active), fail_count = case when coalesce(p_active, active) and not active then 0 else fail_count end,
    updated_at = now() where id = t.id;
  return t.id;
end $$;
revoke execute on function public.social_target_save(uuid,text,text,uuid,text,jsonb,boolean) from public, anon;
grant execute on function public.social_target_save(uuid,text,text,uuid,text,jsonb,boolean) to authenticated;

create or replace function notify.on_event_social() returns trigger
language plpgsql security definer set search_path = '' as $$
declare t record; c notify.config;
begin
  begin
    select * into c from notify.config;
    if tg_op = 'INSERT' then
      if not new.cancelled then
        for t in
          select st.id, st.owner from notify.social_targets st
          where st.active and (st.scope = 'site' or (st.scope = 'host' and st.owner = new.host)
            or (st.scope = 'field' and st.field_id = new.field_id and exists (select 1 from public.fields f where f.id = st.field_id and f.owner = st.owner))
            or (st.scope = 'follows' and new.field_id is not null
                and exists (select 1 from public.field_follows ff where ff.user_id = st.owner and ff.field_id = new.field_id)))
        loop
          insert into notify.outbox (user_id, channel, kind, ref_id, target_id, dedupe_key, not_before)
          values (t.owner, 'social', 'new_event', new.id, t.id, 'social:new:' || t.id || ':' || new.id, now() + make_interval(mins => c.social_delay_min))
          on conflict (dedupe_key) do nothing;
        end loop;
      end if;
    elsif new.cancelled and not old.cancelled then
      update notify.outbox set status = 'cancelled', detail = 'The event was cancelled before it was posted.', updated_at = now()
        where channel = 'social' and ref_id = new.id and kind = 'new_event' and status = 'queued';
      for t in
        select distinct o.target_id, o.user_id from notify.outbox o
        where o.channel = 'social' and o.ref_id = new.id and o.kind = 'new_event' and o.status in ('sending','sent','delivered')
      loop
        insert into notify.outbox (user_id, channel, kind, ref_id, target_id, dedupe_key, not_before)
        values (t.user_id, 'social', 'cancelled_event', new.id, t.target_id, 'social:cancel:' || t.target_id || ':' || new.id, now())
        on conflict (dedupe_key) do nothing;
      end loop;
    end if;
  exception when others then
    raise warning 'notify.on_event_social failed: %', sqlerrm;
  end;
  return null;
end $$;

create or replace function notify.prepare_social(o notify.outbox, c notify.config) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t notify.social_targets; ev public.events; fp public.field_posts; cfg jsonb; st text; fid uuid; extra jsonb := '{}'::jsonb;
begin
  if c.social_mode = 'off' then return notify.skip('Social posting is turned off for this site.'); end if;
  select * into t from notify.social_targets where id = o.target_id;
  if not found then return notify.skip('The account was disconnected.'); end if;
  if not t.active then return notify.skip('The connection is paused.'); end if;
  if o.kind = 'field_post' then
    select * into fp from public.field_posts where id = o.ref_id;
    if not found or fp.hidden then return notify.skip('The post was removed.'); end if;
    fid := fp.field_id;
    extra := jsonb_build_object('post', notify.post_json(fp),
      'field', (select jsonb_build_object('id', f.id, 'name', f.name) from public.fields f where f.id = fp.field_id));
  elsif o.kind <> 'social_test' then
    select * into ev from public.events where id = o.ref_id;
    if not found then return notify.skip('The event was deleted.'); end if;
    fid := ev.field_id;
    if o.kind = 'new_event' then
      if ev.cancelled then return notify.skip('The event was cancelled.'); end if;
      if ev.starts_at < now() then return notify.skip('The event has started.'); end if;
    elsif o.kind = 'cancelled_event' then
      if not ev.cancelled then return notify.skip('The event was reopened.'); end if;
      -- The original post may still be going out; only follow up on a post that was actually made.
      select status into st from notify.outbox
        where channel = 'social' and kind = 'new_event' and ref_id = o.ref_id and target_id = o.target_id order by id desc limit 1;
      if st = 'sending' then
        return jsonb_build_object('defer', now() + interval '2 minutes', 'why', 'Waiting for the original post to finish.');
      elsif st is distinct from 'sent' and st is distinct from 'delivered' then
        return notify.skip('The event was never posted there.');
      end if;
    end if;
  end if;
  if o.kind <> 'social_test' then
    if t.scope = 'field' and not exists (select 1 from public.fields f where f.id = t.field_id and f.owner = t.owner) then
      return notify.skip('The owner no longer manages that field.');
    end if;
    if t.scope = 'site' and not exists (select 1 from public.admins a where a.user_id = t.owner) then
      return notify.skip('The account was added by someone who is no longer an admin.');
    end if;
    if t.scope = 'follows' and not exists (select 1 from public.field_follows ff where ff.user_id = t.owner and ff.field_id = fid) then
      return notify.skip('No longer following that field.');
    end if;
  end if;
  select decrypted_secret::jsonb into cfg from vault.decrypted_secrets where id = t.secret_id;
  if cfg is null then return notify.skip('The saved credentials are missing. Connect the account again.'); end if;
  return jsonb_build_object(
    'id', o.id, 'channel', 'social', 'kind', o.kind, 'attempt', o.attempts, 'created_at', o.created_at, 'to', t.kind,
    'user', jsonb_build_object('id', o.user_id, 'name', '', 'tz', c.site_tz),
    'event', case when ev.id is not null then notify.event_json(ev) end, 'events', null, 'payload', o.payload || extra,
    'target', jsonb_build_object('id', t.id, 'kind', t.kind, 'label', t.label, 'config', cfg),
    'unsub', null, 'cfg', notify.cfg_json(c));
end $$;

-- ===== Site status (replaces 0017's version): adds whether X can be read =====
create or replace function public.notify_site_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'email', coalesce((select ready from notify.health where channel = 'email'), false) and (select email_mode <> 'off' from notify.config),
    'sms', coalesce((select ready from notify.health where channel = 'sms'), false) and (select sms_mode <> 'off' from notify.config),
    'social', coalesce((select ready from notify.health where channel = 'social'), false) and (select social_mode <> 'off' from notify.config),
    'x', coalesce((select ready from notify.health where channel = 'x'), false),
    'checked_at', (select max(checked_at) from notify.health))
$$;
revoke execute on function public.notify_site_status() from public;
grant execute on function public.notify_site_status() to anon, authenticated, service_role;

-- ===== Reading accounts (service role only) =====
-- Hands out accounts that are due, and leases them for 10 minutes so two runs don't read the same one.
create or replace function public.notif_feed_claim(p_limit integer default 10) returns setof jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.field_sources; app text;
begin
  select app_url into app from notify.config;
  for s in
    update public.field_sources x set next_check_at = now() + interval '10 minutes', checked_at = now()
    where x.id in (select y.id from public.field_sources y where y.active and y.next_check_at <= now()
                   order by y.next_check_at limit least(greatest(coalesce(p_limit, 10), 1), 50) for update skip locked)
    returning x.*
  loop
    return next jsonb_build_object('id', s.id, 'kind', s.kind, 'target', s.target, 'resolved', s.resolved, 'etag', s.etag,
      'last_modified', s.last_modified, 'cursor', s.cursor, 'primed', s.primed, 'field_id', s.field_id, 'app_url', app);
  end loop;
end $$;

-- Stores what one read found. p_posts: [{id, url, title, body, posted_at}]. The first read of an account and
-- anything older than 3 days go in quietly (shown in the feed, sent to no one).
create or replace function public.notif_feed_done(p_source uuid, p_ok boolean, p_detail text, p_resolved text, p_etag text,
  p_last_modified text, p_cursor text, p_posts jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.field_sources; c notify.config; x jsonb; n integer := 0; v_id text; v_url text; v_at timestamptz; v_title text; v_body text; mins integer;
begin
  select * into s from public.field_sources where id = p_source for update;
  if not found then return jsonb_build_object('found', false); end if;
  select * into c from notify.config;
  if p_ok then
    for x in select value from jsonb_array_elements(case when jsonb_typeof(p_posts) = 'array' then p_posts else '[]'::jsonb end) limit 40 loop
      v_id := left(nullif(btrim(coalesce(x ->> 'id', '')), ''), 300);
      continue when v_id is null;
      v_url := case when x ->> 'url' ~ '^https?://[^\s]+$' and length(x ->> 'url') <= 500 then x ->> 'url' end;
      begin
        v_at := least(coalesce((x ->> 'posted_at')::timestamptz, now()), now());
      exception when others then
        v_at := now();
      end;
      v_title := left(btrim(coalesce(x ->> 'title', '')), 200);
      v_body := left(btrim(coalesce(x ->> 'body', '')), 2000);
      continue when v_title = '' and v_body = '';
      insert into public.field_posts (field_id, source_id, kind, external_id, url, title, body, posted_at, quiet)
      values (s.field_id, s.id, s.kind, v_id, v_url, v_title, v_body, v_at, not s.primed or v_at < now() - interval '3 days')
      on conflict (source_id, external_id) do nothing;
      if found then n := n + 1; end if;
    end loop;
    mins := case when s.kind = 'x' then c.x_poll_min else c.feed_poll_min end;
    update public.field_sources set primed = true, last_ok_at = now(), last_error = null, fail_count = 0,
      resolved = coalesce(left(p_resolved, 500), resolved), etag = coalesce(left(p_etag, 300), etag),
      last_modified = coalesce(left(p_last_modified, 100), last_modified), cursor = coalesce(left(p_cursor, 100), cursor),
      next_check_at = now() + make_interval(mins => mins)
      where id = s.id;
  else
    update public.field_sources set fail_count = fail_count + 1, last_error = left(coalesce(nullif(p_detail, ''), 'Could not read it.'), 300),
      resolved = coalesce(left(p_resolved, 500), resolved),
      next_check_at = now() + least(make_interval(mins => c.feed_poll_min * (2 ^ least(s.fail_count, 5))::integer), interval '12 hours')
      where id = s.id;
  end if;
  return jsonb_build_object('found', true, 'inserted', n);
end $$;

do $$ declare f text; begin
  foreach f in array array['notif_feed_claim(integer)','notif_feed_done(uuid,boolean,text,text,text,text,text,jsonb)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ===== The scheduler (replaces 0017's version): adds the followed-fields digest and reading accounts =====
create or replace function notify.tick() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c notify.config; r record; n_rem int := 0; n_soon int := 0; n_near int := 0; n_fd int := 0; ids uuid[]; slot timestamptz;
  called boolean := false; feeds boolean := false;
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

  -- 4. Daily email of what followed fields posted on their social accounts, at the same hour.
  for r in
    select p.user_id, p.tz from notify.prefs p
    where p.email_ok and p.email_suppressed_at is null
      and extract(hour from (now() at time zone p.tz))::int = c.digest_hour
      and exists (select 1 from public.field_follows ff where ff.user_id = p.user_id and ff.email)
      and not exists (select 1 from notify.outbox o where o.user_id = p.user_id and o.kind = 'field_digest' and o.created_at > now() - interval '20 hours')
  loop
    select array_agg(x.id order by x.posted_at desc) into ids from (
      select fp.id, fp.posted_at from public.field_posts fp
      join public.field_follows ff on ff.field_id = fp.field_id and ff.user_id = r.user_id and ff.email
      where fp.kind <> 'announcement' and not fp.quiet and not fp.hidden
        and not exists (select 1 from public.fields f where f.id = fp.field_id and f.owner = r.user_id)   -- not your own field's posts
        and fp.created_at > greatest(now() - interval '2 days', ff.created_at,
              coalesce((select max(o.created_at) from notify.outbox o where o.user_id = r.user_id and o.kind = 'field_digest'), '-infinity'::timestamptz))
      order by fp.posted_at desc limit 20) x;
    if ids is not null then
      if notify.enqueue(r.user_id, 'email', 'field_digest', null, 'field_digest:email:' || r.user_id || ':' || to_char(now() at time zone r.tz, 'YYYY-MM-DD'),
           jsonb_build_object('posts', to_jsonb(ids)), now()) is not null then
        n_fd := n_fd + 1;
      end if;
    end if;
  end loop;

  -- 5. Housekeeping, once an hour.
  if extract(minute from now())::int = 7 then
    delete from notify.outbox where created_at < now() - interval '90 days' and status in ('sent','delivered','failed','skipped','cancelled');
    delete from notify.sink where created_at < now() - interval '3 days';
    delete from public.field_posts where kind <> 'announcement' and posted_at < now() - interval '180 days';
  end if;

  -- 6. Wake the sender when something is due (and every 10 minutes, so the app knows whether providers are set up).
  if exists (select 1 from notify.outbox where status = 'queued' and not_before <= now()) or extract(minute from now())::int % 10 = 0 then
    perform net.http_post(
      url := c.functions_url || '/notify/dispatch',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', notify.secret('notify_cron_secret')),
      timeout_milliseconds := 10000);
    called := true;
  end if;

  -- 7. Read the fields' accounts that are due.
  if exists (select 1 from public.field_sources s where s.active and s.next_check_at <= now()) then
    perform net.http_post(
      url := c.functions_url || '/notify/feeds',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', notify.secret('notify_cron_secret')),
      timeout_milliseconds := 10000);
    feeds := true;
  end if;
  return jsonb_build_object('reminders', n_rem, 'texts', n_soon, 'digests', n_near, 'field_digests', n_fd, 'dispatched', called, 'feeds', feeds);
end $$;
revoke execute on function notify.tick() from public;
