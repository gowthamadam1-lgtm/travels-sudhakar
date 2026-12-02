# TUNIJUL Tours and Travels

Website for Vijay K's travel business, covering tours in **Tamil Nadu, Kerala and Karnataka**. Published at **https://uniquetours.co.in**.

- **Public website** (`index.html`): the three states, tourist places, tour packages, customer reviews (customers can post their own, with a 1–5 star rating) and a "Plan Your Trip" enquiry form.
- **Customer payment page** (`pay.html`): each booking has a private link. The customer sees the booking and the bill items, pays the advance or balance by UPI (QR code or "Pay with UPI app"), and sends the UPI transaction ID.
- **Admin portal** (`admin.html`, linked from **Admin Login** in the top-right corner):
  - **Overview**: every enquiry (user requirement) sent from the website, with status tracking (New → Contacted → Booked → Closed), private notes, one-tap Call / WhatsApp, and **Create booking**. New enquiries appear live.
  - **Bookings & Bills**: turn an enquiry into a booking with bill items, discount and advance; send the payment link on WhatsApp; record payments (UPI, cash, bank transfer, card); confirm the UPI payments customers send; print or save the bill as PDF (`bill.html`). A booking becomes *Confirmed* automatically once its advance is paid.
  - **Tourist Places**: add, edit, hide or delete places, with photo upload.
  - **Reviews**: customer reviews appear on the website straight away; hide or delete any you don't want shown, or add reviews yourself.

  Changes show up on the public website with no rebuild or redeploy. New and edited places and reviews appear on open pages instantly. Hidden ones disappear from open pages within about two minutes, and straight away for anyone who loads or refreshes the page.

It is a static site (plain HTML, CSS and JavaScript, no build step) backed by [Supabase](https://supabase.com).

## Project layout

```
index.html               Public website
pay.html                 Customer payment page (opened from the booking's private link)
bill.html                Printable bill (admin only)
admin.html               Admin portal
css/                     Styles: style.css (public), pay.css, bill.css, admin.css
js/config.js             Supabase connection, contact details, UPI ID  ← edit this
js/common.js             Shared helpers
js/main.js               Public site logic
js/pay.js, js/bill.js    Payment page and bill
js/admin.js              Admin portal logic
js/vendor/               supabase-js 2.117.2 and qrcode-generator 2.0.4 (both MIT), bundled so no CDN is needed
assets/                  Logo and favicon
supabase/migrations/     Database schema, security rules, storage bucket, starter places
tests/                   End-to-end browser test (see "Testing")
```

## Contact details and UPI

Open `js/config.js` and fill in the `business` section:

```js
business: {
  name: "TUNIJUL Tours and Travels",
  owner: "Vijay K",
  phones: ["+91 97869 66512", "+91 97869 66612"],
  whatsapp: "919786966512",   // digits only, with country code
  email: "hello@uniquetours.co.in",
  address: "Chennai, Tamil Nadu",
  upiId: "yourname@okaxis",   // the UPI ID customers pay to
  upiName: "Vijay K",         // the name customers see in their UPI app
},
```

Empty values stay hidden. Once `whatsapp` is set, the floating WhatsApp button appears. Until `upiId` is set, the payment page shows the phone numbers instead of a QR code.

A **business/merchant UPI ID** (from your bank's current account, or PhonePe / Paytm / Google Pay for Business) works most reliably. Some UPI apps limit payments that are started from a link to a *personal* UPI ID, although scanning the QR code usually still works.

## How a booking is paid

1. A customer sends an enquiry from the website.
2. In the admin portal, open the enquiry and click **Create booking**. Add the bill items (car, hotel, guide…), any discount and the advance to collect.
3. Click **Send on WhatsApp**. The customer gets their booking details and private payment link.
4. The customer pays by UPI and sends the transaction ID from the payment page. It appears under **Payments to confirm**.
5. Check that the money reached your account, then click **Confirm received**. Cash or bank payments are recorded with **Record payment**.
6. Click **Print / PDF bill** for a bill showing all payments and the balance (with a UPI QR code for the balance).

Bills are simple bills without GST. If you register for GST, the bill can be changed to show your GSTIN and the tax.

## Admin accounts

Admin accounts were created during setup. Their login details were shared separately and are not stored in this repository.

**Change the admin email or password:** Supabase dashboard → *Authentication* → *Users* → select the user → update the email or send a password reset.

**Add another admin:**

1. Supabase dashboard → *Authentication* → *Users* → *Add user* → *Create new user* (tick *Auto confirm user*).
2. Supabase dashboard → *SQL Editor*, then run:
   ```sql
   insert into public.admin_users (user_id, display_name)
   select id, 'Their name' from auth.users where email = 'their-email@example.com';
   ```

Being signed in is not enough on its own. Only accounts listed in `admin_users` can see enquiries or bookings, or change content.

## Backend (Supabase)

Project: **travels-sudhakar** (`idfbactcktsrlxjfwoxw`, Mumbai region).

| Table            | Visitors can…                                        | Admins can… |
|------------------|------------------------------------------------------|-------------|
| `places`         | read places marked *Shown*                           | everything  |
| `reviews`        | read reviews marked *Shown*; post a review (3 per hour per connection, 30 per day in total) | everything  |
| `enquiries`      | submit the form fields only                          | read, update status/notes, delete |
| `bookings`       | nothing directly (see below)                         | everything  |
| `payments`       | nothing                                              | everything  |
| `payment_claims` | nothing directly (see below)                         | read, confirm, mark not received, delete |
| `admin_users`    | nothing                                              | read their own row |

The payment page uses two database functions, `get_booking_payment` and `submit_payment_claim`. They only work with a booking's secret payment token (a random UUID in the link), return only that one booking (with the customer's first name only), and check every amount and transaction ID. Supabase's security advisor lists them as "public SECURITY DEFINER functions"; that is intended. Booking totals are always worked out by the database from the bill items.

Uploaded place photos go into the public `place-images` storage bucket (JPG/PNG/WebP, max 5 MB; large photos are resized in the browser first). Only admins can upload or delete.

The publishable key in `js/config.js` is meant to be public. Row level security in the database decides what it can do.

To recreate the backend in another Supabase project, run the files in `supabase/migrations/` in order, then update `js/config.js`.

## Running locally

Any static file server works:

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

## Testing

`tests/e2e.js` drives the public site, payment page, bill and admin portal in Chromium against an in-memory stand-in for Supabase that follows the same access rules. It needs Node.js and Playwright:

```sh
npm install -g playwright && npx playwright install chromium   # once
NODE_PATH=$(npm root -g) node tests/e2e.js /tmp/screenshots
```

## Hosting

The site is published with GitHub Pages from the `main` branch, on the custom domain `uniquetours.co.in`. Every push to `main` goes live within a minute or two.

## Photo credits

The starter tourist place photos are hotlinked from [Wikimedia Commons](https://commons.wikimedia.org), and each card credits and links to its source file. To use your own photo, edit the place in the admin portal and click *Upload a photo*.
