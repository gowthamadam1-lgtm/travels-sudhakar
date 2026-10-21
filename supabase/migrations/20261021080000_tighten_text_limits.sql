-- The original length checks measured btrim(value), so text padded with
-- spaces could be any size. These add limits on the raw length. The old
-- checks stay in place and still require some non-space content.
--
-- Also require phone numbers to look like Indian mobiles (start with 6-9).

alter table public.enquiries
  add constraint enquiries_name_length check (char_length(name) <= 100),
  add constraint enquiries_destination_length check (char_length(destination) <= 150),
  add constraint enquiries_phone_indian_mobile check (phone ~ '^[6-9]');

alter table public.places
  add constraint places_name_length check (char_length(name) <= 120),
  add constraint places_description_length check (char_length(description) <= 800);

alter table public.reviews
  add constraint reviews_customer_name_length check (char_length(customer_name) <= 80),
  add constraint reviews_review_text_length check (char_length(review_text) <= 1200);
