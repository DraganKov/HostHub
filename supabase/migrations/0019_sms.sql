-- 0019 Text messages: verifying a mobile number (with consent), removing it, and the optional RCS rich card.
-- Sending, STOP/START/HELP, quiet hours and delivery reports are in 0017 and the notify edge function.
--
-- Fraud limits (SMS pumping): codes go only to countries in notify.config.sms_prefixes (default +1), at most
-- 5 codes a day per account and per number, 1 a minute per account, and 200 an hour for the whole site.

create table if not exists notify.phone_codes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  phone text not null,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  created_at timestamptz not null default now()
);
create table if not exists notify.phone_sends (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete cascade,
  phone text not null,
  created_at timestamptz not null default now()
);
create index if not exists phone_sends_user on notify.phone_sends (user_id, created_at);
create index if not exists phone_sends_phone on notify.phone_sends (phone, created_at);
alter table notify.phone_codes enable row level security;
alter table notify.phone_sends enable row level security;

create or replace function notify.code_hash(p_user uuid, p_phone text, p_code text) returns text
language sql stable security definer set search_path = '' as $$
  select encode(extensions.hmac(p_user::text || ':' || p_phone || ':' || p_code, notify.secret('notify_unsub_key'), 'sha256'), 'hex')
$$;

-- Accepts +14165550123, (416) 555-0123, 416-555-0123 or 4165550123 (North American numbers get +1).
create or replace function notify.normal_phone(p text) returns text
language plpgsql immutable set search_path = '' as $$
declare d text := regexp_replace(coalesce(p, ''), '[\s().-]', '', 'g');
begin
  if d ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$' then d := '+1' || d; end if;
  if d ~ '^1[2-9][0-9]{2}[2-9][0-9]{6}$' then d := '+' || d; end if;
  if d !~ '^\+[1-9][0-9]{7,14}$' then return null; end if;
  return d;
end $$;

-- Step 1: text a 6-digit code to the number. p_consent must be true: the person ticked the consent box.
create or replace function public.phone_start(p_phone text, p_consent boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); c notify.config; ph text; code text; ready boolean;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  perform public.assert_verified();
  if not public.mfa_ok() then raise exception 'Finish two-factor sign-in first.'; end if;
  if not coalesce(p_consent, false) then raise exception 'Tick the box to agree to receive texts.'; end if;
  select * into c from notify.config;
  ready := c.sms_mode = 'sink' or (c.sms_mode = 'live' and coalesce((select h.ready from notify.health h where h.channel = 'sms'), false));
  if not ready then raise exception 'Text messages aren''t set up on this site yet.'; end if;
  ph := notify.normal_phone(p_phone);
  if ph is null then raise exception 'Enter a mobile number with its area code, like 416 555 0123, or with the country code, like +44 7700 900123.'; end if;
  if not exists (select 1 from unnest(c.sms_prefixes) x where ph like x || '%') then raise exception 'Texts to that country aren''t available on this site yet.'; end if;
  if exists (select 1 from notify.phone_sends where user_id = me and created_at > now() - interval '1 minute') then raise exception 'Wait a minute before asking for another code.'; end if;
  if (select count(*) from notify.phone_sends where user_id = me and created_at > now() - interval '1 day') >= 5 then raise exception 'That''s 5 codes today. Try again tomorrow.'; end if;
  if (select count(*) from notify.phone_sends where phone = ph and created_at > now() - interval '1 day') >= 5 then raise exception 'Too many codes have gone to that number today. Try again tomorrow.'; end if;
  if (select count(*) from notify.phone_sends where created_at > now() - interval '1 hour') >= 200 then raise exception 'Too many codes are being sent right now. Try again in an hour.'; end if;
  code := lpad(((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 1000000)::text, 6, '0');
  insert into notify.phone_codes (user_id, phone, code_hash, expires_at, attempts, created_at)
  values (me, ph, notify.code_hash(me, ph, code), now() + interval '10 minutes', 0, now())
  on conflict (user_id) do update set phone = excluded.phone, code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = now();
  insert into notify.phone_sends (user_id, phone) values (me, ph);
  -- Any older code still waiting to go out is dropped, so only the newest code arrives.
  update notify.outbox set status = 'cancelled', payload = payload - 'code', detail = 'A newer code was requested.', updated_at = now()
    where user_id = me and kind = 'phone_code' and status = 'queued';
  insert into notify.outbox (user_id, channel, kind, dedupe_key, payload, not_before)
  values (me, 'sms', 'phone_code', 'phone_code:' || me || ':' || gen_random_uuid(),
    jsonb_build_object('phone', ph, 'code', code), now());
  delete from notify.phone_sends where created_at < now() - interval '2 days';
  return jsonb_build_object('phone', ph);
end $$;

-- Step 2: check the code. Five wrong tries ends it; ask for a new code.
-- Wrong codes are answered with {"ok": false} rather than an error, because an error would roll back the
-- attempt counter and allow unlimited guesses.
create or replace function public.phone_confirm(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); r notify.phone_codes;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  select * into r from notify.phone_codes where user_id = me for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'Ask for a code first.'); end if;
  if r.expires_at < now() then
    delete from notify.phone_codes where user_id = me;
    return jsonb_build_object('ok', false, 'error', 'That code expired. Ask for a new one.');
  end if;
  if r.attempts >= 5 then
    delete from notify.phone_codes where user_id = me;
    return jsonb_build_object('ok', false, 'error', 'Too many wrong tries. Ask for a new code.');
  end if;
  update notify.phone_codes set attempts = attempts + 1 where user_id = me;
  if notify.code_hash(me, r.phone, regexp_replace(coalesce(p_code, ''), '\s', '', 'g')) <> r.code_hash then
    return jsonb_build_object('ok', false, 'error', 'That code isn''t right. Check the text and try again.');
  end if;
  delete from notify.phone_codes where user_id = me;
  insert into public.user_settings (user_id) values (me) on conflict (user_id) do nothing;
  update public.user_settings set phone = r.phone, phone_verified_at = now(), sms_consent_at = now(), sms_opted_out_at = null where user_id = me;
  return jsonb_build_object('ok', true, 'phone', r.phone);
end $$;

-- Remove the number and turn every text setting off.
create or replace function public.phone_remove() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  update public.user_settings set phone = null, phone_verified_at = null, sms_consent_at = null, sms_opted_out_at = null,
    notify_sms = false, remind_sms = false, updates_sms = false where user_id = auth.uid();
  delete from notify.phone_codes where user_id = auth.uid();
  update notify.outbox set status = 'cancelled', payload = payload - 'code', detail = 'The number was removed.', updated_at = now()
    where user_id = auth.uid() and channel = 'sms' and status = 'queued';
end $$;

revoke execute on function public.phone_start(text, boolean) from public, anon;
revoke execute on function public.phone_confirm(text) from public, anon;
revoke execute on function public.phone_remove() from public, anon;
grant execute on function public.phone_start(text, boolean) to authenticated;
grant execute on function public.phone_confirm(text) to authenticated;
grant execute on function public.phone_remove() to authenticated;

-- ===== Optional: RCS rich card =====
-- Plain texts sent through a Twilio Messaging Service that has an approved RCS sender are already delivered as
-- branded RCS on phones that support it. For a card with a "View event" button, create the Content Template once:
--   select notify.create_rcs_card();
-- The edge function creates it in Twilio and saves its SID in notify.config.rcs_content_sid. To stop using it:
--   update notify.config set rcs_content_sid = null;
create or replace function public.notif_set_rcs(p_sid text) returns void
language sql security definer set search_path = '' as $$
  update notify.config set rcs_content_sid = case when p_sid ~ '^HX[0-9a-fA-F]{32}$' then p_sid end
$$;
revoke execute on function public.notif_set_rcs(text) from public, anon, authenticated;
grant execute on function public.notif_set_rcs(text) to service_role;

create or replace function notify.create_rcs_card() returns bigint
language sql security definer set search_path = '' as $$
  select net.http_post(
    url := (select functions_url from notify.config) || '/notify/setup/rcs-card',
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', notify.secret('notify_cron_secret')),
    timeout_milliseconds := 20000)
$$;
revoke execute on function notify.create_rcs_card() from public;
