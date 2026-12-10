-- 0022 Like and dislike, and hiding people you keep disliking.
--
-- Votes stay as they were (+1 like, -1 dislike, one per person per post; the score still feeds rep). What's new: once
-- you have disliked two posts by the same person, their posts leave your feed for 30 days, counted from your latest
-- dislike of one of their posts. When the 30 days are up their posts come back; disliking another one starts a new 30
-- days. You can bring someone back early ("Show their posts again"); a later dislike hides them again.
-- Only you can see who you've hidden.

-- When each vote was cast or last changed. Votes cast before this change count as old, so nobody is hidden on day one.
alter table public.votes add column if not exists voted_at timestamptz;
update public.votes set voted_at = now() - interval '31 days' where voted_at is null;
alter table public.votes alter column voted_at set default now();
alter table public.votes alter column voted_at set not null;

create or replace function public.touch_vote() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.value is distinct from old.value then new.voted_at := now(); else new.voted_at := old.voted_at; end if;
  return new;
end $$;
revoke execute on function public.touch_vote() from public, anon, authenticated;
drop trigger if exists touch_vote on public.votes;
create trigger touch_vote before insert or update on public.votes for each row execute function public.touch_vote();

-- People someone chose to bring back before their 30 days were up.
create table if not exists public.feed_unhides (
  user_id uuid not null references public.profiles(id) on delete cascade,
  author_id uuid not null references public.profiles(id) on delete cascade,
  at timestamptz not null default now(),
  primary key (user_id, author_id)
);
alter table public.feed_unhides enable row level security;
revoke all on public.feed_unhides from public, anon, authenticated;

-- Whose posts are hidden from my feed, and until when.
create or replace function public.feed_hidden_authors()
returns table (author_id uuid, username text, dislikes integer, until timestamptz)
language sql stable security definer set search_path = '' as $$
  select p.user_id, pr.username, count(*)::integer, max(v.voted_at) + interval '30 days'
  from public.votes v
  join public.posts p on p.id = v.post_id
  join public.profiles pr on pr.id = p.user_id
  where auth.uid() is not null and v.user_id = auth.uid() and v.value < 0 and p.user_id <> auth.uid()
  group by p.user_id, pr.username
  having count(*) >= 2
     and max(v.voted_at) > now() - interval '30 days'
     and max(v.voted_at) > coalesce((select u.at from public.feed_unhides u where u.user_id = auth.uid() and u.author_id = p.user_id), '-infinity'::timestamptz)
$$;

-- Bring someone's posts back now. Disliking one of their posts later hides them again.
create or replace function public.feed_unhide(p_author uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  if not exists (select 1 from public.profiles where id = p_author) then raise exception 'That person doesn''t exist.'; end if;
  insert into public.feed_unhides (user_id, author_id, at) values (auth.uid(), p_author, now())
  on conflict (user_id, author_id) do update set at = now();
end $$;

do $$ declare f text; begin
  foreach f in array array['feed_hidden_authors()','feed_unhide(uuid)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
