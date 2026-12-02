# Unique Tours and Travels

Website for Vijay K's travel business, covering tours in **Tamil Nadu, Kerala and Karnataka**. Published at **https://uniquetours.co.in**.

- **Public website** (`index.html`): the three states, tourist places, tour packages, customer reviews (customers can post their own, with a 1–5 star rating) and a "Plan Your Trip" enquiry form.
- **Customer payment page** (`pay.html`): each booking has a private link. The customer sees the booking, the bill items and any GST, pays the advance or balance by UPI (the HDFC business QR code, the "Pay with a UPI app" button or the UPI ID) or by bank transfer, and sends the transaction ID (UTR).
- **Admin portal** (`admin.html`, linked from **Admin Login** in the top-right corner):
  - **Overview**: every enquiry (user requirement) sent from the website, with status tracking (New → Contacted → Booked → Closed), private notes, one-tap Call / WhatsApp, and **Create booking**. New enquiries appear live.
  - **Bookings & Bills**: turn an enquiry into a booking with bill items, discount, GST and advance; send the payment link on WhatsApp; record payments (UPI, cash, bank transfer, card); confirm the UPI payments and bank transfers customers report; print or save the bill or GST tax invoice as PDF (`bill.html`). A booking becomes *Confirmed* automatically once its advance is paid.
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
js/config.js             Supabase connection, contact, payment and GST details  ← edit this
js/common.js             Shared helpers
js/main.js               Public site logic
js/pay.js, js/bill.js    Payment page and bill
js/admin.js              Admin portal logic
js/vendor/               supabase-js 2.117.2 and qrcode-generator 2.0.4 (both MIT), bundled so no CDN is needed
assets/                  Logo and favicon
supabase/migrations/     Database schema, security rules, storage bucket, starter places
tests/                   End-to-end browser test (see "Testing")
```

## Contact, payment and GST details

Everything is in the `business` section of `js/config.js`:

| Setting | What it does |
|---------|--------------|
| `name`, `owner`, `phones`, `email`, `address` | Shown on the website, payment page and bills. |
| `whatsapp` | Digits only with country code, e.g. `919786966512`. Once set, the floating WhatsApp button appears. |
| `gstin` | GST number, printed on bills and in the website footer. |
| `upiId` | UPI ID customers can type into any UPI app (`skvijay1989-5@okhdfcbank`). |
| `upiName` | Name sent to the UPI app with a payment. |
| `businessQr` | The text inside the HDFC SmartHub Vyapar QR code. The payment page and bills show this exact QR code. The **Pay with a UPI app** button pays the merchant UPI ID inside it (`vyapar.168340169791@hdfcbank`) with the amount and booking number filled in. |
| `bank` | Account name, bank, account number, IFSC, branch and SWIFT code for NEFT / IMPS / RTGS transfers (payment page and bills). |
| `gstDefaults` | GST for new bookings: `rate` (0, 5, 12 or 18), `pricesIncludeGst` and the `sac` code. Each booking can be changed in its form. |

Empty values stay hidden. With no UPI or bank details at all, the payment page shows the phone numbers instead.

To use a different QR code, decode the new QR image (any QR scanner app that shows the raw text) and paste the text into `businessQr`. A plain `upi://pay?...` QR text works too.

## GST

In the booking form, choose the **GST rate** (No GST, 5%, 12% or 18%) and whether the **item rates include GST** or GST is added on top. Then pick the **customer's state** (place of supply). Typing a business customer's **GSTIN** picks their state automatically. The **SAC code** defaults to 998555 (tour operator services); the list also has 998552 (booking of tour packages and accommodation), 996601 (car or bus rental with driver) and 996311 (hotel accommodation).

- Customer in Tamil Nadu (state 33, the state of the business GSTIN): the tax is split into equal **CGST + SGST**.
- Customer in any other state: **IGST**.

The database works out the taxable value, the tax and the total; the form shows the same figures while you type. A booking with GST prints as a **TAX INVOICE**. It shows the GSTIN, the place of supply, the SAC code, the taxable value and tax lines, and the amount in words. A booking without GST prints as a plain **BILL**.

Which rate applies depends on the service and on whether input tax credit is claimed. Check it with your accountant.

## How a booking is paid

1. A customer sends an enquiry from the website.
2. In the admin portal, open the enquiry and click **Create booking**. Add the bill items (car, hotel, guide…), any discount and the advance to collect.
3. Click **Send on WhatsApp**. The customer gets their booking details and private payment link.
4. The customer pays by UPI or bank transfer and sends the transaction ID (UTR) from the payment page. It appears under **Payments to confirm**, marked UPI or Bank transfer.
5. Check that the money reached your account, then click **Confirm received**. Payments made another way (cash, card…) are recorded with **Record payment**.
6. Click **Print / PDF bill** for a bill or tax invoice showing all payments and the balance, with the bank details and the UPI QR code.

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

The payment page uses two database functions, `get_payment_page` and `report_payment`. The older `get_booking_payment` and `submit_payment_claim` remain for pages that were already open. All four only work with a booking's secret payment token (a random UUID in the link). They return only that one booking, with the customer's first name only, and check every amount and transaction ID. Supabase's security advisor lists them as "public SECURITY DEFINER functions"; that is intended. Booking totals and GST are always worked out by the database from the bill items.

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
