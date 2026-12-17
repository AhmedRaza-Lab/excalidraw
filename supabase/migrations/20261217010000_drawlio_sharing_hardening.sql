-- Drawlio: sharing + integrity hardening
--  1. Public drawings are no longer listable: they are read by share link only,
--     through public.get_shared_drawing(share_id).
--  2. Shared drawings carry author name/avatar (profiles stay private otherwise).
--  3. share_id is generated server-side; clients cannot pick or guess it.
--  4. created_at / updated_at are set by the server only.

-- ---------------------------------------------------------------------------
-- 1. stop listing public drawings
-- ---------------------------------------------------------------------------
drop policy if exists "drawings: anyone can select public" on public.drawings;

-- ---------------------------------------------------------------------------
-- 3 + 4. server-side share_id and timestamps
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

  if new.is_public and new.share_id is null then
    new.share_id := replace(gen_random_uuid()::text, '-', '');
  end if;

  return new;
end;
$$;

drop trigger if exists drawings_set_updated_at on public.drawings;
drop function if exists public.set_updated_at();

drop trigger if exists drawings_before_write on public.drawings;
create trigger drawings_before_write
  before insert or update on public.drawings
  for each row execute function public.drawings_before_write();

-- backfill links for drawings that are already public
update public.drawings
set share_id = replace(gen_random_uuid()::text, '-', '')
where is_public and share_id is null;

-- profiles: created_at is fixed once set
create or replace function public.profiles_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
  else
    new.created_at := old.created_at;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_before_write on public.profiles;
create trigger profiles_before_write
  before insert or update on public.profiles
  for each row execute function public.profiles_before_write();

-- ---------------------------------------------------------------------------
-- 1 + 2. read one shared drawing (with its author) by link
-- ---------------------------------------------------------------------------
create or replace function public.get_shared_drawing(p_share_id text)
returns table (
  id uuid,
  owner_id uuid,
  title text,
  scene jsonb,
  thumbnail_path text,
  share_id text,
  created_at timestamptz,
  updated_at timestamptz,
  author_display_name text,
  author_avatar_url text
)
language sql
stable
security definer
set search_path = ''
as $$
  select d.id, d.owner_id, d.title, d.scene, d.thumbnail_path, d.share_id,
         d.created_at, d.updated_at, p.display_name, p.avatar_url
  from public.drawings d
  left join public.profiles p on p.id = d.owner_id
  where d.is_public
    and d.share_id = p_share_id;
$$;

revoke all on function public.get_shared_drawing(text) from public;
grant execute on function public.get_shared_drawing(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- storage: files of public drawings stay readable
-- (the old policy read public.drawings as the caller, which RLS now blocks)
-- ---------------------------------------------------------------------------
create or replace function public.is_public_drawing_file(p_name text)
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

revoke all on function public.is_public_drawing_file(text) from public;
grant execute on function public.is_public_drawing_file(text) to anon, authenticated;

drop policy if exists "storage: anyone can read files of public drawings" on storage.objects;
create policy "storage: anyone can read files of public drawings"
  on storage.objects for select
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and public.is_public_drawing_file(name)
  );
