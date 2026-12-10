-- 0021 The hub's own accounts, and news shared by members.
--
-- Central accounts
--   Admins connect the hub's own accounts ("site" connections) and choose what each one posts:
--   new events, field announcements, and field news (posts read from fields' accounts and news shared by members).
--   New kinds of connection: a Facebook Page, an Instagram professional account, Threads, and X.
--   Any member can use the new kinds for their own connections too (events they host, their field, fields they follow).
--
-- Shared news
--   Facebook and Instagram can't be read automatically, so members share them by hand: paste the link to a post about
--   a field and say in a line or two what it's about. The field's owner approves it (an admin, for listings nobody has
--   claimed). Once approved it shows in the field's feed and goes out like any other field news. Owners' and admins'
--   own shares are approved straight away.

-- ===== Connections =====
alter table notify.social_targets drop constraint if exists social_targets_kind_check;
alter table notify.social_targets add constraint social_targets_kind_check
  check (kind in ('discord','telegram','mastodon','bluesky','webhook','facebook','instagram','threads','x'));
-- What a connection posts. Only the hub's own connections (scope 'site') can change it; the others keep what they had:
-- host = events, field = events + announcements, follows = everything about the fields followed.
alter table notify.social_targets add column if not exists relay text[] not null default '{events}';
alter table notify.social_targets drop constraint if exists social_targets_relay_check;
alter table notify.social_targets add constraint social_targets_relay_check
  check (relay <@ array['events','announcements','news']::text[] and cardinality(relay) between 1 and 3);

-- Checks a connection's settings (replaces 0018's version): adds Facebook Pages, Instagram, Threads and X.
create or replace function notify.social_check(p_kind text, p jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare v text; w text; host text; a text; b text;
begin
  if p_kind = 'discord' then
    v := btrim(coalesce(p ->> 'webhook_url', ''));
    if v !~ '^https://(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)/api/webhooks/[0-9]{5,25}/[A-Za-z0-9_-]{20,100}$' then
      raise exception 'That isn''t a Discord webhook URL. In Discord: Channel settings, Integrations, Webhooks, Copy Webhook URL.';
    end if;
    return jsonb_build_object('config', jsonb_build_object('webhook_url', v), 'hint', 'Webhook ending ' || right(v, 4));
  elsif p_kind = 'telegram' then
    v := btrim(coalesce(p ->> 'bot_token', '')); w := btrim(coalesce(p ->> 'chat_id', ''));
    if v !~ '^[0-9]{5,15}:[A-Za-z0-9_-]{30,60}$' then raise exception 'That isn''t a Telegram bot token. @BotFather gives you one when you create a bot.'; end if;
    if w !~ '^(@[A-Za-z][A-Za-z0-9_]{4,31}|-?[0-9]{5,20})$' then raise exception 'Enter the channel''s @name or the chat''s number ID.'; end if;
    return jsonb_build_object('config', jsonb_build_object('bot_token', v, 'chat_id', w), 'hint', 'Chat ' || w);
  elsif p_kind = 'mastodon' then
    v := lower(btrim(coalesce(p ->> 'instance', ''))); w := btrim(coalesce(p ->> 'token', ''));
    v := regexp_replace(regexp_replace(v, '^https?://', ''), '/+$', '');
    if v !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$' then raise exception 'Enter your Mastodon server, like mastodon.social.'; end if;
    if w !~ '^[A-Za-z0-9_-]{20,200}$' then raise exception 'Paste the access token from Preferences, Development, your application.'; end if;
    return jsonb_build_object('config', jsonb_build_object('instance', 'https://' || v, 'token', w), 'hint', v);
  elsif p_kind = 'bluesky' then
    v := lower(btrim(coalesce(p ->> 'handle', ''))); w := lower(btrim(coalesce(p ->> 'app_password', '')));
    v := regexp_replace(v, '^@', '');
    host := lower(btrim(coalesce(nullif(p ->> 'pds', ''), 'bsky.social')));
    host := regexp_replace(regexp_replace(host, '^https?://', ''), '/+$', '');
    if v !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' then raise exception 'Enter your Bluesky handle, like yourname.bsky.social.'; end if;
    if w !~ '^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$' then raise exception 'Use an app password (Settings, Privacy and security, App passwords), not your account password.'; end if;
    if host !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$' then raise exception 'Enter the server name, or leave it blank for bsky.social.'; end if;
    return jsonb_build_object('config', jsonb_build_object('handle', v, 'app_password', w, 'pds', 'https://' || host), 'hint', '@' || v);
  elsif p_kind = 'webhook' then
    v := btrim(coalesce(p ->> 'url', '')); w := coalesce(p ->> 'secret', '');
    host := lower(substring(v from '^https://([^/?#:]+)(?:[/?#]|$)'));
    if host is null or v ~ '\s' or length(v) > 500 then raise exception 'Enter an https:// address.'; end if;
    if host !~ '\.[a-z]{2,24}$' or host ~ '(^|\.)(localhost|local|internal)$' then raise exception 'Use a public address, not an IP address or a local name.'; end if;
    if length(w) < 16 or length(w) > 200 then raise exception 'Choose a secret of at least 16 characters. It signs each request so the receiver can check it came from here.'; end if;
    return jsonb_build_object('config', jsonb_build_object('url', v, 'secret', w), 'hint', host);
  elsif p_kind = 'facebook' then
    v := btrim(coalesce(p ->> 'page_id', '')); w := btrim(coalesce(p ->> 'token', ''));
    if v !~ '^[0-9]{5,25}$' then raise exception 'Enter the Page ID: a number, shown on the Page under About, Page transparency.'; end if;
    if (w !~ '^[A-Za-z0-9_-]{40,}$' or length(w) > 600) then raise exception 'Paste the Page access token (it usually starts with EAA).'; end if;
    return jsonb_build_object('config', jsonb_build_object('page_id', v, 'token', w), 'hint', 'Page ' || v);
  elsif p_kind = 'instagram' then
    v := btrim(coalesce(p ->> 'ig_user_id', '')); w := btrim(coalesce(p ->> 'token', '')); a := btrim(coalesce(p ->> 'image_url', ''));
    if v !~ '^[0-9]{5,25}$' then raise exception 'Enter the Instagram account ID (a number, from the Graph API Explorer: me/accounts?fields=instagram_business_account).'; end if;
    if (w !~ '^[A-Za-z0-9_-]{40,}$' or length(w) > 600) then raise exception 'Paste the access token of the Facebook Page connected to the Instagram account.'; end if;
    if a <> '' and (a !~* '^https://[^\s]+\.jpe?g(\?[^\s]*)?$' or length(a) > 500) then
      raise exception 'The picture must be a JPEG at a public https:// address, or leave it blank for the hub''s standard picture.';
    end if;
    return jsonb_build_object('config', jsonb_build_object('ig_user_id', v, 'token', w, 'image_url', nullif(a, '')), 'hint', 'Instagram account ' || v);
  elsif p_kind = 'threads' then
    v := btrim(coalesce(p ->> 'user_id', '')); w := btrim(coalesce(p ->> 'token', ''));
    if v !~ '^[0-9]{5,25}$' then raise exception 'Enter the Threads user ID (a number; GET graph.threads.net/v1.0/me shows it).'; end if;
    if (w !~ '^[A-Za-z0-9_-]{40,}$' or length(w) > 600) then raise exception 'Paste the long-lived Threads access token (it usually starts with TH).'; end if;
    return jsonb_build_object('config', jsonb_build_object('user_id', v, 'token', w), 'hint', 'Threads user ' || v);
  elsif p_kind = 'x' then
    v := btrim(coalesce(p ->> 'api_key', '')); w := btrim(coalesce(p ->> 'api_secret', ''));
    a := btrim(coalesce(p ->> 'access_token', '')); b := btrim(coalesce(p ->> 'access_secret', ''));
    if v !~ '^[A-Za-z0-9]{15,100}$' or w !~ '^[A-Za-z0-9]{30,100}$' then raise exception 'Paste the app''s API Key and API Key Secret (Developer Console, your app, Keys and tokens).'; end if;
    if a !~ '^[0-9]{1,25}-[A-Za-z0-9]{10,100}$' or b !~ '^[A-Za-z0-9]{30,100}$' then
      raise exception 'Paste the Access Token and Access Token Secret, generated with Read and Write permission.';
    end if;
    return jsonb_build_object('config', jsonb_build_object('api_key', v, 'api_secret', w, 'access_token', a, 'access_secret', b,
      'with_link', coalesce((p ->> 'with_link')::boolean, false)), 'hint', 'Account ' || split_part(a, '-', 1));
  end if;
  raise exception 'Choose where to post.';
end $$;

-- What the hub's own connections post. Admins only.
create or replace function public.social_target_relay(p_id uuid, p_relay text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare r text[] := array(select distinct x from unnest(coalesce(p_relay, '{}')) x where x in ('events','announcements','news') order by 1);
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  if not exists (select 1 from public.admins a where a.user_id = auth.uid()) then raise exception 'Only admins can change the hub''s accounts.'; end if;
  if cardinality(r) = 0 then raise exception 'Choose at least one thing to post, or pause the connection.'; end if;
  update notify.social_targets set relay = r, updated_at = now() where id = p_id and scope = 'site';
  if not found then raise exception 'That isn''t one of the hub''s accounts.'; end if;
end $$;
revoke execute on function public.social_target_relay(uuid, text[]) from public, anon;
grant execute on function public.social_target_relay(uuid, text[]) to authenticated;

-- The list in the app (replaces 0018's version): adds what the hub's accounts post.
drop function if exists public.social_targets_mine();
create function public.social_targets_mine()
returns table (id uuid, kind text, scope text, field_id uuid, field_name text, label text, hint text, active boolean,
  last_ok_at timestamptz, last_error text, created_at timestamptz, mine boolean, relay text[])
language sql stable security definer set search_path = '' as $$
  select t.id, t.kind, t.scope, t.field_id, (select f.name from public.fields f where f.id = t.field_id), t.label, t.hint, t.active,
    t.last_ok_at, t.last_error, t.created_at, t.owner = auth.uid(), t.relay
  from notify.social_targets t
  where auth.uid() is not null and (t.owner = auth.uid() or (t.scope = 'site' and exists (select 1 from public.admins a where a.user_id = auth.uid())))
  order by t.created_at
$$;
revoke execute on function public.social_targets_mine() from public, anon;
grant execute on function public.social_targets_mine() to authenticated;

-- ===== Shared news =====
alter table public.field_posts drop constraint if exists field_posts_kind_check;
alter table public.field_posts add constraint field_posts_kind_check
  check (kind in ('announcement','shared','youtube','bluesky','mastodon','rss','x'));
alter table public.field_posts drop constraint if exists field_posts_check;
alter table public.field_posts add constraint field_posts_check check ((kind in ('announcement','shared')) = (source_id is null));
alter table public.field_posts add column if not exists pending boolean not null default false;
create index if not exists field_posts_pending on public.field_posts (field_id) where pending;

drop policy if exists "read posts of visible fields" on public.field_posts;
create policy "read posts of visible fields" on public.field_posts for select to anon, authenticated
  using (not hidden and not pending and exists (select 1 from public.fields f where f.id = field_id));

-- Share a post about a field. Returns {id, pending}.
create or replace function public.field_share(p_field uuid, p_url text, p_text text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); u text := btrim(coalesce(p_url, '')); t text := btrim(coalesce(p_text, '')); host text; mgr boolean; new_id uuid;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  perform public.assert_verified();
  if not exists (select 1 from public.fields f where f.id = p_field and f.published) then raise exception 'That field isn''t listed.'; end if;
  if u = '' then raise exception 'Paste the link to the post.'; end if;
  if u !~* '^https?://' then u := 'https://' || u; end if;
  host := lower(substring(u from '^[Hh][Tt][Tt][Pp][Ss]?://([^/?#:]+)(?:[/?#]|$)'));
  if host is null or u ~ '\s' or length(u) > 500 or host !~ '\.[a-z]{2,24}$' or host ~ '(^|\.)(localhost|local|internal)$' then
    raise exception 'That doesn''t look like a link to a post.';
  end if;
  if char_length(t) < 5 then raise exception 'Say in a line or two what the post is about.'; end if;
  if char_length(t) > 1000 then raise exception 'Keep it under 1000 characters.'; end if;
  if exists (select 1 from public.field_posts where field_id = p_field and kind = 'shared' and url = u) then raise exception 'Someone already shared that post.'; end if;
  if (select count(*) from public.field_posts where author = me and kind = 'shared' and created_at > now() - interval '24 hours') >= 10 then
    raise exception 'You can share 10 posts a day.';
  end if;
  mgr := notify.can_manage_field(p_field) and public.mfa_ok();
  if not mgr and (select count(*) from public.field_posts where field_id = p_field and kind = 'shared' and pending) >= 50 then
    raise exception 'This field has a lot of shared news waiting for review. Try again later.';
  end if;
  -- Waiting posts are also quiet, so nothing (the daily email included) picks them up before they're approved.
  insert into public.field_posts (field_id, kind, url, body, author, pending, quiet) values (p_field, 'shared', u, t, me, not mgr, not mgr) returning id into new_id;
  return jsonb_build_object('id', new_id, 'pending', not mgr);
end $$;

-- Shared news waiting for the caller to review: their own fields, and every field for admins.
create or replace function public.field_shares_pending()
returns table (id uuid, field_id uuid, field_name text, url text, body text, shared_by text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select fp.id, fp.field_id, f.name, fp.url, fp.body, (select pr.username from public.profiles pr where pr.id = fp.author), fp.created_at
  from public.field_posts fp join public.fields f on f.id = fp.field_id
  where fp.pending and auth.uid() is not null and (f.owner = auth.uid() or public.is_admin())
  order by fp.created_at
  limit 200
$$;

-- Approve (it goes out as news now) or reject (it's deleted).
create or replace function public.field_share_review(p_id uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare fp public.field_posts;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  select * into fp from public.field_posts where id = p_id and kind = 'shared' and pending for update;
  if not found or not notify.can_manage_field(fp.field_id) then raise exception 'That shared post doesn''t exist, was already reviewed, or isn''t yours to review.'; end if;
  if p_approve then
    if not public.mfa_ok() then raise exception 'Finish two-factor sign-in first.'; end if;
    update public.field_posts set pending = false, quiet = false, created_at = now(), posted_at = now() where id = p_id;
  else
    delete from public.field_posts where id = p_id;
  end if;
end $$;

-- Removing a post (replaces 0020's version): shared news is deleted like an announcement.
create or replace function public.field_post_remove(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fp public.field_posts;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  select * into fp from public.field_posts where id = p_id;
  if not found or not notify.can_manage_field(fp.field_id) then raise exception 'That post doesn''t exist or isn''t yours to remove.'; end if;
  update notify.outbox set status = 'cancelled', detail = 'The post was removed.', updated_at = now()
    where status = 'queued' and kind in ('field_announcement','field_post') and ref_id = p_id;
  if fp.kind in ('announcement','shared') then delete from public.field_posts where id = p_id;
  else update public.field_posts set hidden = true where id = p_id; end if;
end $$;

do $$ declare f text; begin
  foreach f in array array['field_share(uuid,text,text)','field_shares_pending()','field_share_review(uuid,boolean)','field_post_remove(uuid)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- ===== Sending =====
-- New posts in a field's feed (replaces 0020's version). Runs when a post is added, and when shared news is approved.
-- Announcements go to followers now; other news waits for their daily email. Connected accounts: members' "fields I
-- follow" connections get everything, a field's own connections get its announcements, and the hub's accounts get
-- what they were set to post (at most 25 news posts a day each, so a busy day doesn't flood them).
create or replace function notify.on_field_post() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record; c notify.config;
begin
  begin
    if new.quiet or new.hidden or new.pending then return null; end if;
    if tg_op = 'UPDATE' and not old.pending then return null; end if;
    select * into c from notify.config;
    if new.kind = 'announcement' then
      for r in select ff.user_id from public.field_follows ff where ff.field_id = new.field_id and ff.user_id is distinct from new.author loop
        perform notify.to_follower(r.user_id, new.field_id, 'field_announcement', new.id, new.id::text, '{}'::jsonb, now());
      end loop;
    end if;
    for r in
      select st.id, st.owner from notify.social_targets st
      where st.active and (
        (st.scope = 'follows' and exists (select 1 from public.field_follows ff where ff.user_id = st.owner and ff.field_id = new.field_id))
        or (new.kind = 'announcement' and st.scope = 'field' and st.field_id = new.field_id)
        or (st.scope = 'site' and exists (select 1 from public.admins a where a.user_id = st.owner) and (
              (new.kind = 'announcement' and 'announcements' = any(st.relay))
              or (new.kind <> 'announcement' and 'news' = any(st.relay)
                  and (select count(*) from notify.outbox o where o.target_id = st.id and o.kind = 'field_post' and o.created_at > now() - interval '1 day') < 25))))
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
create trigger notify_out after insert or update of pending on public.field_posts for each row execute function notify.on_field_post();

-- New events (replaces 0020's version): the hub's accounts post them only if set to.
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
          where st.active and ((st.scope = 'site' and 'events' = any(st.relay)) or (st.scope = 'host' and st.owner = new.host)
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
