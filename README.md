# TUNIJUL Tours and Travels

Website for Sudhakar's travel business, covering tours in **Tamil Nadu, Kerala and Karnataka**.

- **Public website** (`index.html`): the three states, tourist places, tour packages, customer reviews and a "Plan Your Trip" enquiry form.
- **Admin portal** (`admin.html`, linked from **Admin Login** in the top-right corner):
  - **Overview**: every enquiry (user requirement) sent from the website, with status tracking (New → Contacted → Booked → Closed), private notes, and one-tap Call / WhatsApp. New enquiries appear live.
  - **Tourist Places**: add, edit, hide or delete places, with photo upload.
  - **Reviews**: add, edit, hide or delete customer reviews.

  Changes show up on the public website with no rebuild or redeploy. New and edited places and reviews appear on open pages instantly. Hidden ones disappear from open pages within about two minutes, and straight away for anyone who loads or refreshes the page.

It is a static site (plain HTML, CSS and JavaScript, no build step) backed by [Supabase](https://supabase.com).

## Project layout

```
index.html               Public website
admin.html               Admin portal
css/style.css            Public site styles
css/admin.css            Admin portal styles
js/config.js             Supabase connection + business contact details  ← edit this
js/common.js             Shared helpers
js/main.js               Public site logic
js/admin.js              Admin portal logic
js/vendor/               supabase-js 2.117.2 (MIT), bundled so no CDN is needed
assets/                  Logo and favicon
supabase/migrations/     Database schema, security rules, storage bucket, starter places
```

## Adding contact details

Open `js/config.js` and fill in the `business` section:

```js
business: {
  name: "TUNIJUL Tours and Travels",
  owner: "Sudhakar",
  phone: "+91 98765 43210",
  whatsapp: "919876543210",   // digits only, with country code
  email: "hello@example.com",
  address: "Chennai, Tamil Nadu",
},
```

Empty values stay hidden. Once `whatsapp` is set, the floating WhatsApp button appears, and customers can also send their enquiry on WhatsApp after submitting the form.

## Admin accounts

The first admin account was created during setup. Its login details were shared separately and are not stored in this repository.

**Change the admin email or password:** Supabase dashboard → *Authentication* → *Users* → select the user → update the email or send a password reset.

**Add another admin:**

1. Supabase dashboard → *Authentication* → *Users* → *Add user* → *Create new user* (tick *Auto confirm user*).
2. Supabase dashboard → *SQL Editor*, then run:
   ```sql
   insert into public.admin_users (user_id, display_name)
   select id, 'Their name' from auth.users where email = 'their-email@example.com';
   ```

Being signed in is not enough on its own. Only accounts listed in `admin_users` can see enquiries or change content.

## Backend (Supabase)

Project: **travels-sudhakar** (`idfbactcktsrlxjfwoxw`, Mumbai region).

| Table         | Visitors can…                    | Admins can… |
|---------------|----------------------------------|-------------|
| `places`      | read places marked *Shown*       | everything  |
| `reviews`     | read reviews marked *Shown*      | everything  |
| `enquiries`   | submit the form fields only      | read, update status/notes, delete |
| `admin_users` | nothing                          | read their own row |

Uploaded place photos go into the public `place-images` storage bucket (JPG/PNG/WebP, max 5 MB; large photos are resized in the browser first). Only admins can upload or delete.

The publishable key in `js/config.js` is meant to be public. Row level security in the database decides what it can do.

To recreate the backend in another Supabase project, run the files in `supabase/migrations/` in order, then update `js/config.js`.

## Running locally

Any static file server works:

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

## Hosting

The site is published with GitHub Pages from the `main` branch. Every push to `main` goes live within a minute or two.

## Photo credits

The starter tourist place photos are hotlinked from [Wikimedia Commons](https://commons.wikimedia.org), and each card credits and links to its source file. To use your own photo, edit the place in the admin portal and click *Upload a photo*.
