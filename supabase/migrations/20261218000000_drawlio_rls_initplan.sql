-- Drawlio: faster row-level security
-- `auth.uid()` in a policy is re-evaluated for every row it checks.
-- Wrapped in `(select auth.uid())` Postgres evaluates it once per query
-- (an "initPlan"), which is what Supabase's performance advisor asks for.
-- Same rules as before: only how often auth.uid() runs changes.

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------
drop policy if exists "profiles: owner can read" on public.profiles;
create policy "profiles: owner can read"
  on public.profiles for select
  using ((select auth.uid()) = id);

drop policy if exists "profiles: owner can update" on public.profiles;
create policy "profiles: owner can update"
  on public.profiles for update
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- ---------------------------------------------------------------------------
-- drawings
-- ---------------------------------------------------------------------------
drop policy if exists "drawings: owner can select" on public.drawings;
create policy "drawings: owner can select"
  on public.drawings for select
  using ((select auth.uid()) = owner_id);

drop policy if exists "drawings: owner can insert" on public.drawings;
create policy "drawings: owner can insert"
  on public.drawings for insert
  with check ((select auth.uid()) = owner_id);

drop policy if exists "drawings: owner can update" on public.drawings;
create policy "drawings: owner can update"
  on public.drawings for update
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);

drop policy if exists "drawings: owner can delete" on public.drawings;
create policy "drawings: owner can delete"
  on public.drawings for delete
  using ((select auth.uid()) = owner_id);

-- ---------------------------------------------------------------------------
-- storage: owner's own {user_id}/ folder
-- ---------------------------------------------------------------------------
drop policy if exists "storage: owner can read own folder" on storage.objects;
create policy "storage: owner can read own folder"
  on storage.objects for select
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "storage: owner can upload to own folder" on storage.objects;
create policy "storage: owner can upload to own folder"
  on storage.objects for insert
  with check (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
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
  );

drop policy if exists "storage: owner can delete own folder" on storage.objects;
create policy "storage: owner can delete own folder"
  on storage.objects for delete
  using (
    bucket_id in ('drawing-files', 'thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
