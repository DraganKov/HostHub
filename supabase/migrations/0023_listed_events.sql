-- Listed events: games run by other organizers, imported by an admin from a public listing (for example milsim-hub.ca),
-- credited to their organizer and source, with registration on the organizer's own site.
--   * events.organizer, events.source, events.source_ref and events.link are set only by public.import_events (admins).
--   * Nobody can register on the hub for a listed event; the app links to the organizer's page instead.
--   * Importing the same listing again (same source and source_ref) updates it instead of adding a copy.

alter table public.events add column if not exists organizer text;
alter table public.events add column if not exists source text;
alter table public.events add column if not exists source_ref text;
alter table public.events add column if not exists link text;
alter table public.events drop constraint if exists events_listed_check;
alter table public.events add constraint events_listed_check check (
  (organizer is null or char_length(organizer) between 2 and 100)
  and (source is null or char_length(source) between 2 and 80)
  and (source_ref is null or (source is not null and char_length(source_ref) <= 100))
  and (link is null or (link ~ '^https://[^\s/]+\.[^\s]+$' and char_length(link) <= 500)));
create unique index if not exists events_source_ref_key on public.events (source, source_ref) where source_ref is not null;

create or replace function public.events_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare importing boolean := coalesce(current_setting('hub.import', true), '') = 'on' and is_admin();
begin
  if tg_op = 'INSERT' then
    new.reg_count := 0; new.cancelled := false; new.created_at := now();
    if new.starts_at < now() - interval '1 hour' then raise exception 'The start time must be in the future.'; end if;
    if not importing then
      new.organizer := null; new.source := null; new.source_ref := null; new.link := null;
      if (select count(*) from events where host = new.host and created_at > now() - interval '24 hours' and source is null) >= 5 then raise exception 'Event limit reached: you can create 5 events per day.'; end if;
    end if;
    if new.map_id is not null and not exists (select 1 from field_maps m where m.id = new.map_id and m.field_id = new.field_id) then raise exception 'That map does not belong to this field.'; end if;
  else
    new.host := old.host; new.created_at := old.created_at;
    if pg_trigger_depth() = 1 then new.reg_count := old.reg_count; end if;
    if not importing then
      new.lat := old.lat; new.lng := old.lng; new.postal_code := old.postal_code; new.field_id := old.field_id;
      new.organizer := old.organizer; new.source := old.source; new.source_ref := old.source_ref; new.link := old.link;
    end if;
    if new.capacity is not null and new.capacity < old.reg_count then
      raise exception 'Capacity can’t be lower than the % spots already taken.', old.reg_count; end if;
    if new.map_id is not null and not exists (select 1 from field_maps m where m.id = new.map_id and m.field_id = new.field_id) then raise exception 'That map does not belong to this field.'; end if;
  end if;
  return new;
end $$;

-- Fires before registrations_guard (triggers run in name order), so a refused sign-up changes nothing.
create or replace function public.registrations_listed_guard() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from events e where e.id = new.event_id and e.source is not null) then
    raise exception 'This game is run by another organizer. Register on their site.'; end if;
  return new;
end $$;
revoke execute on function public.registrations_listed_guard() from public, anon, authenticated;
drop trigger if exists registrations_a_listed on public.registrations;
create trigger registrations_a_listed before insert on public.registrations for each row execute function public.registrations_listed_guard();

-- Admin import. Rows: {ref, title, starts_at, ends_at, venue, city, postal_code, lat, lng, organizer, link, description, field_id, price_cents}.
-- Rows without a usable place are placed at their field (field_id) if one is given.
create or replace function public.import_events(p_rows jsonb, p_source text) returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; ins int := 0; upd int := 0; skipped int := 0; reasons text[] := '{}'; src text := btrim(coalesce(p_source, ''));
  t text; s timestamptz; e timestamptz; la double precision; lo double precision; pc text; ct text; fid uuid; f fields%rowtype; lk text; ref text; id0 uuid;
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  if not mfa_ok() then raise exception 'Two-factor verification required.'; end if;
  if char_length(src) not between 2 and 80 then raise exception 'Give the source a name (2 to 80 characters).'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 200 then raise exception 'Send an array of at most 200 rows.'; end if;
  perform set_config('hub.import', 'on', true);
  for r in select * from jsonb_array_elements(p_rows) loop
    begin
      t := left(btrim(coalesce(r->>'title', '')), 100); ref := nullif(left(btrim(coalesce(r->>'ref', '')), 100), '');
      s := (r->>'starts_at')::timestamptz; e := nullif(r->>'ends_at', '')::timestamptz;
      if e is not null and e <= s then e := null; end if;
      fid := nullif(r->>'field_id', '')::uuid; f := null;
      if fid is not null then select * into f from fields where id = fid and published; if not found then fid := null; end if; end if;
      la := coalesce((r->>'lat')::double precision, f.lat); lo := coalesce((r->>'lng')::double precision, f.lng);
      pc := coalesce(nullif(left(btrim(coalesce(r->>'postal_code', '')), 10), ''), nullif(f.postal_code, ''), 'N/A');
      ct := left(coalesce(nullif(btrim(coalesce(r->>'city', '')), ''), f.city, ''), 80);
      lk := case when r->>'link' ~ '^https://[^\s/]+\.[^\s]+$' then left(r->>'link', 500) end;
      if char_length(t) < 3 then skipped := skipped + 1; reasons := reasons || ('no title: ' || coalesce(ref, '?')); continue; end if;
      if s is null or coalesce(e, s) < now() then skipped := skipped + 1; reasons := reasons || ('past or undated: ' || t); continue; end if;
      if la is null or lo is null or la not between -90 and 90 or lo not between -180 and 180 then skipped := skipped + 1; reasons := reasons || ('no location: ' || t); continue; end if;
      id0 := null;
      if ref is not null then select id into id0 from events where source = src and source_ref = ref; end if;
      if id0 is null then select id into id0 from events where source = src and lower(title) = lower(t) and starts_at = s; end if;
      if id0 is not null then
        update events set title = t, description = left(coalesce(r->>'description', ''), 2000), starts_at = s, ends_at = e,
          venue = left(coalesce(r->>'venue', ''), 120), city = ct, postal_code = pc, lat = la, lng = lo, field_id = fid,
          organizer = nullif(left(btrim(coalesce(r->>'organizer', '')), 100), ''), link = lk, source_ref = coalesce(ref, source_ref),
          price_cents = greatest(coalesce((r->>'price_cents')::int, 0), 0)
        where id = id0;
        upd := upd + 1;
      else
        insert into events (host, field_id, title, description, starts_at, ends_at, venue, postal_code, city, lat, lng, price_cents, organizer, source, source_ref, link)
        values (auth.uid(), fid, t, left(coalesce(r->>'description', ''), 2000), s, e, left(coalesce(r->>'venue', ''), 120), pc, ct, la, lo,
          greatest(coalesce((r->>'price_cents')::int, 0), 0), nullif(left(btrim(coalesce(r->>'organizer', '')), 100), ''), src, ref, lk);
        ins := ins + 1;
      end if;
    exception when others then skipped := skipped + 1; reasons := reasons || (coalesce(nullif(t, ''), '?') || ': ' || sqlerrm); end;
  end loop;
  perform set_config('hub.import', 'off', true);
  return jsonb_build_object('inserted', ins, 'updated', upd, 'skipped', skipped, 'reasons', to_jsonb(reasons));
end $$;
revoke execute on function public.import_events(jsonb, text) from public, anon;
grant execute on function public.import_events(jsonb, text) to authenticated;

-- Emails and texts about a listed event name its organizer, not the admin who listed it.
create or replace function notify.event_json(ev public.events, p_lat double precision default null, p_lng double precision default null) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', ev.id, 'title', ev.title, 'description', left(coalesce(ev.description, ''), 600),
    'starts_at', ev.starts_at, 'ends_at', ev.ends_at, 'venue', ev.venue, 'city', ev.city, 'postal_code', ev.postal_code,
    'lat', ev.lat, 'lng', ev.lng, 'price_cents', ev.price_cents, 'prepay_required', ev.prepay_required,
    'capacity', ev.capacity, 'reg_count', ev.reg_count, 'cancelled', ev.cancelled,
    'field_name', (select f.name from public.fields f where f.id = ev.field_id),
    'host_name', coalesce(ev.organizer, (select pr.username from public.profiles pr where pr.id = ev.host)),
    'km', case when p_lat is not null and p_lng is not null then round(notify.km(p_lat, p_lng, ev.lat, ev.lng)::numeric, 1) end)
$$;
