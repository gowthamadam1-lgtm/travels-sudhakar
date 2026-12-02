-- Customers can post their own reviews from the website. They appear straight
-- away; the admin can still hide or delete any review from the portal.

alter table public.reviews
  add column source text not null default 'admin' check (source in ('admin', 'customer'));

-- Visitors may only fill in the review fields; publishing and source are set below.
grant insert (customer_name, customer_location, rating, review_text, trip_name)
  on public.reviews to anon;

-- Light rate limiting, kept out of the public API: a hash of the visitor's
-- connection and the day, so no IP address is stored.
create table private.review_submissions (
  id bigint generated always as identity primary key,
  visitor_key text not null,
  created_at timestamptz not null default now()
);
create index review_submissions_key_idx on private.review_submissions (visitor_key, created_at);
create index review_submissions_created_idx on private.review_submissions (created_at);

create or replace function private.prepare_customer_review()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  headers json;
  visitor text;
  recent_from_visitor integer;
  recent_total integer;
begin
  -- Reviews added from the admin portal are left as they are.
  if (select private.is_admin()) then
    return new;
  end if;

  new.source := 'customer';
  new.is_published := true;

  headers := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json;
  visitor := coalesce(headers ->> 'cf-connecting-ip', split_part(headers ->> 'x-forwarded-for', ',', 1), 'unknown');
  visitor := md5(visitor || ':' || current_date::text);

  delete from private.review_submissions where created_at < now() - interval '2 days';

  select count(*) into recent_from_visitor
  from private.review_submissions
  where visitor_key = visitor and created_at > now() - interval '1 hour';

  select count(*) into recent_total
  from private.review_submissions
  where created_at > now() - interval '1 day';

  if recent_from_visitor >= 3 or recent_total >= 30 then
    raise exception 'Too many reviews have been posted recently. Please try again later.'
      using errcode = 'P0001';
  end if;

  insert into private.review_submissions (visitor_key) values (visitor);
  return new;
end;
$$;

revoke all on function private.prepare_customer_review() from public;

create trigger reviews_prepare_customer_review
  before insert on public.reviews
  for each row execute function private.prepare_customer_review();

-- Checked after the trigger above has set source and is_published.
create policy "Visitors can post reviews"
  on public.reviews for insert to anon
  with check (source = 'customer' and is_published);
