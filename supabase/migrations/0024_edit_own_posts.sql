-- Members can edit their own posts and comments (and already could delete them).
--   * Only the text (and a post's tag) can change; score, author, time and field stay as they were.
--   * An edit records edited_at, so the app can show "edited".
--   * The existing restrictive "verified" and "mfa" policies still apply to every update.

alter table public.posts add column if not exists edited_at timestamptz;
alter table public.comments add column if not exists edited_at timestamptz;

-- Posts had a table-wide UPDATE grant that no policy used; narrow it to the editable columns.
revoke update on public.posts from authenticated, anon;
grant update (body, tag) on public.posts to authenticated;
revoke update on public.comments from authenticated, anon;
grant update (body) on public.comments to authenticated;
grant select (edited_at) on public.posts to anon, authenticated;
grant select (edited_at) on public.comments to anon, authenticated;

drop policy if exists "edit own post" on public.posts;
create policy "edit own post" on public.posts for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "edit own comment" on public.comments;
create policy "edit own comment" on public.comments for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

create or replace function public.mark_edited() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.body is distinct from old.body or (tg_table_name = 'posts' and to_jsonb(new) -> 'tag' is distinct from to_jsonb(old) -> 'tag') then
    new.edited_at := now();
  else
    new.edited_at := old.edited_at;
  end if;
  return new;
end $$;
revoke execute on function public.mark_edited() from public, anon, authenticated;
drop trigger if exists mark_edited on public.posts;
create trigger mark_edited before update on public.posts for each row execute function public.mark_edited();
drop trigger if exists mark_edited on public.comments;
create trigger mark_edited before update on public.comments for each row execute function public.mark_edited();
