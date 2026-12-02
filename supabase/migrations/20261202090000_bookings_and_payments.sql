-- Bookings, payments and bills.
--
-- The admin turns an enquiry into a booking with line items and an advance
-- amount, records payments (UPI, cash, bank, card) and prints a bill.
-- Each booking has a secret payment link. On that page the customer pays by
-- UPI and sends the UPI transaction ID ("payment claim"); the admin confirms
-- it, which turns it into a payment. Customers can only reach their own
-- booking, through the two functions at the end of this file.

create sequence public.booking_number_seq;
revoke all on sequence public.booking_number_seq from anon, authenticated;
grant usage on sequence public.booking_number_seq to authenticated;

create table public.bookings (
  id uuid primary key default gen_random_uuid(),
  booking_no text not null unique
    default ('BK' || to_char(now() at time zone 'Asia/Kolkata', 'YYMM') || '-' || lpad(nextval('public.booking_number_seq')::text, 4, '0')),
  -- The secret in the customer's payment link. Never shown in lists.
  payment_token uuid not null unique default gen_random_uuid(),
  enquiry_id uuid references public.enquiries (id) on delete set null,
  customer_name text not null check (char_length(customer_name) <= 100 and char_length(btrim(customer_name)) >= 2),
  customer_phone text not null check (customer_phone ~ '^[6-9][0-9]{9}$'),
  customer_email text check (customer_email is null or (char_length(customer_email) <= 254 and customer_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')),
  trip_name text not null check (char_length(trip_name) <= 150 and char_length(btrim(trip_name)) >= 2),
  travel_date date,
  return_date date,
  travellers text check (char_length(travellers) <= 40),
  -- [{"description": "Innova car, 3 days", "quantity": 1, "rate": 9000}, ...]
  items jsonb not null default '[]'::jsonb,
  discount numeric(12, 2) not null default 0 check (discount >= 0),
  -- Worked out from the items and discount by the trigger below.
  total_amount numeric(12, 2) not null default 0,
  advance_amount numeric(12, 2) not null default 0 check (advance_amount >= 0),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'completed', 'cancelled')),
  notes text check (char_length(notes) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint bookings_dates_check check (return_date is null or travel_date is null or return_date >= travel_date),
  constraint bookings_advance_check check (advance_amount <= total_amount)
);

create index bookings_created_at_idx on public.bookings (created_at desc);
create index bookings_enquiry_idx on public.bookings (enquiry_id);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings (id) on delete cascade,
  amount numeric(12, 2) not null check (amount > 0 and amount <= 99999999),
  method text not null check (method in ('upi', 'cash', 'bank_transfer', 'card', 'other')),
  reference text check (char_length(reference) <= 100),
  paid_on date not null default (now() at time zone 'Asia/Kolkata')::date,
  note text check (char_length(note) <= 500),
  created_at timestamptz not null default now()
);

create index payments_booking_idx on public.payments (booking_id);

create table public.payment_claims (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings (id) on delete cascade,
  amount numeric(12, 2) not null check (amount > 0),
  upi_reference text not null check (upi_reference ~ '^[A-Z0-9]{6,40}$'),
  payer_name text check (char_length(payer_name) <= 100),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  payment_id uuid references public.payments (id) on delete set null,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  unique (booking_id, upi_reference)
);

create index payment_claims_booking_idx on public.payment_claims (booking_id);
create index payment_claims_payment_idx on public.payment_claims (payment_id);
create index payment_claims_pending_idx on public.payment_claims (status) where status = 'pending';

-- ---------------------------------------------------------------------------
-- Keep each booking's line items valid and its total correct.
-- ---------------------------------------------------------------------------

create or replace function private.prepare_booking()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  subtotal numeric := 0;
begin
  if jsonb_typeof(new.items) is distinct from 'array' or jsonb_array_length(new.items) > 30 then
    raise exception 'A booking can have up to 30 items.' using errcode = '23514';
  end if;

  for item in select value from jsonb_array_elements(new.items) loop
    -- Missing fields must count as invalid, so test the types before the values.
    if jsonb_typeof(item) is distinct from 'object'
       or jsonb_typeof(item -> 'description') is distinct from 'string'
       or jsonb_typeof(item -> 'quantity') is distinct from 'number'
       or jsonb_typeof(item -> 'rate') is distinct from 'number' then
      raise exception 'Each item needs a description, a quantity and a rate.' using errcode = '23514';
    end if;
    if char_length(btrim(item ->> 'description')) not between 1 and 200
       or (item ->> 'quantity')::numeric <= 0 or (item ->> 'quantity')::numeric > 1000
       or (item ->> 'rate')::numeric < 0 or (item ->> 'rate')::numeric > 10000000 then
      raise exception 'Each item needs a description, a quantity above 0 and a rate of 0 or more.' using errcode = '23514';
    end if;
    subtotal := subtotal + round((item ->> 'quantity')::numeric * (item ->> 'rate')::numeric, 2);
  end loop;

  new.total_amount := greatest(subtotal - new.discount, 0);
  return new;
end;
$$;

create trigger bookings_prepare
  before insert or update on public.bookings
  for each row execute function private.prepare_booking();

create trigger bookings_set_updated_at
  before update on public.bookings
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- Admin only: grants and row level security
-- ---------------------------------------------------------------------------

revoke all on public.bookings, public.payments, public.payment_claims from anon, authenticated;
grant select, insert, update, delete on public.bookings, public.payments to authenticated;
-- Payment claims are created only through submit_payment_claim() below.
grant select, update, delete on public.payment_claims to authenticated;

alter table public.bookings enable row level security;
alter table public.payments enable row level security;
alter table public.payment_claims enable row level security;

create policy "Admins can view bookings" on public.bookings for select to authenticated using ((select private.is_admin()));
create policy "Admins can add bookings" on public.bookings for insert to authenticated with check ((select private.is_admin()));
create policy "Admins can update bookings" on public.bookings for update to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy "Admins can delete bookings" on public.bookings for delete to authenticated using ((select private.is_admin()));

create policy "Admins can view payments" on public.payments for select to authenticated using ((select private.is_admin()));
create policy "Admins can add payments" on public.payments for insert to authenticated with check ((select private.is_admin()));
create policy "Admins can update payments" on public.payments for update to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy "Admins can delete payments" on public.payments for delete to authenticated using ((select private.is_admin()));

create policy "Admins can view payment claims" on public.payment_claims for select to authenticated using ((select private.is_admin()));
create policy "Admins can update payment claims" on public.payment_claims for update to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy "Admins can delete payment claims" on public.payment_claims for delete to authenticated using ((select private.is_admin()));

alter publication supabase_realtime add table public.bookings, public.payments, public.payment_claims;

-- ---------------------------------------------------------------------------
-- Customer payment page (public, reached only with the secret token)
-- ---------------------------------------------------------------------------

create or replace function public.get_booking_payment(p_token uuid)
returns table (
  booking_no text,
  customer_first_name text,
  trip_name text,
  travel_date date,
  return_date date,
  travellers text,
  items jsonb,
  discount numeric,
  total_amount numeric,
  advance_amount numeric,
  amount_paid numeric,
  amount_awaiting_confirmation numeric,
  status text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    b.booking_no,
    split_part(btrim(b.customer_name), ' ', 1),
    b.trip_name,
    b.travel_date,
    b.return_date,
    b.travellers,
    b.items,
    b.discount,
    b.total_amount,
    b.advance_amount,
    coalesce((select sum(p.amount) from public.payments p where p.booking_id = b.id), 0),
    coalesce((select sum(c.amount) from public.payment_claims c where c.booking_id = b.id and c.status = 'pending'), 0),
    b.status
  from public.bookings b
  where b.payment_token = p_token and b.status <> 'cancelled';
$$;

revoke all on function public.get_booking_payment(uuid) from public;
grant execute on function public.get_booking_payment(uuid) to anon, authenticated;

create or replace function public.submit_payment_claim(p_token uuid, p_amount numeric, p_upi_reference text, p_payer_name text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_booking public.bookings%rowtype;
  v_reference text := upper(regexp_replace(coalesce(p_upi_reference, ''), '[[:space:]]', '', 'g'));
  v_paid numeric;
  v_pending integer;
begin
  select * into v_booking from public.bookings where payment_token = p_token and status <> 'cancelled';
  if not found then
    raise exception 'This payment link is not valid. Please contact us.' using errcode = 'P0002';
  end if;

  if v_reference !~ '^[A-Z0-9]{6,40}$' then
    raise exception 'Please enter the UPI transaction ID (UTR) shown in your payment app.' using errcode = '22023';
  end if;

  select coalesce(sum(amount), 0) into v_paid from public.payments where booking_id = v_booking.id;
  if p_amount is null or round(p_amount, 2) <= 0 or round(p_amount, 2) > v_booking.total_amount - v_paid then
    raise exception 'Please enter the amount you paid (no more than the balance due).' using errcode = '22023';
  end if;

  select count(*) into v_pending from public.payment_claims where booking_id = v_booking.id and status = 'pending';
  if v_pending >= 5 then
    raise exception 'We are still checking your earlier payments. Please contact us.' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.payment_claims where booking_id = v_booking.id and upi_reference = v_reference) then
    raise exception 'This transaction ID has already been sent to us.' using errcode = '23505';
  end if;

  insert into public.payment_claims (booking_id, amount, upi_reference, payer_name)
  values (v_booking.id, round(p_amount, 2), v_reference, nullif(btrim(left(coalesce(p_payer_name, ''), 100)), ''));
end;
$$;

revoke all on function public.submit_payment_claim(uuid, numeric, text, text) from public;
grant execute on function public.submit_payment_claim(uuid, numeric, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Admin: confirm a customer's UPI payment in one step
-- ---------------------------------------------------------------------------

create or replace function public.accept_payment_claim(p_claim_id uuid)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_claim public.payment_claims%rowtype;
  v_payment_id uuid;
begin
  if not (select private.is_admin()) then
    raise exception 'Only admins can confirm payments.' using errcode = '42501';
  end if;

  select * into v_claim from public.payment_claims where id = p_claim_id and status = 'pending' for update;
  if not found then
    raise exception 'This payment has already been handled.' using errcode = 'P0002';
  end if;

  insert into public.payments (booking_id, amount, method, reference, paid_on, note)
  values (
    v_claim.booking_id,
    v_claim.amount,
    'upi',
    v_claim.upi_reference,
    (v_claim.created_at at time zone 'Asia/Kolkata')::date,
    'Confirmed from the customer''s payment page' || coalesce(' (paid by ' || v_claim.payer_name || ')', '')
  )
  returning id into v_payment_id;

  update public.payment_claims
  set status = 'accepted', payment_id = v_payment_id, reviewed_at = now()
  where id = v_claim.id;

  return v_payment_id;
end;
$$;

revoke all on function public.accept_payment_claim(uuid) from public, anon;
grant execute on function public.accept_payment_claim(uuid) to authenticated;
