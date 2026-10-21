-- Core schema for TUNIJUL Tours and Travels.
--
-- Public visitors can read published tourist places and reviews, and submit
-- trip enquiries. Only users listed in public.admin_users can read enquiries
-- or manage places and reviews.

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- ---------------------------------------------------------------------------
-- Admins
-- ---------------------------------------------------------------------------

create table public.admin_users (
  user_id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (char_length(display_name) <= 80),
  created_at timestamptz not null default now()
);

-- Lives in the private schema so it is not exposed as an RPC endpoint.
create or replace function private.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.admin_users where user_id = (select auth.uid())
  );
$$;

revoke all on function private.is_admin() from public;
grant execute on function private.is_admin() to authenticated;

create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Tourist places
-- ---------------------------------------------------------------------------

create table public.places (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  state text not null check (state in ('Tamil Nadu', 'Kerala', 'Karnataka')),
  location text check (char_length(location) <= 120),
  category text check (char_length(category) <= 60),
  description text not null check (char_length(btrim(description)) between 10 and 800),
  best_time text check (char_length(best_time) <= 60),
  image_url text check (char_length(image_url) <= 1000 and image_url ~* '^https://'),
  image_credit text check (char_length(image_credit) <= 200),
  image_credit_url text check (char_length(image_credit_url) <= 1000 and image_credit_url ~* '^https://'),
  is_published boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index places_state_sort_idx on public.places (state, sort_order);

create trigger places_set_updated_at
  before update on public.places
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- Customer reviews
-- ---------------------------------------------------------------------------

create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  customer_name text not null check (char_length(btrim(customer_name)) between 2 and 80),
  customer_location text check (char_length(customer_location) <= 80),
  rating smallint not null default 5 check (rating between 1 and 5),
  review_text text not null check (char_length(btrim(review_text)) between 10 and 1200),
  trip_name text check (char_length(trip_name) <= 120),
  is_published boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index reviews_created_at_idx on public.reviews (created_at desc);

create trigger reviews_set_updated_at
  before update on public.reviews
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- Trip enquiries (user requirements from the "Plan Your Trip" form)
-- ---------------------------------------------------------------------------

create table public.enquiries (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 2 and 100),
  phone text not null check (phone ~ '^[0-9]{10}$'),
  destination text not null check (char_length(btrim(destination)) between 2 and 150),
  travel_date date not null,
  travellers text not null check (char_length(travellers) between 1 and 40),
  budget text check (char_length(budget) <= 60),
  message text check (char_length(message) <= 2000),
  status text not null default 'new' check (status in ('new', 'contacted', 'booked', 'closed')),
  admin_notes text check (char_length(admin_notes) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index enquiries_created_at_idx on public.enquiries (created_at desc);
create index enquiries_status_idx on public.enquiries (status);

create trigger enquiries_set_updated_at
  before update on public.enquiries
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- Grants: start from nothing, then allow only what each role needs.
-- ---------------------------------------------------------------------------

revoke all on public.admin_users, public.places, public.reviews, public.enquiries
  from anon, authenticated;

grant select on public.places, public.reviews to anon;
grant select, insert, update, delete on public.places, public.reviews to authenticated;

-- Visitors may only fill in the form fields; status and notes stay admin-only.
grant insert (name, phone, destination, travel_date, travellers, budget, message)
  on public.enquiries to anon, authenticated;
grant select, update, delete on public.enquiries to authenticated;

grant select on public.admin_users to authenticated;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

alter table public.admin_users enable row level security;
alter table public.places enable row level security;
alter table public.reviews enable row level security;
alter table public.enquiries enable row level security;

create policy "Admins can read their own admin record"
  on public.admin_users for select to authenticated
  using (user_id = (select auth.uid()));

-- Places
create policy "Visitors can view published places"
  on public.places for select to anon
  using (is_published);

create policy "Signed-in users view published places, admins view all"
  on public.places for select to authenticated
  using (is_published or (select private.is_admin()));

create policy "Admins can add places"
  on public.places for insert to authenticated
  with check ((select private.is_admin()));

create policy "Admins can update places"
  on public.places for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

create policy "Admins can delete places"
  on public.places for delete to authenticated
  using ((select private.is_admin()));

-- Reviews
create policy "Visitors can view published reviews"
  on public.reviews for select to anon
  using (is_published);

create policy "Signed-in users view published reviews, admins view all"
  on public.reviews for select to authenticated
  using (is_published or (select private.is_admin()));

create policy "Admins can add reviews"
  on public.reviews for insert to authenticated
  with check ((select private.is_admin()));

create policy "Admins can update reviews"
  on public.reviews for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

create policy "Admins can delete reviews"
  on public.reviews for delete to authenticated
  using ((select private.is_admin()));

-- Enquiries. The date window allows "yesterday" because the database runs in
-- UTC while visitors pick dates in IST.
create policy "Visitors can submit enquiries"
  on public.enquiries for insert to anon, authenticated
  with check (
    status = 'new'
    and admin_notes is null
    and travel_date between current_date - 1 and current_date + 730
  );

create policy "Admins can view enquiries"
  on public.enquiries for select to authenticated
  using ((select private.is_admin()));

create policy "Admins can update enquiries"
  on public.enquiries for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

create policy "Admins can delete enquiries"
  on public.enquiries for delete to authenticated
  using ((select private.is_admin()));

-- ---------------------------------------------------------------------------
-- Realtime: the public site and admin portal refresh when these change.
-- ---------------------------------------------------------------------------

alter publication supabase_realtime add table public.places, public.reviews, public.enquiries;
