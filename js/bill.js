/* Printable bill for one booking (admin only: uses the admin portal's login). */
(function () {
  "use strict";

  const { config, db, el, formatDate, formatMoney, upiUri, businessPhones, todayString } = window.App;
  const $ = (id) => document.getElementById(id);
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const METHODS = { upi: "UPI", cash: "Cash", bank_transfer: "Bank transfer", card: "Card", other: "Other" };
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const bookingId = new URLSearchParams(location.search).get("id") || "";

  function message(text, linkToLogin) {
    $("billMessage").replaceChildren(text, ...(linkToLogin ? [" ", el("a", { href: "admin.html" }, "Open the admin portal")] : []));
    $("billMessage").hidden = false;
    $("bill").hidden = true;
  }

  async function load() {
    if (!UUID.test(bookingId)) {
      message("This bill link is not valid.");
      return;
    }
    const { data: sessionData } = await db.auth.getSession();
    if (!sessionData.session) {
      message("Please sign in to the admin portal first, then open the bill again.", true);
      return;
    }
    const [bookingResult, paymentsResult] = await Promise.all([
      db.from("bookings").select("*").eq("id", bookingId).maybeSingle(),
      db.from("payments").select("*").eq("booking_id", bookingId).order("paid_on").order("created_at"),
    ]);
    if (bookingResult.error || paymentsResult.error) {
      console.error(bookingResult.error || paymentsResult.error);
      message("We couldn't load this bill. Please check your connection and refresh the page.");
      return;
    }
    if (!bookingResult.data) {
      message("Bill not found. It may have been deleted, or this account can't see bookings.", true);
      return;
    }
    render(bookingResult.data, paymentsResult.data);
  }

  function render(booking, payments) {
    const business = config.business;
    document.title = `Bill ${booking.booking_no} - ${booking.customer_name}`;

    $("bBusiness").textContent = business.name;
    $("bOwner").textContent = business.owner ? `Proprietor: ${business.owner}` : "";
    $("bContacts").textContent = [businessPhones().join(" / "), business.email].filter(Boolean).join(" · ");
    $("bAddress").textContent = business.address || "";
    $("bNo").textContent = booking.booking_no;
    $("bDate").textContent = formatDate(todayString());
    $("bBooked").textContent = formatDate(booking.created_at);

    // replaceChildren() would print a null as the text "null", so leave out missing lines.
    $("bCustomer").replaceChildren(
      ...[el("strong", {}, booking.customer_name), el("span", {}, "Mobile: " + booking.customer_phone), booking.customer_email ? el("span", {}, booking.customer_email) : null].filter(Boolean)
    );
    const dates = [booking.travel_date, booking.return_date].filter(Boolean).map((d) => formatDate(d)).join(" to ");
    $("bTrip").replaceChildren(
      ...[
        el("strong", {}, booking.trip_name),
        dates ? el("span", {}, "Dates: " + dates) : null,
        booking.travellers ? el("span", {}, "Travellers: " + booking.travellers) : null,
      ].filter(Boolean)
    );

    const items = booking.items || [];
    const subtotal = items.reduce((sum, item) => sum + round2(item.quantity * item.rate), 0);
    $("bItems").replaceChildren(
      el(
        "thead",
        {},
        el("tr", {}, el("th", { class: "idx" }, "#"), el("th", {}, "Description"), el("th", { class: "num" }, "Qty"), el("th", { class: "num" }, "Rate"), el("th", { class: "num" }, "Amount"))
      ),
      el(
        "tbody",
        {},
        items.map((item, i) =>
          el(
            "tr",
            {},
            el("td", { class: "idx" }, String(i + 1)),
            el("td", {}, item.description),
            el("td", { class: "num" }, String(item.quantity)),
            el("td", { class: "num" }, formatMoney(item.rate)),
            el("td", { class: "num" }, formatMoney(round2(item.quantity * item.rate)))
          )
        )
      ),
      el(
        "tfoot",
        {},
        Number(booking.discount) > 0
          ? [
              el("tr", {}, el("td", { colspan: "4" }, "Subtotal"), el("td", { class: "num" }, formatMoney(subtotal))),
              el("tr", {}, el("td", { colspan: "4" }, "Discount"), el("td", { class: "num" }, "− " + formatMoney(booking.discount))),
            ]
          : null,
        el("tr", { class: "grand" }, el("td", { colspan: "4" }, "Total"), el("td", { class: "num" }, formatMoney(booking.total_amount)))
      )
    );

    const paid = round2(payments.reduce((sum, p) => sum + Number(p.amount), 0));
    const balance = round2(Number(booking.total_amount) - paid);
    $("bPaymentsSection").hidden = payments.length === 0;
    $("bPayments").replaceChildren(
      el("thead", {}, el("tr", {}, el("th", {}, "Date"), el("th", {}, "Paid by"), el("th", {}, "Reference"), el("th", { class: "num" }, "Amount"))),
      el(
        "tbody",
        {},
        payments.map((p) =>
          el(
            "tr",
            {},
            el("td", {}, formatDate(p.paid_on)),
            el("td", {}, METHODS[p.method] || p.method),
            el("td", {}, p.reference || "—"),
            el("td", { class: "num" }, formatMoney(p.amount))
          )
        )
      )
    );

    $("bSummary").replaceChildren(
      el(
        "dl",
        {},
        el("dt", {}, "Total"),
        el("dd", {}, formatMoney(booking.total_amount)),
        el("dt", {}, "Paid"),
        el("dd", {}, formatMoney(paid)),
        el("dt", { class: "due" }, balance > 0 ? "Balance due" : "Balance"),
        el("dd", { class: "due" }, balance > 0 ? formatMoney(balance) : "Fully paid")
      )
    );

    const uri = balance > 0 ? upiUri(balance, `Booking ${booking.booking_no}`) : null;
    $("bPay").hidden = !uri;
    if (uri) {
      const qr = window.qrcode(0, "M");
      qr.addData(uri);
      qr.make();
      $("bQr").src = qr.createDataURL(4, 2);
      $("bQr").alt = `UPI QR code to pay the balance of ${formatMoney(balance)}`;
      $("bPayTitle").textContent = `Pay the balance of ${formatMoney(balance)} by UPI`;
      $("bUpiId").textContent = business.upiId;
    }

    $("billMessage").hidden = true;
    $("bill").hidden = false;
    $("printButton").disabled = false;
  }

  $("printButton").addEventListener("click", () => window.print());
  load();
})();
