-- Drawlio: initial schema
-- Tables: profiles, drawings. Buckets: drawing-files, thumbnails.
-- Storage layout (both buckets): {owner_id}/{drawing_id}/{file}

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text,
  avatar_url text,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "profiles: owner can read"
  on public.profiles for select
  using (auth.uid() = id);

create policy "profiles: owner can update"
  on public.profiles for update
  using (auth.uid() = id)
  with check (auth.uid() = id);

-- create a profile row for every new auth user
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
    coalesce(
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name',
      split_part(new.email, '@', 1)
    ),
    new.raw_user_meta_data ->> 'avatar_url'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- drawings
-- ---------------------------------------------------------------------------
create table if not exists public.drawings (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null default 'Untitled',
  scene jsonb not null default '{}'::jsonb,
  thumbnail_path text,
  is_public boolean not null default false,
  share_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists drawings_owner_updated_idx
  on public.drawings (owner_id, updated_at desc);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists drawings_set_updated_at on public.drawings;
create trigger drawings_set_updated_at
  before update on public.drawings
  for each row execute function public.set_updated_at();

alter table public.drawings enable row level security;

create policy "drawings: owner can select"
  on public.drawings for select
  using (auth.uid() = owner_id);

create policy "drawings: anyone can select public"
  on public.drawings for select
  using (is_public = true);

create policy "drawings: owner can insert"
  on public.drawings for insert
  with check (auth.uid() = owner_id);

create policy "drawings: owner can update"
  on public.drawings for update
  using (auth.uid() = owner_id)
  with check (auth.uid() = owner_id);

create policy "drawings: owner can delete"
  on public.drawings for delete
  using (auth.uid() = owner_id);

-- ---------------------------------------------------------------------------
-- storage buckets (private; access is governed by the policies below)
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('drawing-files', 'drawing-files', false),
       ('thumbnails', 'thumbnails', false)
on conflict (id) do nothing;

-- owner: full access under their own {user_id}/ folder
create policy "storage: owner can read own folder"
  on storage.objects for select
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "storage: owner can upload to own folder"
  on storage.objects for insert
  with check (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "storage: owner can update own folder"
  on storage.objects for update
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "storage: owner can delete own folder"
  on storage.objects for delete
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- anyone: read files that belong to a public drawing
create policy "storage: anyone can read files of public drawings"
  on storage.objects for select
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and exists (
      select 1
      from public.drawings d
      where d.is_public = true
        and d.owner_id::text = (storage.foldername(name))[1]
        and d.id::text = (storage.foldername(name))[2]
    )
  );
