-- Drawlio: limits and hardening from the security review
--  1. size / type limits on storage, scenes, titles and profiles
--  2. per-user cap on drawings
--  3. is_public_drawing_file() off the public API (it was callable as an RPC)
--  4. storage object names may not contain "." / ".." path segments
--  5. turning sharing off always kills the link
--  6. new profiles no longer default their public name to the email's local part

-- ---------------------------------------------------------------------------
-- 1. limits
-- ---------------------------------------------------------------------------
-- image types the editor can insert (packages/common/src/constants.ts IMAGE_MIME_TYPES)
update storage.buckets
set file_size_limit = 10 * 1024 * 1024,
    allowed_mime_types = array[
      'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
      'image/bmp', 'image/x-icon', 'image/avif', 'image/jfif'
    ]
where id = 'drawing-files';

update storage.buckets
set file_size_limit = 1024 * 1024,
    allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp']
where id = 'thumbnails';

-- clip anything that's already over the new limits so the constraints apply
update public.drawings set title = left(title, 200) where char_length(title) > 200;
update public.profiles set display_name = left(display_name, 100)
  where char_length(display_name) > 100;
update public.profiles set avatar_url = null where char_length(avatar_url) > 500;

alter table public.drawings
  drop constraint if exists drawings_title_len,
  add constraint drawings_title_len check (char_length(title) <= 200),
  drop constraint if exists drawings_scene_size,
  -- not validated against existing rows; enforced on every insert/update
  add constraint drawings_scene_size
    check (pg_column_size(scene) <= 5 * 1024 * 1024) not valid;

alter table public.profiles
  drop constraint if exists profiles_name_len,
  add constraint profiles_name_len check (
    char_length(display_name) <= 100 and char_length(avatar_url) <= 500
  );

-- ---------------------------------------------------------------------------
-- 2. at most 500 drawings per user
-- ---------------------------------------------------------------------------
create or replace function public.drawings_enforce_quota()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select count(*) from public.drawings where owner_id = new.owner_id) >= 500 then
    raise exception 'Drawing limit reached (500). Delete some drawings first.'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.drawings_enforce_quota() from public, anon, authenticated;

drop trigger if exists drawings_enforce_quota on public.drawings;
create trigger drawings_enforce_quota
  before insert on public.drawings
  for each row execute function public.drawings_enforce_quota();

-- ---------------------------------------------------------------------------
-- 3. is_public_drawing_file → private schema (not exposed by the REST API)
-- ---------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated;

drop policy if exists "storage: anyone can read files of public drawings" on storage.objects;

do $$
begin
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'is_public_drawing_file'
  ) then
    alter function public.is_public_drawing_file(text) set schema private;
  end if;
end;
$$;

create or replace function private.is_public_drawing_file(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.drawings d
    where d.is_public
      and d.owner_id::text = (storage.foldername(p_name))[1]
      and d.id::text = (storage.foldername(p_name))[2]
  );
$$;

revoke all on function private.is_public_drawing_file(text) from public;
grant execute on function private.is_public_drawing_file(text) to anon, authenticated;

create policy "storage: anyone can read files of public drawings"
  on storage.objects for select
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and private.is_public_drawing_file(name)
  );

-- ---------------------------------------------------------------------------
-- 4. owner write policies: no "." / ".." segments in object names
-- ---------------------------------------------------------------------------
drop policy if exists "storage: owner can upload to own folder" on storage.objects;
create policy "storage: owner can upload to own folder"
  on storage.objects for insert
  with check (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and name !~ '(^|/)\.\.?(/|$)'
  );

drop policy if exists "storage: owner can update own folder" on storage.objects;
create policy "storage: owner can update own folder"
  on storage.objects for update
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and name !~ '(^|/)\.\.?(/|$)'
  );

-- ---------------------------------------------------------------------------
-- 5. a non-public drawing has no link, so re-sharing always makes a new one
-- ---------------------------------------------------------------------------
create or replace function public.drawings_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.updated_at := now();
    new.share_id := null;
  else
    new.created_at := old.created_at;
    new.updated_at := now();
    -- setting share_id to null rotates the link; any other client value is ignored
    if new.share_id is not null and new.share_id is distinct from old.share_id then
      new.share_id := old.share_id;
    end if;
  end if;

  if not new.is_public then
    new.share_id := null;
  elsif new.share_id is null then
    new.share_id := replace(gen_random_uuid()::text, '-', '');
  end if;

  return new;
end;
$$;

update public.drawings set share_id = null where not is_public and share_id is not null;

-- ---------------------------------------------------------------------------
-- 6. public author name: only what the user (or their OAuth profile) set
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name, avatar_url)
  values (
    new.id,
    left(coalesce(
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name'
    ), 100),
    case
      when char_length(new.raw_user_meta_data ->> 'avatar_url') <= 500
      then new.raw_user_meta_data ->> 'avatar_url'
    end
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

-- existing profiles whose name is just their email's local part
update public.profiles p
set display_name = null
from auth.users u
where u.id = p.id
  and p.display_name = split_part(u.email, '@', 1);
