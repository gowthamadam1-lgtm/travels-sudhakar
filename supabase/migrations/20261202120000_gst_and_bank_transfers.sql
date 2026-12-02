-- GST on bills, and bank transfers on the customer payment page.
--
-- * A booking can carry GST at 0, 5, 12 or 18 %, with the item rates entered
--   either including GST or before GST. The trigger works out the taxable value,
--   CGST + SGST (customer in Tamil Nadu, the business's own state) or IGST
--   (customer in another state), and the total the customer pays.
-- * Customers can report a bank transfer (NEFT / IMPS / RTGS) as well as a UPI
--   payment, and confirming it records the right payment method.
-- * The payment page now uses get_payment_page() and report_payment(). The older
--   get_booking_payment() and submit_payment_claim() stay, so a payment page that
--   is still open in a customer's browser keeps working.

alter table public.bookings
  add column customer_address text check (char_length(customer_address) <= 300),
  add column customer_gstin text check (customer_gstin is null or customer_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  -- The customer's GST state code ("place of supply"); 33 is Tamil Nadu.
  add column place_of_supply text not null default '33' check (place_of_supply ~ '^[0-9]{2}$'),
  add column gst_rate numeric(4, 2) not null default 0 check (gst_rate in (0, 5, 12, 18)),
  -- true: the item rates already include GST. false: GST is added on top.
  add column gst_inclusive boolean not null default true,
  add column sac_code text check (sac_code is null or sac_code ~ '^[0-9]{4,8}$'),
  -- Worked out by the trigger below.
  add column taxable_amount numeric(12, 2) not null default 0,
  add column cgst_amount numeric(12, 2) not null default 0,
  add column sgst_amount numeric(12, 2) not null default 0,
  add column igst_amount numeric(12, 2) not null default 0;

alter table public.payment_claims
  add column method text not null default 'upi' check (method in ('upi', 'bank_transfer'));

-- ---------------------------------------------------------------------------
-- Line items, GST and the total
-- ---------------------------------------------------------------------------

create or replace function private.prepare_booking()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  subtotal numeric := 0;
  net numeric;
  tax_half numeric;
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

  -- The amount after the discount: including GST or before GST, as entered.
  net := greatest(subtotal - new.discount, 0);

  -- The business is registered in Tamil Nadu (GST state code 33): CGST + SGST
  -- for customers there, IGST for customers in any other state.
  if new.gst_rate = 0 then
    new.taxable_amount := net;
    new.cgst_amount := 0;
    new.sgst_amount := 0;
    new.igst_amount := 0;
  elsif new.place_of_supply = '33' then
    -- CGST and SGST are half the rate each, so they are always equal.
    tax_half := case
      when new.gst_inclusive then round(net * new.gst_rate / (200 + 2 * new.gst_rate), 2)
      else round(net * new.gst_rate / 200, 2)
    end;
    new.cgst_amount := tax_half;
    new.sgst_amount := tax_half;
    new.igst_amount := 0;
    new.taxable_amount := case when new.gst_inclusive then net - 2 * tax_half else net end;
  else
    new.igst_amount := case
      when new.gst_inclusive then round(net * new.gst_rate / (100 + new.gst_rate), 2)
      else round(net * new.gst_rate / 100, 2)
    end;
    new.cgst_amount := 0;
    new.sgst_amount := 0;
    new.taxable_amount := case when new.gst_inclusive then net - new.igst_amount else net end;
  end if;

  new.total_amount := new.taxable_amount + new.cgst_amount + new.sgst_amount + new.igst_amount;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Customer payment page (public, reached only with the secret token)
-- ---------------------------------------------------------------------------

-- One booking as the customer sees it, or null for an unknown or cancelled booking.
create or replace function public.get_payment_page(p_token uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'booking_no', b.booking_no,
    'customer_first_name', split_part(btrim(b.customer_name), ' ', 1),
    'trip_name', b.trip_name,
    'travel_date', b.travel_date,
    'return_date', b.return_date,
    'travellers', b.travellers,
    'items', b.items,
    'discount', b.discount,
    'gst_rate', b.gst_rate,
    'gst_inclusive', b.gst_inclusive,
    'taxable_amount', b.taxable_amount,
    'cgst_amount', b.cgst_amount,
    'sgst_amount', b.sgst_amount,
    'igst_amount', b.igst_amount,
    'total_amount', b.total_amount,
    'advance_amount', b.advance_amount,
    'amount_paid', coalesce((select sum(p.amount) from public.payments p where p.booking_id = b.id), 0),
    'amount_awaiting_confirmation', coalesce((select sum(c.amount) from public.payment_claims c where c.booking_id = b.id and c.status = 'pending'), 0),
    'status', b.status
  )
  from public.bookings b
  where b.payment_token = p_token and b.status <> 'cancelled';
$$;

revoke all on function public.get_payment_page(uuid) from public;
grant execute on function public.get_payment_page(uuid) to anon, authenticated;

-- The customer tells us about a UPI payment or bank transfer they have made.
create or replace function public.report_payment(p_token uuid, p_amount numeric, p_method text, p_reference text, p_payer_name text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_booking public.bookings%rowtype;
  v_reference text := upper(regexp_replace(coalesce(p_reference, ''), '[[:space:]]', '', 'g'));
  v_paid numeric;
  v_pending integer;
begin
  -- Locking the booking makes reports for the same booking take turns.
  select * into v_booking from public.bookings where payment_token = p_token and status <> 'cancelled' for update;
  if not found then
    raise exception 'This payment link is not valid. Please contact us.' using errcode = 'P0002';
  end if;

  if p_method is null or p_method not in ('upi', 'bank_transfer') then
    raise exception 'Please choose how you paid.' using errcode = '22023';
  end if;

  if v_reference !~ '^[A-Z0-9]{6,40}$' then
    raise exception '%', case p_method
      when 'upi' then 'Please enter the UPI transaction ID (UTR) shown in your payment app.'
      else 'Please enter the reference number (UTR) of your bank transfer.'
    end using errcode = '22023';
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

  insert into public.payment_claims (booking_id, amount, method, upi_reference, payer_name)
  values (v_booking.id, round(p_amount, 2), p_method, v_reference, nullif(btrim(left(coalesce(p_payer_name, ''), 100)), ''));
end;
$$;

revoke all on function public.report_payment(uuid, numeric, text, text, text) from public;
grant execute on function public.report_payment(uuid, numeric, text, text, text) to anon, authenticated;

-- Older name, kept for payment pages that are already open: a UPI payment.
create or replace function public.submit_payment_claim(p_token uuid, p_amount numeric, p_upi_reference text, p_payer_name text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.report_payment(p_token, p_amount, 'upi', p_upi_reference, p_payer_name);
end;
$$;

-- ---------------------------------------------------------------------------
-- Admin: confirm a customer's payment in one step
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
    v_claim.method,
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
