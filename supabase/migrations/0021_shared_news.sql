-- 0021 News shared by members.
--
-- Facebook and Instagram can't be read automatically, so members pass their news on by hand: on a field's page they
-- paste the link to a post about the field and say in a line or two what it's about. The field's owner approves it
-- (an admin, for listings the hub holds). Once approved it shows in the field's feed and goes out like any other field
-- news: followers' daily email, and members' "fields I follow" connections. Owners' and admins' own shares are
-- approved straight away.
--
-- Posting to other networks from the hub is done by hand with the share kit in the app (share.js): text ready to
-- paste for each network, published with your own login.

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
-- New posts in a field's feed (replaces 0020's version). Runs when a post is added, and now also when shared news is
-- approved. Announcements go to followers now; other news waits for their daily email. Members' "fields I follow"
-- connections get everything; a field's own connections get its announcements.
create or replace function notify.on_field_post() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  begin
    if new.quiet or new.hidden or new.pending then return null; end if;
    if tg_op = 'UPDATE' and not old.pending then return null; end if;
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
create trigger notify_out after insert or update of pending on public.field_posts for each row execute function notify.on_field_post();
