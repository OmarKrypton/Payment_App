-- Run this in the Supabase SQL Editor once to store compressed WHT-free
-- certificate images in the existing shared database (no Storage bucket or
-- paid plan required). Images are lazy-loaded and limited in size by the app.

create table if not exists public.wht_cert_images (
  tax_id text primary key,
  mime_type text not null default 'image/jpeg',
  image_base64 text not null default '',
  updated_at timestamptz not null default now(),
  updated_by text not null default '',
  constraint wht_cert_images_size_check check (char_length(image_base64) <= 700000)
);

alter table public.wht_cert_images enable row level security;

create policy "wht cert images read" on public.wht_cert_images
  for select to authenticated using ((select auth.uid()) is not null);

create policy "wht cert images insert" on public.wht_cert_images
  for insert to authenticated with check ((select auth.uid()) is not null);

create policy "wht cert images update" on public.wht_cert_images
  for update to authenticated using ((select auth.uid()) is not null)
  with check ((select auth.uid()) is not null);

create policy "wht cert images delete" on public.wht_cert_images
  for delete to authenticated using ((select auth.uid()) is not null);
