// End-to-end test of the public site, payment page, bill and admin portal,
// run in Chromium against an in-memory stand-in for the Supabase APIs that
// follows the same access rules as the real database.
//
// Usage: NODE_PATH=$(npm root -g) node tests/e2e.js [screenshot-dir]
const { chromium } = require("playwright");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), "travels-e2e"));
const SITE = "https://tunijul.test";
const SUPA = "https://idfbactcktsrlxjfwoxw.supabase.co";
const ADMIN = { id: "c4ee0014-a262-410c-ac8c-c8c40f28e904", email: "admin@example.com", password: "correct-horse" };
const OTHER = { id: "22222222-2222-2222-2222-222222222222", email: "someone@example.com", password: "other-pass" };
// From js/config.js: the UPI ID customers can type, and the merchant UPI ID inside the business QR.
const UPI = { id: "skvijay1989-5@okhdfcbank", merchant: "vyapar.168340169791@hdfcbank" };
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const nowIso = () => new Date().toISOString();
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const localDate = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
};

// ---------------------------------------------------------------- mock database
const db = {
  places: JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "places.json"), "utf8")),
  reviews: [],
  enquiries: [
    { id: crypto.randomUUID(), name: "Priya Raman", phone: "9840012345", destination: "Munnar, Kerala", travel_date: localDate(40), travellers: "2 People", budget: "₹10,000–₹25,000", message: "Honeymoon trip, would like a houseboat night in Alleppey too.", status: "new", admin_notes: null, created_at: new Date(Date.now() - 3600e3).toISOString(), updated_at: nowIso() },
    { id: crypto.randomUUID(), name: "Karthik S", phone: "9123456780", destination: "Tamil Nadu Temple Trail", travel_date: localDate(25), travellers: "6–10 People", budget: "₹5,000–₹10,000", message: "Family group with elders, need a tempo traveller from Chennai.", status: "contacted", admin_notes: "Called on 20 Oct", created_at: new Date(Date.now() - 86400e3 * 2).toISOString(), updated_at: nowIso() },
  ],
  admin_users: [{ user_id: ADMIN.id, display_name: "Sudhakar" }],
  bookings: [],
  payments: [],
  payment_claims: [],
};
let bookingSeq = 0;
const reviewPostTimes = [];
const uploads = new Map();
const log = { inserts: [], updates: [], deletes: [], uploads: [], removes: [], rpc: [] };

const TOKEN_EXP = Math.floor(Date.now() / 1000) + 3600;
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (u) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub: u.id, email: u.email, role: "authenticated", aud: "authenticated", exp: TOKEN_EXP })}.sig`;
const userFromAuth = (header) => [ADMIN, OTHER].find((u) => (header || "").includes(tokenFor(u).split(".")[1]));
const isAdminUser = (u) => Boolean(u && db.admin_users.some((a) => a.user_id === u.id));

class PgError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Same checks and totals as the private.prepare_booking() trigger.
function prepareBooking(row) {
  if (!/^[6-9]\d{9}$/.test(row.customer_phone || "")) throw new PgError(400, "23514", 'new row for relation "bookings" violates check constraint "bookings_customer_phone_check"');
  if (!Array.isArray(row.items) || row.items.length > 30) throw new PgError(400, "23514", "A booking can have up to 30 items.");
  let subtotal = 0;
  for (const item of row.items) {
    if (!item || typeof item.description !== "string" || typeof item.quantity !== "number" || typeof item.rate !== "number") {
      throw new PgError(400, "23514", "Each item needs a description, a quantity and a rate.");
    }
    if (!item.description.trim() || item.description.length > 200 || item.quantity <= 0 || item.quantity > 1000 || item.rate < 0 || item.rate > 1e7) {
      throw new PgError(400, "23514", "Each item needs a description, a quantity above 0 and a rate of 0 or more.");
    }
    subtotal = round2(subtotal + round2(item.quantity * item.rate));
  }
  if (![0, 5, 12, 18].includes(Number(row.gst_rate))) throw new PgError(400, "23514", 'new row for relation "bookings" violates check constraint "bookings_gst_rate_check"');
  if (row.customer_gstin !== null && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(row.customer_gstin)) throw new PgError(400, "23514", 'new row for relation "bookings" violates check constraint "bookings_customer_gstin_check"');
  // GST in whole paise, as in the trigger: CGST + SGST in Tamil Nadu (33), IGST elsewhere.
  const net = Math.round(Math.max(round2(subtotal - Number(row.discount || 0)), 0) * 100);
  const rate = Number(row.gst_rate);
  let taxable = net, cgst = 0, sgst = 0, igst = 0;
  if (rate && row.place_of_supply === "33") {
    cgst = sgst = Math.round(row.gst_inclusive ? (net * rate) / (200 + 2 * rate) : (net * rate) / 200);
    if (row.gst_inclusive) taxable = net - 2 * cgst;
  } else if (rate) {
    igst = Math.round(row.gst_inclusive ? (net * rate) / (100 + rate) : (net * rate) / 100);
    if (row.gst_inclusive) taxable = net - igst;
  }
  Object.assign(row, { taxable_amount: taxable / 100, cgst_amount: cgst / 100, sgst_amount: sgst / 100, igst_amount: igst / 100, total_amount: (taxable + cgst + sgst + igst) / 100 });
  if (Number(row.advance_amount) > row.total_amount) throw new PgError(400, "23514", 'new row for relation "bookings" violates check constraint "bookings_advance_check"');
  return row;
}

function newRow(table, item) {
  const base = { id: crypto.randomUUID(), created_at: nowIso(), updated_at: nowIso() };
  switch (table) {
    case "enquiries":
      return { ...base, status: "new", admin_notes: null, budget: null, message: null, ...item };
    case "places":
      return { ...base, is_published: true, sort_order: 0, ...item };
    case "reviews":
      return { ...base, is_published: true, source: "admin", customer_location: null, trip_name: null, ...item };
    case "bookings":
      bookingSeq += 1;
      return prepareBooking({
        ...base,
        booking_no: "BK" + todayIST().slice(2, 4) + todayIST().slice(5, 7) + "-" + String(bookingSeq).padStart(4, "0"),
        payment_token: crypto.randomUUID(),
        enquiry_id: null,
        customer_email: null,
        travel_date: null,
        return_date: null,
        travellers: null,
        notes: null,
        items: [],
        discount: 0,
        advance_amount: 0,
        status: "pending",
        customer_address: null,
        customer_gstin: null,
        place_of_supply: "33",
        gst_rate: 0,
        gst_inclusive: true,
        sac_code: null,
        ...item,
      });
    case "payments":
      return { ...base, reference: null, note: null, paid_on: todayIST(), ...item };
    default:
      return { ...base, ...item };
  }
}

// ---------------------------------------------------------------- realtime mock
const sockets = [];
function broadcast(table, type, record) {
  for (const socket of sockets) {
    for (const [topic, channel] of Object.entries(socket.channels)) {
      const ids = channel.bindings.filter((b) => b.table === table && (b.event === "*" || b.event === type)).map((b) => b.id);
      if (!ids.length) continue;
      // RLS: visitors only receive published places and reviews; everything else is admin-only.
      if (!channel.admin) {
        if (table !== "places" && table !== "reviews") continue;
        if (type !== "DELETE" && !record.is_published) continue;
      }
      socket.ws.send(JSON.stringify([null, null, topic, "postgres_changes", { ids, data: { type, schema: "public", table, commit_timestamp: nowIso(), record, old_record: {}, columns: [], errors: null } }]));
    }
  }
}

// ---------------------------------------------------------------- REST mock
function json(route, status, body, headers = {}) {
  return route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*", ...headers }, body: body === undefined ? "" : JSON.stringify(body) });
}
const pgFail = (route, error) => json(route, error.status, { code: error.code, message: error.message, details: null, hint: null });

function sortRows(rows, order) {
  if (!order) return rows;
  const keys = order.split(",").map((part) => {
    const [col, dir] = part.split(".");
    return { col, desc: dir === "desc" };
  });
  return [...rows].sort((a, b) => {
    for (const { col, desc } of keys) {
      const x = a[col];
      const y = b[col];
      if (x === y) continue;
      const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""));
      if (cmp) return desc ? -cmp : cmp;
    }
    return 0;
  });
}

async function handleRest(route, req, url) {
  const table = url.pathname.replace("/rest/v1/", "");
  const method = req.method();
  const headers = req.headers();
  const user = userFromAuth(headers.authorization);
  const admin = isAdminUser(user);
  const wantsObject = (headers.accept || "").includes("vnd.pgrst.object");
  const prefer = headers.prefer || "";
  const filters = [...url.searchParams].filter(([k]) => !["select", "order", "limit", "offset", "columns"].includes(k));
  const match = (row) => filters.every(([k, v]) => (v.startsWith("eq.") ? String(row[k]) === v.slice(3) : true));
  const denied = () => json(route, 401, { code: "42501", message: `permission denied for table ${table}` });
  const rls = () => json(route, 403, { code: "42501", message: `new row violates row-level security policy for table "${table}"` });

  if (!(table in db)) return json(route, 404, { message: "unknown table " + table });

  const respond = (status, result) => {
    if (method !== "GET" && !prefer.includes("return=representation")) return route.fulfill({ status: status === 200 ? 204 : status, headers: { "access-control-allow-origin": "*" }, body: "" });
    if (wantsObject) {
      if (result.length !== 1) return json(route, 406, { code: "PGRST116", details: `The result contains ${result.length} rows`, message: "JSON object requested, multiple (or no) rows returned" });
      return json(route, status, result[0]);
    }
    return json(route, status, result);
  };

  // Rows this caller may see.
  let rows = db[table];
  if (table === "admin_users") {
    if (!user) return denied();
    rows = rows.filter((r) => r.user_id === user.id);
  } else if (!admin) {
    if (table === "places" || table === "reviews") rows = rows.filter((r) => r.is_published);
    else if (table === "enquiries" && method === "POST") rows = [];
    else if (!user) return denied();
    else rows = [];
  }

  try {
    if (method === "GET") {
      let result = sortRows(rows.filter(match), url.searchParams.get("order"));
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : Infinity;
      result = result.slice(offset, offset + limit);
      return respond(200, result);
    }

    if (method === "POST") {
      const body = JSON.parse(req.postData());
      const items = Array.isArray(body) ? body : [body];
      let prepared;
      if (admin) {
        prepared = items.map((item) => newRow(table, item));
      } else if (table === "enquiries") {
        if (items.some((i) => "status" in i || "admin_notes" in i)) return denied();
        prepared = items.map((item) => newRow(table, item));
      } else if (table === "reviews" && !user) {
        const allowed = ["customer_name", "customer_location", "rating", "review_text", "trip_name"];
        if (items.some((i) => Object.keys(i).some((k) => !allowed.includes(k)))) return denied();
        const hourAgo = Date.now() - 3600e3;
        if (reviewPostTimes.filter((t) => t > hourAgo).length >= 3) throw new PgError(400, "P0001", "Too many reviews have been posted recently. Please try again later.");
        prepared = items.map((item) => {
          if (!(item.rating >= 1 && item.rating <= 5)) throw new PgError(400, "23514", 'new row for relation "reviews" violates check constraint "reviews_rating_check"');
          reviewPostTimes.push(Date.now());
          return newRow(table, { ...item, source: "customer", is_published: true });
        });
      } else {
        return user ? rls() : denied();
      }
      db[table].push(...prepared);
      log.inserts.push({ table, body, auth: user ? user.email : "anon" });
      prepared.forEach((row) => broadcast(table, "INSERT", row));
      return respond(201, prepared);
    }

    if (method === "PATCH") {
      if (!user) return denied();
      const body = JSON.parse(req.postData());
      const hit = rows.filter(match);
      const updated = hit.map((row) => {
        const next = { ...row, ...body, updated_at: nowIso() };
        return table === "bookings" ? prepareBooking(next) : next;
      });
      updated.forEach((next, i) => Object.assign(hit[i], next));
      log.updates.push({ table, body, count: hit.length });
      hit.forEach((row) => broadcast(table, "UPDATE", row));
      return respond(200, hit);
    }

    if (method === "DELETE") {
      if (!user) return denied();
      const hit = rows.filter(match);
      db[table] = db[table].filter((row) => !hit.includes(row));
      if (table === "bookings") {
        const ids = hit.map((b) => b.id);
        db.payments = db.payments.filter((p) => !ids.includes(p.booking_id));
        db.payment_claims = db.payment_claims.filter((c) => !ids.includes(c.booking_id));
      }
      log.deletes.push({ table, count: hit.length });
      hit.forEach((row) => broadcast(table, "DELETE", { id: row.id }));
      return respond(200, hit);
    }
  } catch (error) {
    if (error instanceof PgError) return pgFail(route, error);
    throw error;
  }
  return json(route, 405, {});
}

// Same behaviour as the SQL functions in the bookings migration.
async function handleRpc(route, req, url) {
  const fn = url.pathname.replace("/rest/v1/rpc/", "");
  const args = JSON.parse(req.postData() || "{}");
  const user = userFromAuth(req.headers().authorization);
  log.rpc.push({ fn, args, auth: user ? user.email : "anon" });
  const live = (token) => db.bookings.find((b) => b.payment_token === token && b.status !== "cancelled");
  const paidOn = (b) => round2(db.payments.filter((p) => p.booking_id === b.id).reduce((s, p) => s + p.amount, 0));

  try {
    if (fn === "get_booking_payment") {
      const b = live(args.p_token);
      if (!b) return json(route, 200, []);
      return json(route, 200, [
        {
          booking_no: b.booking_no,
          customer_first_name: b.customer_name.trim().split(" ")[0],
          trip_name: b.trip_name,
          travel_date: b.travel_date,
          return_date: b.return_date,
          travellers: b.travellers,
          items: b.items,
          discount: b.discount,
          total_amount: b.total_amount,
          advance_amount: b.advance_amount,
          amount_paid: paidOn(b),
          amount_awaiting_confirmation: round2(db.payment_claims.filter((c) => c.booking_id === b.id && c.status === "pending").reduce((s, c) => s + c.amount, 0)),
          status: b.status,
        },
      ]);
    }
    if (fn === "get_payment_page") {
      const b = live(args.p_token);
      if (!b) return json(route, 200, null);
      const pick = (keys) => Object.fromEntries(keys.map((k) => [k, b[k]]));
      return json(route, 200, {
        ...pick(["booking_no", "trip_name", "travel_date", "return_date", "travellers", "items", "discount", "gst_rate", "gst_inclusive", "taxable_amount", "cgst_amount", "sgst_amount", "igst_amount", "total_amount", "advance_amount", "status"]),
        customer_first_name: b.customer_name.trim().split(" ")[0],
        amount_paid: paidOn(b),
        amount_awaiting_confirmation: round2(db.payment_claims.filter((c) => c.booking_id === b.id && c.status === "pending").reduce((s, c) => s + c.amount, 0)),
      });
    }
    if (fn === "submit_payment_claim" || fn === "report_payment") {
      const b = live(args.p_token);
      if (!b) throw new PgError(400, "P0002", "This payment link is not valid. Please contact us.");
      const method = fn === "submit_payment_claim" ? "upi" : args.p_method;
      if (!["upi", "bank_transfer"].includes(method)) throw new PgError(400, "22023", "Please choose how you paid.");
      const ref = String((fn === "submit_payment_claim" ? args.p_upi_reference : args.p_reference) || "").replace(/\s/g, "").toUpperCase();
      if (!/^[A-Z0-9]{6,40}$/.test(ref)) {
        throw new PgError(400, "22023", method === "upi" ? "Please enter the UPI transaction ID (UTR) shown in your payment app." : "Please enter the reference number (UTR) of your bank transfer.");
      }
      const amount = round2(args.p_amount);
      if (!(amount > 0) || amount > round2(b.total_amount - paidOn(b))) throw new PgError(400, "22023", "Please enter the amount you paid (no more than the balance due).");
      if (db.payment_claims.filter((c) => c.booking_id === b.id && c.status === "pending").length >= 5) throw new PgError(400, "P0001", "We are still checking your earlier payments. Please contact us.");
      if (db.payment_claims.some((c) => c.booking_id === b.id && c.upi_reference === ref)) throw new PgError(409, "23505", "This transaction ID has already been sent to us.");
      const claim = { id: crypto.randomUUID(), booking_id: b.id, amount, method, upi_reference: ref, payer_name: (args.p_payer_name || "").trim().slice(0, 100) || null, status: "pending", payment_id: null, created_at: nowIso(), reviewed_at: null };
      db.payment_claims.push(claim);
      broadcast("payment_claims", "INSERT", claim);
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" }, body: "" });
    }
    if (fn === "accept_payment_claim") {
      if (!user) return json(route, 401, { code: "42501", message: "permission denied for function accept_payment_claim" });
      if (!isAdminUser(user)) throw new PgError(403, "42501", "Only admins can confirm payments.");
      const claim = db.payment_claims.find((c) => c.id === args.p_claim_id && c.status === "pending");
      if (!claim) throw new PgError(400, "P0002", "This payment has already been handled.");
      const payment = newRow("payments", { booking_id: claim.booking_id, amount: claim.amount, method: claim.method, reference: claim.upi_reference, paid_on: claim.created_at.slice(0, 10), note: "Confirmed from the customer's payment page" + (claim.payer_name ? ` (paid by ${claim.payer_name})` : "") });
      db.payments.push(payment);
      Object.assign(claim, { status: "accepted", payment_id: payment.id, reviewed_at: nowIso() });
      broadcast("payments", "INSERT", payment);
      broadcast("payment_claims", "UPDATE", claim);
      return json(route, 200, payment.id);
    }
  } catch (error) {
    if (error instanceof PgError) return pgFail(route, error);
    throw error;
  }
  return json(route, 404, { code: "PGRST202", message: "Could not find the function " + fn });
}

async function handleSupabase(route) {
  const req = route.request();
  const url = new URL(req.url());
  const method = req.method();
  if (method === "OPTIONS") return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" } });

  if (url.pathname === "/auth/v1/token") {
    const body = JSON.parse(req.postData());
    const user =
      url.searchParams.get("grant_type") === "refresh_token"
        ? [ADMIN, OTHER].find((u) => body.refresh_token === "refresh-" + u.id)
        : [ADMIN, OTHER].find((u) => u.email === body.email && u.password === body.password);
    if (!user) return json(route, 400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" });
    return json(route, 200, {
      access_token: tokenFor(user), token_type: "bearer", expires_in: 3600, expires_at: TOKEN_EXP, refresh_token: "refresh-" + user.id,
      user: { id: user.id, aud: "authenticated", role: "authenticated", email: user.email, app_metadata: { provider: "email" }, user_metadata: {}, created_at: "2026-10-21T00:00:00Z" },
    });
  }
  if (url.pathname === "/auth/v1/logout") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
  if (url.pathname === "/auth/v1/user") {
    const user = userFromAuth(req.headers().authorization);
    return user ? json(route, 200, { id: user.id, email: user.email, aud: "authenticated", role: "authenticated" }) : json(route, 401, { msg: "invalid" });
  }
  if (url.pathname.startsWith("/rest/v1/rpc/")) return handleRpc(route, req, url);
  if (url.pathname.startsWith("/rest/v1/")) return handleRest(route, req, url);

  const publicPrefix = "/storage/v1/object/public/place-images/";
  if (url.pathname.startsWith(publicPrefix)) {
    const file = uploads.get(decodeURIComponent(url.pathname.slice(publicPrefix.length)));
    return file ? route.fulfill({ status: 200, contentType: file.type, body: file.body }) : route.fulfill({ status: 404, body: "" });
  }
  const objectPrefix = "/storage/v1/object/place-images/";
  if (url.pathname.startsWith(objectPrefix) && method === "POST") {
    if (!isAdminUser(userFromAuth(req.headers().authorization))) return json(route, 403, { statusCode: "403", error: "Unauthorized", message: "new row violates row-level security policy" });
    const key = decodeURIComponent(url.pathname.slice(objectPrefix.length));
    // storage-js uploads a File as multipart/form-data; take out the file part.
    const contentType = req.headers()["content-type"] || "";
    let body = req.postDataBuffer();
    let type = contentType;
    const boundary = (contentType.match(/boundary=(.+)$/) || [])[1];
    if (boundary) {
      const raw = body.toString("latin1");
      const part = raw.split("--" + boundary).find((p) => /Content-Type:\s*image\//i.test(p));
      const headerEnd = part.indexOf("\r\n\r\n");
      type = (part.slice(0, headerEnd).match(/Content-Type:\s*([^\r\n]+)/i) || [])[1];
      body = Buffer.from(part.slice(headerEnd + 4, part.length - 2), "latin1");
    }
    await sleep(700); // a slow upload, so "can't close while saving" can be tested
    uploads.set(key, { type, body });
    log.uploads.push({ key, bytes: body.length, type });
    return json(route, 200, { Key: "place-images/" + key, Id: crypto.randomUUID() });
  }
  if (url.pathname === "/storage/v1/object/place-images" && method === "DELETE") {
    const { prefixes } = JSON.parse(req.postData());
    prefixes.forEach((p) => uploads.delete(p));
    log.removes.push(...prefixes);
    return json(route, 200, prefixes.map((name) => ({ name })));
  }
  return json(route, 404, { message: "unmocked " + method + " " + url.pathname });
}

// ---------------------------------------------------------------- browser setup
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail !== undefined ? "  — " + JSON.stringify(detail) : ""}`);
}

let photo;
async function makeJpeg(browser, width, height) {
  const page = await browser.newPage();
  const dataUrl = await page.evaluate(([w, h]) => {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext("2d");
    const sky = g.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#7fb0dc");
    sky.addColorStop(1, "#d9906c");
    g.fillStyle = sky;
    g.fillRect(0, 0, w, h);
    g.fillStyle = "#2e6e4a";
    g.beginPath();
    [[0, 0.72], [0.23, 0.39], [0.44, 0.67], [0.67, 0.33], [1, 0.73], [1, 1], [0, 1]].forEach(([x, y], i) => (i ? g.lineTo(x * w, y * h) : g.moveTo(x * w, y * h)));
    g.fill();
    return canvas.toDataURL("image/jpeg", 0.85);
  }, [width, height]);
  await page.close();
  return Buffer.from(dataUrl.split(",")[1], "base64");
}

async function setup(context, { payments }) {
  await context.route(`${SITE}/**`, (route) => {
    const url = new URL(route.request().url());
    const file = path.join(ROOT, decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.fulfill({ status: 404, body: "not found" });
    const type = { ".html": "text/html", ".css": "text/css", ".js": "application/javascript", ".png": "image/png", ".json": "application/json" }[path.extname(file)] || "application/octet-stream";
    let body = fs.readFileSync(file);
    if (!payments && url.pathname === "/js/config.js") {
      body = body.toString().replace(/upiId: "[^"]*"/, 'upiId: ""').replace(/businessQr:\s*"[^"]*"/, 'businessQr: ""').replace(/accountNumber: "[^"]*"/, 'accountNumber: ""');
    }
    return route.fulfill({ status: 200, contentType: type, body });
  });
  await context.route(`${SUPA}/**`, handleSupabase);
  await context.route("https://commons.wikimedia.org/**", (route) =>
    route.request().url().includes("Jog_Falls") ? route.fulfill({ status: 404, body: "" }) : route.fulfill({ status: 200, contentType: "image/jpeg", body: photo })
  );
  await context.route("https://images.unsplash.com/**", (route) => route.fulfill({ status: 200, contentType: "image/jpeg", body: photo }));
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await context.routeWebSocket(/realtime\/v1\/websocket/, (ws) => {
    const socket = { ws, channels: {} };
    sockets.push(socket);
    let nextId = 1;
    ws.onMessage((raw) => {
      const [joinRef, ref, topic, event, payload] = JSON.parse(raw);
      if (event === "phx_join") {
        const bindings = ((payload.config && payload.config.postgres_changes) || []).map((c) => ({ ...c, id: nextId++ }));
        socket.channels[topic] = { bindings, admin: isAdminUser(userFromAuth("Bearer " + (payload.access_token || ""))) };
        ws.send(JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: { postgres_changes: bindings } }]));
      } else if (event === "access_token") {
        if (socket.channels[topic]) socket.channels[topic].admin = isAdminUser(userFromAuth("Bearer " + payload.access_token));
        if (ref) ws.send(JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]));
      } else if (event === "phx_leave") {
        delete socket.channels[topic];
        ws.send(JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]));
      } else if (ref) {
        ws.send(JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]));
      }
    });
  });
}

const errors = [];
function trackErrors(page, label) {
  page.on("pageerror", (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on("console", (m) => {
    // The app logs failed requests it handles itself ("Could not …"); those are expected in some tests.
    if (m.type() === "error" && !/Failed to load resource|^Could not/.test(m.text())) errors.push(`${label} console: ${m.text()}`);
  });
  return page;
}

const shot = (page, name, opts) => page.screenshot({ path: path.join(OUT, name + ".png"), ...opts });
const text = (page, selector) => page.locator(selector).first().textContent();
const dialogOpen = (page, id) => page.evaluate((d) => document.getElementById(d).open, id);
const waitDialogClosed = (page, id) => page.waitForFunction((d) => !document.getElementById(d).open, id);
const jpegWidth = (buf) => buf.readUInt16BE(buf.indexOf(Buffer.from([0xff, 0xc0])) + 7);
// Text a bug would leave on screen, e.g. a null passed to replaceChildren().
async function noStrayText(page, label, selector = "body") {
  const shown = await page.locator(selector).innerText();
  const found = shown.match(/\bnull\b|\bundefined\b|\bNaN\b|\[object /);
  check(`${label}: no stray "null"/"undefined" text`, !found, found && shown.slice(Math.max(0, found.index - 40), found.index + 40));
}

// ---------------------------------------------------------------- tests
(async () => {
  const browser = await chromium.launch();
  photo = await makeJpeg(browser, 960, 640);
  const bigUpload = path.join(OUT, "upload-big.jpg");
  fs.writeFileSync(bigUpload, await makeJpeg(browser, 3200, 2133));

  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: SITE });
  await setup(ctx, { payments: true });

  // ===== Public site =====
  const pub = trackErrors(await ctx.newPage(), "public");
  await pub.goto(SITE + "/index.html");
  await pub.waitForSelector(".place-card:not(.skeleton)");
  await shot(pub, "public-top");
  check("public: 18 tourist places", (await pub.locator(".place-card").count()) === 18);
  check("public: Tamil Nadu first", (await text(pub, ".place-card h3")) === "Meenakshi Amman Temple");
  check("public: state counts", (await text(pub, '[data-count-for="Kerala"]')) === "(6 places)");
  await pub.locator(".place-card", { hasText: "Jog Falls" }).scrollIntoViewIfNeeded();
  await pub.waitForSelector(".place-card .image-fallback", { timeout: 5000 }).catch(() => {});
  check("public: broken photo falls back", (await pub.locator(".place-card .image-fallback").count()) === 1);
  await pub.evaluate(() => window.scrollTo(0, 0));
  const adminBtn = await pub.locator(".admin-login").boundingBox();
  check("public: Admin Login top-right", adminBtn && adminBtn.x + adminBtn.width > 1366 * 0.85 && adminBtn.y < 60, adminBtn);

  // Owner details
  check("public: owner Vijay K everywhere", (await text(pub, "#ownerCard strong")).includes("Vijay K") && (await text(pub, ".footer")).includes("Owner: Vijay K") && (await text(pub, "#about")).includes("Get help from Vijay K"));
  const tels = await pub.locator("#contactList a").evaluateAll((as) => as.map((a) => [a.textContent, a.getAttribute("href")]));
  check("public: both phone numbers with call links", JSON.stringify(tels) === JSON.stringify([["+91 97869 66512", "tel:+919786966512"], ["+91 97869 66612", "tel:+919786966612"]]), tels);
  check("public: footer lists both numbers", (await pub.locator("#footerContact a").count()) === 2);
  check("public: 'details coming soon' hidden", await pub.isHidden("#contactPending"));
  check("public: no 'Sudhakar' left on the page", !(await pub.locator("body").innerText()).includes("Sudhakar"));
  check("public: business name is Unique Tours and Travels", (await pub.title()).startsWith("Unique Tours and Travels") && !(await pub.content()).includes("TUNIJUL"));
  check("public: GST number in the footer", (await text(pub, "#footerGstin")) === "GSTIN: 33AXQPV6074Q1ZB" && (await pub.isVisible("#footerGstin")));

  // Filters and search
  await pub.click('#placeFilters [data-state="Kerala"]');
  check("public: Kerala filter", (await pub.locator(".place-card").count()) === 6);
  await pub.click('.state-grid .state-link[data-state="Karnataka"]');
  check("public: state card filter + focus", (await pub.locator(".place-card").count()) === 6 && (await pub.evaluate(() => document.activeElement.id)) === "placesHeading");
  for (const [term, expected] of [["hampi", 1], ["hill station", 4], ["Munnar, Kerala", 1], ["Munnar - Kerala", 1], ["Ooty (Tamil Nadu)", 1], ["goa beaches", 0]]) {
    await pub.fill("#destinationSearch", term);
    await pub.selectOption("#stateSearch", "all");
    await pub.click("#searchForm button");
    check(`public: search '${term}'`, (await pub.locator(".place-card").count()) === expected);
  }
  await pub.click("#searchSummary .link-button");
  check("public: clear search", (await pub.locator(".place-card").count()) === 18);

  // Packages and prefill
  await pub.click('#packageFilters [data-filter="adventure"]');
  await pub.click('.enquiry-btn[data-package="Coorg & Mysuru Explorer"]');
  check("public: package Enquire prefills", (await pub.inputValue("#customerDestination")) === "Coorg & Mysuru Explorer");
  await pub.locator(".place-card", { hasText: "Munnar" }).getByRole("button", { name: "Plan a trip" }).click();
  check("public: Plan a trip prefills", (await pub.inputValue("#customerDestination")) === "Munnar, Kerala");

  // Enquiry form
  check("public: travel dates limited to two years", (await pub.getAttribute("#travelDate", "max")) === localDate(729) && (await pub.getAttribute("#travelDate", "min")) === localDate(0));
  await pub.fill("#customerName", "Anitha Krishnan");
  await pub.fill("#customerPhone", "98abc");
  check("public: phone keeps digits only", (await pub.inputValue("#customerPhone")) === "98");
  let before = log.inserts.length;
  await pub.click("#enquirySubmit");
  await sleep(300);
  check("public: invalid enquiry not sent", log.inserts.length === before);
  const travelDate = localDate(30);
  await pub.fill("#customerPhone", "");
  await pub.locator("#customerPhone").pressSequentially("+91 (987) 650-1234");
  await pub.fill("#travelDate", travelDate);
  await pub.selectOption("#travellers", "3–5 People");
  await pub.selectOption("#customerBudget", "₹10,000–₹25,000");
  await pub.fill("#customerMessage", "Vegetarian-friendly itinerary, pickup from Coimbatore.");
  await pub.click("#enquirySubmit");
  await pub.waitForSelector("#enquirySuccess:not([hidden])");
  let sent = log.inserts.at(-1);
  check("public: enquiry saved, phone normalised", sent.table === "enquiries" && sent.auth === "anon" && sent.body.phone === "9876501234" && sent.body.travel_date === travelDate, sent.body);
  await pub.locator(".place-card", { hasText: "Hampi" }).getByRole("button", { name: "Plan a trip" }).click();
  check("public: Plan a trip after a submission keeps the prefill", (await pub.isVisible("#enquiryForm")) && (await pub.inputValue("#customerDestination")) === "Hampi, Karnataka");

  // Customer reviews
  check("public: reviews empty state", await pub.isVisible("#reviewsEmpty"));
  await pub.click("#writeReview");
  check("public: Write a review opens the form", (await pub.isVisible("#reviewForm")) && (await pub.getAttribute("#writeReview", "aria-expanded")) === "true");
  const starNames = await pub.locator("#reviewForm .star-input label").allTextContents();
  check("public: stars run 1→5 with spoken names", starNames[0] === "★1 star, poor" && starNames[4] === "★5 stars, excellent", starNames);
  await pub.fill("#reviewerName", "Meera Iyer");
  await pub.fill("#reviewerText", "Wonderful trip, everything was arranged perfectly!");
  before = log.inserts.length;
  await pub.click("#reviewSubmit");
  await sleep(300);
  check("public: a review needs a star rating", log.inserts.length === before);
  await pub.click('label[for="star4"]');
  check("public: chosen rating is spelled out", (await text(pub, "#ratingLabel")) === "4 – Very good");
  await pub.fill("#reviewerCity", "Bengaluru");
  await pub.fill("#reviewerTrip", "Kerala Honeymoon Retreat");
  await shot(pub, "public-review-form", { fullPage: false });
  await pub.locator("#reviewForm").screenshot({ path: path.join(OUT, "public-review-form.png") });
  await pub.click("#reviewSubmit");
  await pub.waitForSelector("#reviewThanks:not([hidden])");
  sent = log.inserts.at(-1);
  check(
    "public: review sent with only the review fields",
    sent.table === "reviews" && sent.auth === "anon" && JSON.stringify(Object.keys(sent.body).sort()) === JSON.stringify(["customer_location", "customer_name", "rating", "review_text", "trip_name"]) && sent.body.rating === 4,
    sent.body
  );
  check("public: thank-you message", (await text(pub, "#reviewThanks")) === "Thank you, Meera! Your review is now live.");
  await pub.waitForFunction(() => document.querySelectorAll(".review-card").length === 1, null, { timeout: 5000 }).catch(() => {});
  check("public: review appears for everyone", (await text(pub, ".review-card .review-stars")) === "★★★★☆" && (await text(pub, ".review-card figcaption")).includes("Bengaluru · Kerala Honeymoon Retreat"));
  check("public: rating summary", (await text(pub, "#reviewSummary")).includes("4.0 out of 5, average from 1 review"));
  check("public: saved as a customer review", db.reviews[0].source === "customer" && db.reviews[0].is_published === true);
  await pub.click("#writeReview");
  await pub.click('label[for="star5"]');
  await pub.fill("#reviewerName", "   ");
  await pub.fill("#reviewerText", "Another lovely experience with the team.");
  before = log.inserts.length;
  await pub.click("#reviewSubmit");
  await sleep(300);
  check("public: name of only spaces is refused", log.inserts.length === before && (await text(pub, "#reviewFormError")) === "Please enter your name.");
  await pub.fill("#reviewerName", "Spam Bot");
  await pub.locator("#reviewHp").evaluate((input) => (input.value = "http://spam.example"));
  await pub.click("#reviewSubmit");
  await pub.waitForSelector("#reviewThanks:not([hidden])");
  check("public: honeypot review not saved", log.inserts.length === before);

  // ===== Admin portal =====
  const adm = trackErrors(await ctx.newPage(), "admin");
  await adm.goto(SITE + "/admin.html");
  await adm.waitForSelector("#loginView:not([hidden])");
  await adm.fill("#loginEmail", ADMIN.email);
  await adm.fill("#loginPassword", "wrong");
  await adm.click("#loginSubmit");
  await adm.waitForSelector("#loginError:not([hidden])");
  check("admin: wrong password", (await text(adm, "#loginError")) === "Incorrect email or password.");
  await adm.fill("#loginEmail", OTHER.email);
  await adm.fill("#loginPassword", OTHER.password);
  await adm.click("#loginSubmit");
  await adm.waitForFunction(() => document.getElementById("loginError").textContent.includes("admin access"));
  check("admin: non-admin refused", await adm.isHidden("#appView"));
  await adm.fill("#loginEmail", ADMIN.email);
  await adm.fill("#loginPassword", ADMIN.password);
  await adm.click("#loginSubmit");
  await adm.waitForSelector("#enquiryRows tr");
  check("admin: overview lists 3 enquiries", (await adm.locator("#enquiryRows tr").count()) === 3);
  check("admin: Bookings & Bills in the menu", (await text(adm, '.nav-item[data-panel="bookings"]')).includes("Bookings & Bills"));

  // A customer review posted while the portal is open
  await pub.click("#writeReview");
  await pub.click('label[for="star5"]');
  await pub.fill("#reviewerName", "Arun Prakash");
  await pub.fill("#reviewerCity", "Madurai");
  await pub.fill("#reviewerText", "Temple trail was well planned, driver was very polite.");
  await pub.click("#reviewSubmit");
  await pub.waitForSelector("#reviewThanks:not([hidden])");
  await adm.waitForFunction(() => document.getElementById("toast").textContent.includes("New review from Arun Prakash"), null, { timeout: 5000 }).catch(() => {});
  check("admin: live notice of a new customer review", (await text(adm, "#toast")).includes("New review from Arun Prakash: ★★★★★"));
  await adm.click('.nav-item[data-panel="reviews"]');
  await adm.waitForFunction(() => document.querySelectorAll("#reviewList .review-item").length === 2, null, { timeout: 5000 }).catch(() => {});
  check("admin: customer reviews are labelled", (await adm.locator("#reviewList .pill-customer").count()) === 2 && (await text(adm, "#reviewList .review-item")).includes("Posted on the website"));
  // Rate limit: the third review in an hour is fine, the fourth is refused
  for (const [name, expectOk] of [["Third Reviewer", true], ["Fourth Reviewer", false]]) {
    await pub.click("#writeReview");
    await pub.click('label[for="star3"]');
    await pub.fill("#reviewerName", name);
    await pub.fill("#reviewerText", "Good trip overall, would book again next year.");
    await pub.click("#reviewSubmit");
    if (expectOk) await pub.waitForSelector("#reviewThanks:not([hidden])");
    else await pub.waitForSelector("#reviewFormError:not([hidden])");
  }
  check("public: too many reviews from one connection is refused politely", (await text(pub, "#reviewFormError")).includes("Please try again in an hour"));
  await pub.click("#reviewCancel");
  // Hide a customer review from the admin portal
  await adm.locator("#reviewList .review-item", { hasText: "Third Reviewer" }).getByRole("button", { name: "Hide" }).click();
  await adm.waitForFunction(() => document.getElementById("toast").textContent.includes("Hidden"));
  check("admin: can hide a customer review", db.reviews.find((r) => r.customer_name === "Third Reviewer").is_published === false);
  // Show more reviews
  for (let i = 1; i <= 6; i++) db.reviews.push(newRow("reviews", { customer_name: `Guest ${i}`, rating: 5, review_text: `Lovely trip number ${i}, thank you!`, is_published: true, created_at: new Date(Date.now() - i * 86400e3).toISOString() }));
  await pub.reload();
  await pub.waitForSelector(".review-card");
  const published = db.reviews.filter((r) => r.is_published).length;
  check("public: first 6 reviews, then Show more", (await pub.locator(".review-card").count()) === 6 && (await text(pub, "#moreReviews")) === `Show more reviews (${published - 6} more)`);
  await pub.click("#moreReviews");
  check("public: Show more reveals the rest", (await pub.locator(".review-card").count()) === published && (await pub.isHidden("#moreReviews")));
  await pub.locator("#reviews").screenshot({ path: path.join(OUT, "public-reviews.png") });
  await noStrayText(pub, "public");

  // ===== Bookings & bills =====
  await adm.click('.nav-item[data-panel="overview"]');
  const priya = db.enquiries.find((e) => e.name === "Priya Raman");
  await adm.locator("#enquiryRows tr").filter({ hasText: "Priya Raman" }).getByRole("button", { name: "View" }).click();
  check("admin: enquiry offers Create booking", (await text(adm, "#bookFromEnquiry")).includes("Create booking"));
  await adm.click("#bookFromEnquiry");
  await adm.waitForFunction(() => document.getElementById("bookingDialog").open);
  check(
    "admin: booking form prefilled from the enquiry",
    (await adm.inputValue("#bkName")) === "Priya Raman" && (await adm.inputValue("#bkPhone")) === "9840012345" && (await adm.inputValue("#bkTrip")) === "Munnar, Kerala" && (await adm.inputValue("#bkTravellers")) === "2 People"
  );
  const itemRows = adm.locator("#bkItems .item-row");
  await itemRows.nth(0).locator(".item-desc").fill("Innova car, 4 days");
  await itemRows.nth(0).locator(".item-qty").fill("1");
  await itemRows.nth(0).locator(".item-rate").fill("9000");
  await adm.click("#bkAddItem");
  await itemRows.nth(1).locator(".item-desc").fill("Hotel, 2 rooms x 3 nights");
  await itemRows.nth(1).locator(".item-qty").fill("6");
  await itemRows.nth(1).locator(".item-rate").fill("2500");
  await adm.fill("#bkDiscount", "1000");
  await adm.fill("#bkAdvance", "30000");
  check("admin: live line amounts and total", (await text(adm, "#bkItems .item-row:nth-child(2) .item-amount")) === "₹15,000" && (await text(adm, "#bkTotals")).includes("Total₹23,000"));
  await adm.locator("#bookingDialog").screenshot({ path: path.join(OUT, "admin-booking-form.png") });
  await adm.click("#saveBooking");
  check("admin: advance above total refused", (await text(adm, "#bookingError")).includes("can't be more than the total"));
  await adm.fill("#bkAdvance", "5000");
  await adm.fill("#bkTravelDate", localDate(40));
  await adm.fill("#bkReturnDate", localDate(38));
  await adm.click("#saveBooking");
  check("admin: return before travel refused", (await text(adm, "#bookingError")) === "The return date is before the travel date.");
  await adm.fill("#bkReturnDate", localDate(43));
  await adm.locator("#bkTravellers").press("Enter"); // Enter in a field saves
  await adm.waitForFunction(() => document.getElementById("bookingView").open, null, { timeout: 5000 }).catch(() => {});
  const created = log.inserts.filter((i) => i.table === "bookings").at(-1);
  check(
    "admin: booking saved with items, discount, advance and enquiry",
    created && created.body.items.length === 2 && created.body.items[1].quantity === 6 && created.body.items[1].rate === 2500 && created.body.discount === 1000 && created.body.advance_amount === 5000 && created.body.enquiry_id === priya.id,
    created && created.body
  );
  const booking = db.bookings[0];
  check("admin: booking number and total", /^BK\d{4}-0001$/.test(booking.booking_no) && booking.total_amount === 23000, booking);
  check("admin: enquiry marked booked", priya.status === "booked");
  check("admin: booking view money", (await text(adm, "#bvMoney")).includes("Total₹23,000") && (await text(adm, "#bvMoney")).includes("Balance₹23,000"));
  const link = `${SITE}/pay.html?t=${booking.payment_token}`;
  check("admin: payment link", (await adm.inputValue("#bvLink")) === link);
  const wa = await adm.locator("#bvShare a").first().getAttribute("href");
  const waText = decodeURIComponent(wa.split("text=")[1]);
  check("admin: WhatsApp message with link and advance", wa.startsWith("https://wa.me/919840012345?text=") && waText.includes(link) && waText.includes("Advance to pay now: ₹5,000") && waText.includes("– Vijay K, +91 97869 66512"), waText);
  await adm.click("#bvCopy");
  check("admin: link copied", (await adm.evaluate(() => navigator.clipboard.readText())) === link);
  check("admin: notification shows above the open dialog", (await adm.evaluate(() => document.getElementById("toast").matches(":popover-open"))) && (await adm.isVisible("#toast")));
  check("admin: payment form suggests the advance", (await adm.inputValue("#payAmount")) === "5000");
  await adm.fill("#payAmount", "2000");
  await adm.selectOption("#payMethod", "cash");
  await adm.fill("#payReference", "Receipt 12");
  await adm.click("#savePayment");
  await adm.waitForFunction(() => document.getElementById("bvMoney").textContent.includes("Paid₹2,000"));
  sent = log.inserts.at(-1);
  check("admin: cash payment recorded", sent.table === "payments" && sent.body.amount === 2000 && sent.body.method === "cash" && sent.body.reference === "Receipt 12");
  check("admin: still pending until the advance is in", booking.status === "pending");
  check("admin: next suggestion is the rest of the advance", (await adm.inputValue("#payAmount")) === "3000");
  await adm.fill("#payAmount", "50000");
  await adm.click("#savePayment");
  check("admin: can't record more than the balance", (await text(adm, "#paymentError")).includes("more than the balance due"));
  await adm.click("#editBooking");
  await adm.waitForFunction(() => document.getElementById("bookingDialog").open);
  check("admin: edit form loads the items", (await adm.locator("#bkItems .item-row").count()) === 2 && (await adm.inputValue("#bkItems .item-row:nth-child(2) .item-rate")) === "2500");
  await adm.fill("#bkDiscount", "2000");
  await adm.click("#saveBooking");
  await waitDialogClosed(adm, "bookingDialog");
  await adm.waitForFunction(() => document.getElementById("bvMoney").textContent.includes("Total₹22,000"), null, { timeout: 5000 }).catch(() => {});
  check("admin: edited total", booking.total_amount === 22000 && (await text(adm, "#bvMoney")).includes("Balance₹20,000"));
  check("admin: payment form starts again after an edit", (await adm.isHidden("#paymentError")) && (await adm.inputValue("#payAmount")) === "3000");
  await adm.locator("#bookingView").screenshot({ path: path.join(OUT, "admin-booking-view.png") });
  await noStrayText(adm, "admin booking view", "#bookingView");
  await adm.click("#bookingView .close-btn");
  const bookingRow = adm.locator("#bookingRows tr").filter({ hasText: booking.booking_no });
  check("admin: bookings list row", (await bookingRow.count()) === 1 && (await bookingRow.textContent()).includes("₹22,000") && (await bookingRow.textContent()).includes("₹20,000") && (await bookingRow.textContent()).includes("Pending"));
  check("admin: stats", (await text(adm, "#statActive")) === "1" && (await text(adm, "#statReceived")) === "₹2,000" && (await text(adm, "#statBalance")) === "₹20,000");
  await shot(adm, "admin-bookings", { fullPage: true });
  await noStrayText(adm, "admin bookings", "#panel-bookings");

  // ===== Customer payment page =====
  const cust = trackErrors(await ctx.newPage(), "pay");
  await cust.goto(link);
  await cust.waitForSelector("#payContent:not([hidden])");
  check("pay: greets the customer", (await text(cust, "#pHello")) === "Hi Priya,");
  check("pay: items and total", (await text(cust, "#pItems")).includes("Innova car, 4 days") && (await text(cust, "#pItems")).includes("6 × ₹2,500") && (await text(cust, "#pItems")).includes("Total₹22,000"));
  check("pay: amounts", (await text(cust, "#pMoney")).includes("Paid₹2,000") && (await text(cust, "#pMoney")).includes("Balance due₹20,000"));
  let options = await cust.locator("#amountOptions .amount-option").allTextContents();
  check("pay: advance first, then full balance", JSON.stringify(options) === JSON.stringify(["Advance: ₹3,000", "Full balance: ₹20,000", "Another amount"]), options);
  check("pay: business QR code drawn", await cust.locator("#upiQr").evaluate((img) => img.complete && img.naturalWidth > 300 && img.src.startsWith("data:image/")));
  check("pay: QR can be saved", (await cust.getAttribute("#saveQr", "href")) === (await cust.getAttribute("#upiQr", "src")));
  check("pay: amount to pay now", (await text(cust, "#payNowAmount")) === "Amount to pay now: ₹3,000");
  const upiHref = await cust.getAttribute("#upiAppLink", "href");
  const upiPattern = new RegExp(`^upi://pay\\?pa=${UPI.merchant.replace(".", "\\.")}&pn=Unique%20Tours%20and%20Travels&mc=5962&tr=${booking.booking_no.replace("-", "")}[A-Z0-9]+&am=3000\\.00&cu=INR&tn=Booking%20${booking.booking_no}$`);
  check("pay: UPI app link pays the business account, advance filled in", upiPattern.test(upiHref), upiHref);
  check("pay: app button shows the amount", (await text(cust, "#upiAppLink")) === "Pay ₹3,000 with a UPI app");
  check("pay: UPI ID to type", (await text(cust, "#upiId")) === UPI.id);
  const bankText = await text(cust, "#bankDetails");
  check(
    "pay: bank transfer details",
    ["Unique Tours And Travels", "50200096561601", "HDFC0005068", "HDFC Bank, Ponnamaravathy branch", "HDFCINBB"].every((part) => bankText.includes(part)) && (await text(cust, "#bankBookingNo")) === booking.booking_no,
    bankText
  );
  await cust.getByRole("button", { name: "Copy Account number" }).click();
  check("pay: account number copied", (await cust.evaluate(() => navigator.clipboard.readText())) === "50200096561601");
  await cust.click("#copyUpi");
  check("pay: UPI ID copied", (await cust.evaluate(() => navigator.clipboard.readText())) === UPI.id);
  check("pay: visitor reads it through the public function", log.rpc.find((r) => r.fn === "get_payment_page").auth === "anon");
  await shot(cust, "pay-page", { fullPage: true });
  await noStrayText(cust, "pay page");
  await cust.click('.amount-option:has-text("Another amount")');
  await cust.fill("#otherAmount", "1500");
  check("pay: another amount updates the app link", (await cust.getAttribute("#upiAppLink", "href")).includes("am=1500.00") && (await cust.inputValue("#claimAmount")) === "1500");
  await cust.click('.amount-option:has-text("Advance")');
  await cust.fill("#claimRef", "12");
  await cust.click("#claimSubmit");
  check("pay: bad transaction ID caught", (await text(cust, "#claimError")).includes("UPI transaction ID"));
  await cust.fill("#claimRef", "4123 5678 9012");
  await cust.fill("#claimName", "Priya R");
  await cust.click("#claimSubmit");
  await cust.waitForSelector("#claimThanks:not([hidden])");
  const claimCall = log.rpc.filter((r) => r.fn === "report_payment").at(-1);
  check(
    "pay: payment details sent",
    claimCall.auth === "anon" && claimCall.args.p_amount === 3000 && claimCall.args.p_method === "upi" && claimCall.args.p_reference === "412356789012" && claimCall.args.p_payer_name === "Priya R",
    claimCall
  );
  check("pay: shows it is being checked", (await text(cust, "#pMoney")).includes("Being checked₹3,000"));
  await noStrayText(cust, "pay page after sending details");
  await adm.waitForFunction(() => document.querySelectorAll("#claimList .claim-item").length === 1, null, { timeout: 5000 }).catch(() => {});
  check("admin: payment to confirm appears live", (await adm.locator("#claimList .claim-item").count()) === 1 && (await text(adm, "#claimBadge")) === "1" && (await text(adm, "#statClaims")) === "1");
  check("admin: live notice of the payment", (await text(adm, "#toast")).includes("sent a UPI payment of ₹3,000"));
  await cust.fill("#claimAmount", "1000");
  await cust.fill("#claimRef", "412356789012");
  await cust.click("#claimSubmit");
  await cust.waitForSelector("#claimError:not([hidden])");
  check("pay: same transaction ID refused", (await text(cust, "#claimError")) === "This transaction ID has already been sent to us.");
  await adm.locator("#claimList .claim-item").getByRole("button", { name: "Confirm received" }).click();
  await adm.click('#confirmDialog button[value="confirm"]');
  await adm.waitForFunction(() => document.querySelectorAll("#claimList .claim-item").length === 0, null, { timeout: 5000 }).catch(() => {});
  check("admin: confirming adds the UPI payment", db.payments.filter((p) => p.booking_id === booking.id).length === 2 && log.rpc.at(-1).fn === "accept_payment_claim");
  await adm.waitForFunction(() => document.querySelector("#bookingRows").textContent.includes("Confirmed"), null, { timeout: 5000 }).catch(() => {});
  check("admin: advance paid, booking confirmed automatically", booking.status === "confirmed");
  await cust.reload();
  await cust.waitForSelector("#payContent:not([hidden])");
  check("pay: confirmed payment shown", (await text(cust, "#pMoney")).includes("Paid₹5,000") && (await text(cust, "#pMoney")).includes("Balance due₹17,000"));
  options = await cust.locator("#amountOptions .amount-option").allTextContents();
  check("pay: advance done, full balance offered", JSON.stringify(options) === JSON.stringify(["Full balance: ₹17,000", "Another amount"]), options);
  await cust.click('.amount-option:has-text("Another amount")');
  await cust.fill("#otherAmount", "2000");
  await cust.check('input[name="claimMethod"][value="bank_transfer"]');
  check("pay: bank transfer asks for the bank reference", (await text(cust, "#claimRefLabel")) === "Bank reference number (UTR) *" && (await text(cust, "#claimNote")).includes("bank app or SMS"));
  await cust.fill("#claimRef", "12");
  await cust.click("#claimSubmit");
  check("pay: bad bank reference caught", (await text(cust, "#claimError")).includes("reference number (UTR) of your bank transfer"));
  await cust.fill("#claimRef", "hdfcn52026120212345");
  await cust.click("#claimSubmit");
  await cust.waitForSelector("#claimThanks:not([hidden])");
  const bankCall = log.rpc.filter((r) => r.fn === "report_payment").at(-1);
  check("pay: bank transfer sent", bankCall.args.p_method === "bank_transfer" && bankCall.args.p_reference === "HDFCN52026120212345" && bankCall.args.p_amount === 2000, bankCall);
  check("pay: thank-you names the bank transfer", (await text(cust, "#claimThanks")).includes("bank transfer ref HDFCN52026120212345"));
  check("pay: form goes back to UPI", (await cust.isChecked('input[name="claimMethod"][value="upi"]')) && (await text(cust, "#claimRefLabel")) === "UPI transaction ID (UTR) *");
  await adm.waitForFunction(() => document.querySelectorAll("#claimList .claim-item").length === 1, null, { timeout: 5000 }).catch(() => {});
  check("admin: bank transfer shown as such", (await text(adm, "#claimList .claim-item")).includes("Bank transfer ref HDFCN52026120212345") && (await text(adm, "#toast")).includes("sent a bank transfer of ₹2,000"));
  await adm.locator("#claimList .claim-item").getByRole("button", { name: "Not received" }).click();
  await adm.click('#confirmDialog button[value="confirm"]');
  await adm.waitForFunction(() => document.querySelectorAll("#claimList .claim-item").length === 0, null, { timeout: 5000 }).catch(() => {});
  check("admin: payment marked not received", db.payment_claims.find((c) => c.upi_reference === "HDFCN52026120212345").status === "rejected" && db.payments.filter((p) => p.booking_id === booking.id).length === 2);

  // ===== Bill =====
  const bill = trackErrors(await ctx.newPage(), "bill");
  await bill.goto(`${SITE}/bill.html?id=${booking.id}`);
  await bill.waitForSelector("#bill:not([hidden])");
  check("bill: number, customer and items", (await text(bill, "#bMeta")).includes("Bill no." + booking.booking_no) && (await text(bill, "#bCustomer")).includes("Priya Raman") && (await text(bill, "#bItems")).includes("Hotel, 2 rooms x 3 nights") && (await text(bill, "#bItems")).includes("Total₹22,000"));
  const billPayments = await bill.locator("#bPayments tbody tr").allTextContents();
  check("bill: payments listed", billPayments.length === 2 && billPayments.some((r) => r.includes("CashReceipt 12₹2,000")) && billPayments.some((r) => r.includes("UPI412356789012₹3,000")), billPayments);
  check("bill: balance due", (await text(bill, "#bSummary")).includes("Balance due₹17,000"));
  check(
    "bill: UPI QR for the balance",
    (await bill.isVisible("#bPay")) && (await bill.locator("#bQr").evaluate((img) => img.naturalWidth > 50)) && (await text(bill, "#bPayTitle")) === "Pay the balance of ₹17,000 by UPI" && (await text(bill, "#bUpiId")) === UPI.id
  );
  check("bill: GST number, plain bill without GST", (await text(bill, "#bGstin")) === "GSTIN: 33AXQPV6074Q1ZB" && (await text(bill, "#bTitle")) === "BILL" && !(await text(bill, "#bItems")).includes("GST"));
  const billBank = await text(bill, "#bBankDetails");
  check("bill: company bank details", ["Unique Tours And Travels", "HDFC Bank", "50200096561601", "Ponnamaravathy & HDFC0005068", "HDFCINBB"].every((part) => billBank.includes(part)), billBank);
  check("bill: amount in words", (await text(bill, "#bWords")) === "Amount in wordsRupees Twenty Two Thousand Only");
  check("bill: signatory and E&OE", (await text(bill, ".bill-sign")).includes("For Unique Tours and Travels") && (await text(bill, ".bill-foot")).includes("E. & O.E."));
  check("bill: owner and phones", (await text(bill, "#bOwner")) === "Proprietor: Vijay K" && (await text(bill, "#bContacts")) === "+91 97869 66512 / +91 97869 66612");
  check("bill: PDF gets a helpful name", (await bill.title()) === `Bill ${booking.booking_no} - Priya Raman` && (await bill.isEnabled("#printButton")));
  await shot(bill, "bill", { fullPage: true });
  await noStrayText(bill, "bill");
  await bill.emulateMedia({ media: "print" });
  check("bill: toolbar not printed", await bill.isHidden(".bill-toolbar"));
  await shot(bill, "bill-print", { fullPage: true });

  // Fully paid
  await adm.locator("#bookingRows tr").filter({ hasText: booking.booking_no }).getByRole("button", { name: "Open" }).click();
  check("admin: suggestion is the balance", (await adm.inputValue("#payAmount")) === "17000");
  await adm.selectOption("#payMethod", "bank_transfer");
  await adm.click("#savePayment");
  await adm.waitForFunction(() => document.getElementById("bvMoney").textContent.includes("Nothing due"), null, { timeout: 5000 }).catch(() => {});
  check("admin: fully paid", (await text(adm, "#bvMoney")).includes("Nothing due"));
  await cust.reload();
  await cust.waitForSelector("#payContent:not([hidden])");
  check("pay: fully paid message, no payment form", (await cust.isVisible("#paidSection")) && (await cust.isHidden("#paySection")) && (await cust.isHidden("#claimSection")));
  // Delete a payment, then the booking
  await adm.locator("#bvPayments tr", { hasText: "Bank transfer" }).getByRole("button", { name: /Delete payment/ }).click();
  await adm.click('#confirmDialog button[value="confirm"]');
  await adm.waitForFunction(() => document.getElementById("bvMoney").textContent.includes("Balance₹17,000"), null, { timeout: 5000 }).catch(() => {});
  check("admin: delete a payment", db.payments.filter((p) => p.booking_id === booking.id).length === 2);
  await adm.click("#bookingView .close-btn");

  // New booking from scratch
  await adm.click("#addBooking");
  await adm.fill("#bkName", "Walk-in Customer");
  await adm.fill("#bkPhone", "8123456789");
  await adm.fill("#bkTrip", "Ooty day trip");
  await itemRows.nth(0).locator(".item-desc").fill("Car with driver");
  await itemRows.nth(0).locator(".item-rate").fill("3500");
  await adm.click("#saveBooking");
  await adm.waitForFunction(() => document.getElementById("bookingView").open, null, { timeout: 5000 }).catch(() => {});
  const walkIn = db.bookings.find((b) => b.customer_name === "Walk-in Customer");
  check("admin: new booking without an enquiry", walkIn && /-0002$/.test(walkIn.booking_no) && walkIn.total_amount === 3500 && walkIn.enquiry_id === null);
  await adm.click("#deleteBooking");
  await adm.click('#confirmDialog button[value="confirm"]');
  await waitDialogClosed(adm, "bookingView");
  check("admin: delete booking", !db.bookings.some((b) => b.customer_name === "Walk-in Customer") && (await adm.locator("#bookingRows tr").count()) === 1);
  await adm.click('.nav-item[data-panel="overview"]');
  await adm.locator("#enquiryRows tr").filter({ hasText: "Priya Raman" }).getByRole("button", { name: "View" }).click();
  check("admin: enquiry now links to its booking", (await text(adm, "#bookFromEnquiry")).includes(`View booking ${booking.booking_no}`));
  await adm.click("#bookFromEnquiry");
  await adm.waitForFunction(() => document.getElementById("bookingView").open, null, { timeout: 5000 }).catch(() => {});
  check("admin: View booking opens it", (await text(adm, "#bookingViewTitle")).includes(booking.booking_no));
  await adm.click("#bookingView .close-btn");

  // ===== GST: booking form, tax invoice and the customer's page =====
  await adm.click("#addBooking");
  await adm.waitForFunction(() => document.getElementById("bookingDialog").open);
  check("admin: no GST by default, GST details hidden", (await adm.inputValue("#bkGstRate")) === "0" && (await adm.isHidden("#bkPlace")) && (await adm.inputValue("#bkSac")) === "998555");
  await adm.fill("#bkName", "Acme Travels Pvt Ltd");
  await adm.fill("#bkPhone", "9443012345");
  await adm.fill("#bkTrip", "Kerala backwaters, 3 days");
  await adm.fill("#bkAddress", "12 MG Road\nKochi 682016");
  await itemRows.nth(0).locator(".item-desc").fill("Tour package, 2 adults");
  await itemRows.nth(0).locator(".item-rate").fill("23000");
  await adm.selectOption("#bkGstRate", "5");
  check("admin: GST details appear", (await adm.isVisible("#bkPlace")) && (await adm.inputValue("#bkPlace")) === "33" && (await adm.inputValue("#bkGstMode")) === "inclusive");
  let gstTotals = await text(adm, "#bkTotals");
  check(
    "admin: 5% GST included: CGST + SGST",
    gstTotals.includes("Taxable value₹21,904.76") && gstTotals.includes("CGST @ 2.5%₹547.62") && gstTotals.includes("SGST @ 2.5%₹547.62") && gstTotals.includes("Total (incl. GST)₹23,000"),
    gstTotals
  );
  await adm.selectOption("#bkGstMode", "exclusive");
  gstTotals = await text(adm, "#bkTotals");
  check("admin: 5% GST added on top", gstTotals.includes("Taxable value₹23,000") && gstTotals.includes("CGST @ 2.5%₹575") && gstTotals.includes("Total₹24,150"), gstTotals);
  await adm.fill("#bkGstin", "32aabcu9603r1zx");
  check("admin: customer GSTIN picks their state: IGST", (await adm.inputValue("#bkPlace")) === "32" && (await text(adm, "#bkTotals")).includes("IGST @ 5%₹1,150"));
  await adm.fill("#bkSac", "99");
  await adm.click("#saveBooking");
  check("admin: bad SAC code refused", (await dialogOpen(adm, "bookingDialog")) && !db.bookings.some((b) => b.customer_name === "Acme Travels Pvt Ltd"));
  await adm.fill("#bkSac", "998555");
  await adm.fill("#bkAdvance", "24150");
  await adm.locator("#bookingDialog").screenshot({ path: path.join(OUT, "admin-booking-form-gst.png") });
  await adm.click("#saveBooking");
  await adm.waitForFunction(() => document.getElementById("bookingView").open, null, { timeout: 5000 }).catch(() => {});
  const gstBooking = db.bookings.find((b) => b.customer_name === "Acme Travels Pvt Ltd");
  check(
    "admin: GST booking saved",
    gstBooking && gstBooking.gst_rate === 5 && gstBooking.gst_inclusive === false && gstBooking.place_of_supply === "32" && gstBooking.customer_gstin === "32AABCU9603R1ZX" && gstBooking.sac_code === "998555" &&
      gstBooking.customer_address === "12 MG Road\nKochi 682016" && gstBooking.igst_amount === 1150 && gstBooking.total_amount === 24150,
    gstBooking
  );
  check("admin: booking view shows GST", (await text(adm, "#bvSummary")).includes("5%, added to the rates: IGST @ 5% ₹1,150 (32 - Kerala)") && (await text(adm, "#bvMoney")).includes("Total₹24,150"));
  const gstWa = decodeURIComponent((await adm.locator("#bvShare a").first().getAttribute("href")).split("text=")[1]);
  check("admin: WhatsApp total says GST is included", gstWa.includes("Total: ₹24,150 (incl. GST)") && gstWa.includes("pay by UPI or bank transfer"), gstWa);
  await noStrayText(adm, "admin GST booking view", "#bookingView");

  await bill.emulateMedia({ media: "screen" });
  await bill.goto(`${SITE}/bill.html?id=${gstBooking.id}`);
  await bill.waitForSelector("#bill:not([hidden])");
  const invoiceMeta = await text(bill, "#bMeta");
  check(
    "bill: tax invoice with place of supply",
    (await text(bill, "#bTitle")) === "TAX INVOICE" && invoiceMeta.includes("Invoice no." + gstBooking.booking_no) && invoiceMeta.includes("Place of supply32 - Kerala") && invoiceMeta.includes("Reverse chargeNo"),
    invoiceMeta
  );
  const invoiceItems = await text(bill, "#bItems");
  check(
    "bill: SAC, taxable value and IGST",
    invoiceItems.includes("SAC") && invoiceItems.includes("998555") && invoiceItems.includes("Taxable value₹23,000") && invoiceItems.includes("IGST @ 5%₹1,150") && invoiceItems.includes("Total₹24,150"),
    invoiceItems
  );
  check("bill: customer GSTIN and address", (await text(bill, "#bCustomer")).includes("GSTIN: 32AABCU9603R1ZX") && (await text(bill, "#bCustomer")).includes("Kochi 682016"));
  check("bill: invoice amount in words", (await text(bill, "#bWords")) === "Amount in wordsRupees Twenty Four Thousand One Hundred Fifty Only");
  check("bill: invoice file name", (await bill.title()) === `Invoice ${gstBooking.booking_no} - Acme Travels Pvt Ltd`);
  await shot(bill, "bill-tax-invoice", { fullPage: true });
  await noStrayText(bill, "tax invoice");

  await cust.goto(`${SITE}/pay.html?t=${gstBooking.payment_token}`);
  await cust.waitForSelector("#payContent:not([hidden])");
  const payGst = await text(cust, "#pItems");
  check("pay: GST added on top shown to the customer", payGst.includes("Amount before GST₹23,000") && payGst.includes("IGST @ 5%₹1,150") && payGst.includes("Total₹24,150"), payGst);

  // Edit it: rates including GST, customer in Tamil Nadu.
  await adm.click("#editBooking");
  await adm.waitForFunction(() => document.getElementById("bookingDialog").open);
  check(
    "admin: edit form keeps the GST settings",
    (await adm.inputValue("#bkGstRate")) === "5" && (await adm.inputValue("#bkGstMode")) === "exclusive" && (await adm.inputValue("#bkPlace")) === "32" && (await adm.inputValue("#bkGstin")) === "32AABCU9603R1ZX"
  );
  await adm.fill("#bkGstin", "");
  await adm.selectOption("#bkPlace", "33");
  await adm.selectOption("#bkGstMode", "inclusive");
  await adm.fill("#bkAdvance", "5000");
  await adm.click("#saveBooking");
  await waitDialogClosed(adm, "bookingDialog");
  check("admin: changed to GST included", gstBooking.total_amount === 23000 && gstBooking.cgst_amount === 547.62 && gstBooking.taxable_amount === 21904.76 && gstBooking.customer_gstin === null, gstBooking);
  await cust.reload();
  await cust.waitForSelector("#payContent:not([hidden])");
  const payIncl = await text(cust, "#pItems");
  check("pay: GST included shown to the customer", payIncl.includes("Total (incl. GST)₹23,000") && payIncl.includes("Includes CGST @ 2.5%: ₹547.62, SGST @ 2.5%: ₹547.62"), payIncl);
  await shot(cust, "pay-page-gst", { fullPage: true });
  await noStrayText(cust, "pay page with GST");
  await bill.reload();
  await bill.waitForSelector("#bill:not([hidden])");
  const invoiceIncl = await text(bill, "#bItems");
  check(
    "bill: GST included, CGST + SGST",
    invoiceIncl.includes("Rate (incl. GST)") && invoiceIncl.includes("Taxable value₹21,904.76") && invoiceIncl.includes("CGST @ 2.5%₹547.62") && invoiceIncl.includes("SGST @ 2.5%₹547.62") && invoiceIncl.includes("Total₹23,000"),
    invoiceIncl
  );
  check("bill: place of supply Tamil Nadu", (await text(bill, "#bMeta")).includes("Place of supply33 - Tamil Nadu"));
  await adm.click("#bookingView .close-btn");

  // ===== Places (regression) =====
  await adm.click('.nav-item[data-panel="places"]');
  check("admin: 18 places", (await adm.locator("#placeList .item-card").count()) === 18);
  await adm.click("#addPlace");
  await adm.fill("#placeName", "Rameswaram");
  await adm.selectOption("#placeState", "Tamil Nadu");
  await adm.fill("#placeLocation", "Ramanathapuram");
  await adm.fill("#placeDescription", "Island temple town with the Ramanathaswamy Temple corridors, the Pamban Bridge and Dhanushkodi.");
  await adm.setInputFiles("#placePhotoFile", bigUpload);
  await adm.click("#savePlace");
  await sleep(150);
  await adm.keyboard.press("Escape");
  await adm.keyboard.press("Escape");
  check("admin: can't close while the photo uploads", await dialogOpen(adm, "placeDialog"));
  await waitDialogClosed(adm, "placeDialog");
  const upload = log.uploads.at(-1);
  check("admin: photo resized to 1600px and uploaded", upload && upload.type === "image/jpeg" && jpegWidth(uploads.get(upload.key).body) === 1600);
  await pub.waitForFunction(() => [...document.querySelectorAll(".place-card h3")].some((h) => h.textContent === "Rameswaram"), null, { timeout: 5000 }).catch(() => {});
  check("public: new place appears live", (await pub.locator(".place-card h3", { hasText: "Rameswaram" }).count()) === 1);
  await adm.click("#addPlace");
  await adm.fill("#placeName", "Typed but not saved");
  await adm.locator("#placeName").press("Enter");
  check("admin: Enter in a field doesn't discard the form", (await dialogOpen(adm, "placeDialog")) && (await adm.inputValue("#placeName")) === "Typed but not saved");
  await adm.click("#placeDialog [data-close].btn");
  await adm.locator("#placeList .item-card", { hasText: "Rameswaram" }).getByRole("button", { name: "Delete" }).click();
  await adm.click('#confirmDialog button[value="confirm"]');
  await adm.waitForFunction(() => document.querySelectorAll("#placeList .item-card").length === 18);
  check("admin: deleting a place removes its photo", log.removes.includes(upload.key));

  // ===== Access rules seen from a visitor =====
  const visitorBookings = await pub.evaluate(async (supa) => {
    const r = await fetch(`${supa}/rest/v1/bookings?select=*`, { headers: { apikey: window.SITE_CONFIG.supabaseKey } });
    return r.status;
  }, SUPA);
  check("visitor can't list bookings", visitorBookings === 401);

  // ===== No UPI set up / no admin login =====
  const plain = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await setup(plain, { payments: false });
  const p = trackErrors(await plain.newPage(), "plain");
  await p.goto(link);
  await p.waitForSelector("#payContent:not([hidden])");
  await noStrayText(p, "pay page without payment details");
  check(
    "pay without payment details: says so and gives the phone numbers",
    (await p.isVisible("#payMissing")) && (await text(p, "#payMissing")).includes("+91 97869 66512") && (await p.isHidden("#upiBox")) && (await p.isHidden("#bankBox")) && (await p.isHidden("#claimSection"))
  );
  await p.goto(`${SITE}/pay.html?t=${crypto.randomUUID()}`);
  await p.waitForSelector("#payInvalid:not([hidden])");
  check("pay: unknown link explained with phone numbers", (await p.locator("#invalidContacts a").count()) === 2);
  await p.goto(`${SITE}/pay.html?t=not-a-token`);
  await p.waitForSelector("#payInvalid:not([hidden])");
  check("pay: malformed link explained", await p.isVisible("#payInvalid"));
  await p.goto(`${SITE}/bill.html?id=${booking.id}`);
  await p.waitForFunction(() => document.getElementById("billMessage").textContent.includes("sign in"));
  check("bill: needs the admin login", (await text(p, "#billMessage")).includes("Please sign in to the admin portal first") && (await p.isHidden("#bill")));

  // ===== Mobile =====
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await setup(mobile, { payments: true });
  const m = trackErrors(await mobile.newPage(), "mobile");
  await m.goto(SITE + "/index.html");
  await m.waitForSelector(".place-card:not(.skeleton)");
  const mBtn = await m.locator(".admin-login").boundingBox();
  check("mobile: Admin Login top-right", mBtn && mBtn.x + mBtn.width > 300 && mBtn.y < 50, mBtn);
  check("mobile: no sideways scroll", (await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await m.locator("#reviews").scrollIntoViewIfNeeded();
  await m.click("#writeReview");
  await m.locator("#reviewForm").screenshot({ path: path.join(OUT, "mobile-review-form.png") });
  check("mobile: review form fits", (await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await m.goto(link);
  await m.waitForSelector("#payContent:not([hidden])");
  check("mobile: pay page fits", (await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await shot(m, "mobile-pay", { fullPage: true });
  await m.setViewportSize({ width: 320, height: 700 });
  check("mobile 320px: pay page fits", (await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await m.setViewportSize({ width: 390, height: 844 });
  await m.goto(SITE + "/admin.html");
  await m.waitForSelector("#loginView:not([hidden])");
  await m.fill("#loginEmail", ADMIN.email);
  await m.fill("#loginPassword", ADMIN.password);
  await m.click("#loginSubmit");
  await m.waitForSelector("#enquiryRows tr");
  await m.click('.nav-item[data-panel="bookings"]');
  await m.waitForSelector("#bookingRows tr");
  check("mobile admin: bookings fit", (await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await m.locator("#bookingRows tr").first().getByRole("button", { name: "Open" }).click();
  await m.waitForFunction(() => document.getElementById("bookingView").open);
  await shot(m, "mobile-admin-booking", { fullPage: false });
  await m.click("#bookingView .close-btn");
  await m.click("#addBooking");
  await m.waitForFunction(() => document.getElementById("bookingDialog").open);
  await shot(m, "mobile-admin-booking-form", { fullPage: false });

  check("no JavaScript errors", errors.length === 0, errors.slice(0, 5));
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed  (screenshots: ${OUT})`);
  process.exit(failed.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
