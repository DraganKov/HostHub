-- 0018 Social posting: announce new events (and their cancellation) on Discord, Telegram, Mastodon, Bluesky,
-- or any webhook (Zapier, Make, IFTTT and similar can pass that on to Facebook, Instagram, X or LinkedIn).
--
-- Who can connect an account:
--   host  - any verified member, for the events they host
--   field - the owner of a field listing, for events at that field
--   site  - admins, for every new event
-- Account credentials (webhook URLs, bot tokens, app passwords) are stored encrypted in Supabase Vault. Nobody can
-- read them back through the app, not even the person who added them; only the notify edge function gets them.

create table if not exists notify.social_targets (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  scope text not null check (scope in ('site','field','host')),
  field_id uuid references public.fields(id) on delete cascade,
  kind text not null check (kind in ('discord','telegram','mastodon','bluesky','webhook')),
  label text not null default '' check (char_length(label) <= 60),
  secret_id uuid not null,
  hint text not null default '',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_ok_at timestamptz,
  last_error text,
  fail_count integer not null default 0,
  check ((scope = 'field') = (field_id is not null))
);
create index if not exists social_targets_owner on notify.social_targets (owner);
alter table notify.social_targets enable row level security;

-- Deleting a target (or its owner) removes its secret from the Vault too.
create or replace function notify.social_target_gone() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from vault.secrets where id = old.secret_id;
  return old;
end $$;
drop trigger if exists social_target_gone on notify.social_targets;
create trigger social_target_gone after delete on notify.social_targets for each row execute function notify.social_target_gone();

-- Checks a connection's settings. Returns the cleaned settings and a harmless hint to show in the app.
create or replace function notify.social_check(p_kind text, p jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare v text; w text; host text;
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
  end if;
  raise exception 'Choose Discord, Telegram, Mastodon, Bluesky or Webhook.';
end $$;

-- ===== What members call =====
create or replace function public.social_targets_mine()
returns table (id uuid, kind text, scope text, field_id uuid, field_name text, label text, hint text, active boolean,
  last_ok_at timestamptz, last_error text, created_at timestamptz, mine boolean)
language sql stable security definer set search_path = '' as $$
  select t.id, t.kind, t.scope, t.field_id, (select f.name from public.fields f where f.id = t.field_id), t.label, t.hint, t.active,
    t.last_ok_at, t.last_error, t.created_at, t.owner = auth.uid()
  from notify.social_targets t
  where auth.uid() is not null and (t.owner = auth.uid() or (t.scope = 'site' and exists (select 1 from public.admins a where a.user_id = auth.uid())))
  order by t.created_at
$$;

-- Add (p_id null) or change a connection. On a change, leave p_config empty to keep the saved credentials.
create or replace function public.social_target_save(p_id uuid, p_kind text, p_scope text, p_field uuid, p_label text, p_config jsonb, p_active boolean)
returns uuid language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); t notify.social_targets; chk jsonb; sid uuid; new_id uuid;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  perform public.assert_verified();
  if not public.mfa_ok() then raise exception 'Finish two-factor sign-in first.'; end if;
  if p_scope not in ('site','field','host') then raise exception 'Choose which events to post.'; end if;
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

create or replace function public.social_target_delete(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  update notify.outbox set status = 'cancelled', detail = 'The account was disconnected.', updated_at = now()
    where target_id = p_id and status = 'queued' and exists (select 1 from notify.social_targets where id = p_id and owner = auth.uid());
  delete from notify.social_targets where id = p_id and owner = auth.uid();
  if not found then raise exception 'That connection doesn''t exist or isn''t yours.'; end if;
end $$;

-- Post a test message to one connection. At most 3 an hour.
create or replace function public.social_target_test(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare t notify.social_targets;
begin
  select * into t from notify.social_targets where id = p_id and owner = auth.uid();
  if not found then raise exception 'That connection doesn''t exist or isn''t yours.'; end if;
  if (select count(*) from notify.outbox where target_id = p_id and kind = 'social_test' and created_at > now() - interval '1 hour') >= 3 then
    raise exception 'You can send 3 test posts an hour.';
  end if;
  insert into notify.outbox (user_id, channel, kind, target_id, dedupe_key, not_before)
  values (t.owner, 'social', 'social_test', t.id, 'social:test:' || t.id || ':' || gen_random_uuid(), now());
end $$;

revoke execute on function public.social_targets_mine() from public, anon;
revoke execute on function public.social_target_save(uuid,text,text,uuid,text,jsonb,boolean) from public, anon;
revoke execute on function public.social_target_delete(uuid) from public, anon;
revoke execute on function public.social_target_test(uuid) from public, anon;
grant execute on function public.social_targets_mine() to authenticated;
grant execute on function public.social_target_save(uuid,text,text,uuid,text,jsonb,boolean) to authenticated;
grant execute on function public.social_target_delete(uuid) to authenticated;
grant execute on function public.social_target_test(uuid) to authenticated;

-- ===== Producer: new events, and cancellations of events that were already posted =====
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
            or (st.scope = 'field' and st.field_id = new.field_id and exists (select 1 from public.fields f where f.id = st.field_id and f.owner = st.owner)))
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
drop trigger if exists notify_social on public.events;
create trigger notify_social after insert or update of cancelled on public.events for each row execute function notify.on_event_social();

-- ===== Preparing a social post for the edge function (replaces the stub in 0017) =====
create or replace function notify.prepare_social(o notify.outbox, c notify.config) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t notify.social_targets; ev public.events; cfg jsonb; st text;
begin
  if c.social_mode = 'off' then return notify.skip('Social posting is turned off for this site.'); end if;
  select * into t from notify.social_targets where id = o.target_id;
  if not found then return notify.skip('The account was disconnected.'); end if;
  if not t.active then return notify.skip('The connection is paused.'); end if;
  if o.kind <> 'social_test' then
    select * into ev from public.events where id = o.ref_id;
    if not found then return notify.skip('The event was deleted.'); end if;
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
    if t.scope = 'field' and not exists (select 1 from public.fields f where f.id = t.field_id and f.owner = t.owner) then
      return notify.skip('The owner no longer manages that field.');
    end if;
    if t.scope = 'site' and not exists (select 1 from public.admins a where a.user_id = t.owner) then
      return notify.skip('The account was added by someone who is no longer an admin.');
    end if;
  end if;
  select decrypted_secret::jsonb into cfg from vault.decrypted_secrets where id = t.secret_id;
  if cfg is null then return notify.skip('The saved credentials are missing. Connect the account again.'); end if;
  return jsonb_build_object(
    'id', o.id, 'channel', 'social', 'kind', o.kind, 'attempt', o.attempts, 'created_at', o.created_at, 'to', t.kind,
    'user', jsonb_build_object('id', o.user_id, 'name', '', 'tz', c.site_tz),
    'event', case when ev.id is not null then notify.event_json(ev) end, 'events', null, 'payload', o.payload,
    'target', jsonb_build_object('id', t.id, 'kind', t.kind, 'label', t.label, 'config', cfg),
    'unsub', null, 'cfg', notify.cfg_json(c));
end $$;

-- The edge function reports each final result, so the app can show "last posted" or the last error.
-- Ten failures in a row, or a provider saying the account or webhook is gone, pauses the connection.
create or replace function public.notif_target_result(p_target uuid, p_ok boolean, p_detail text, p_disable boolean)
returns void language sql security definer set search_path = '' as $$
  update notify.social_targets set
    last_ok_at = case when p_ok then now() else last_ok_at end,
    last_error = case when p_ok then null else left(p_detail, 300) end,
    fail_count = case when p_ok then 0 else fail_count + 1 end,
    active = case when not p_ok and (p_disable or fail_count + 1 >= 10) then false else active end,
    updated_at = now()
  where id = p_target
$$;
revoke execute on function public.notif_target_result(uuid,boolean,text,boolean) from public, anon, authenticated;
grant execute on function public.notif_target_result(uuid,boolean,text,boolean) to service_role;
