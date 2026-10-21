-- Public bucket for tourist place photos uploaded from the admin portal.
-- Anyone can view the images; only admins can upload, replace or delete them.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'place-images',
  'place-images',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do nothing;

create policy "Admins can list place images"
  on storage.objects for select to authenticated
  using (bucket_id = 'place-images' and (select private.is_admin()));

create policy "Admins can upload place images"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'place-images' and (select private.is_admin()));

create policy "Admins can update place images"
  on storage.objects for update to authenticated
  using (bucket_id = 'place-images' and (select private.is_admin()))
  with check (bucket_id = 'place-images' and (select private.is_admin()));

create policy "Admins can delete place images"
  on storage.objects for delete to authenticated
  using (bucket_id = 'place-images' and (select private.is_admin()));
