/* Printable bill / tax invoice for one booking (admin only: uses the admin portal's login). */
(function () {
  "use strict";

  const { config, db, el, formatDate, formatMoney, upiQrText, qrDataUrl, businessUpi, bankDetails, businessPhones, todayString, stateLabel, gstLines } = window.App;
  const $ = (id) => document.getElementById(id);
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const METHODS = { upi: "UPI", cash: "Cash", bank_transfer: "Bank transfer", card: "Card", other: "Other" };
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const bookingId = new URLSearchParams(location.search).get("id") || "";

  // ---- Amount in words, Indian style: "Rupees One Lakh Twenty Thousand Only" ----
  const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const belowHundred = (n) => (n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : ""));
  const belowThousand = (n) => [n >= 100 ? ONES[Math.floor(n / 100)] + " Hundred" : "", n % 100 ? belowHundred(n % 100) : ""].filter(Boolean).join(" ");
  function numberInWords(n) {
    if (n === 0) return "Zero";
    const crore = Math.floor(n / 1e7);
    const lakh = Math.floor((n % 1e7) / 1e5);
    const thousand = Math.floor((n % 1e5) / 1000);
    const rest = n % 1000;
    return [
      crore ? numberInWords(crore) + " Crore" : "",
      lakh ? belowHundred(lakh) + " Lakh" : "",
      thousand ? belowHundred(thousand) + " Thousand" : "",
      rest ? belowThousand(rest) : "",
    ]
      .filter(Boolean)
      .join(" ");
  }
  function amountInWords(amount) {
    const paise = Math.round(Number(amount) * 100);
    const rupees = Math.floor(paise / 100);
    return `Rupees ${numberInWords(rupees)}${paise % 100 ? " and " + belowHundred(paise % 100) + " Paise" : ""} Only`;
  }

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
    const taxes = gstLines(booking);
    const taxInvoice = taxes.length > 0;
    const inclusive = booking.gst_inclusive !== false;
    document.title = `${taxInvoice ? "Invoice" : "Bill"} ${booking.booking_no} - ${booking.customer_name}`;

    $("bBusiness").textContent = business.name;
    $("bOwner").textContent = business.owner ? `Proprietor: ${business.owner}` : "";
    $("bAddress").textContent = business.address || "";
    $("bContacts").textContent = [businessPhones().join(" / "), business.email].filter(Boolean).join(" · ");
    $("bGstin").textContent = business.gstin ? `GSTIN: ${business.gstin}` : "";
    $("bSignName").textContent = business.name;

    $("bTitle").textContent = taxInvoice ? "TAX INVOICE" : "BILL";
    const meta = [
      [taxInvoice ? "Invoice no." : "Bill no.", booking.booking_no],
      [taxInvoice ? "Invoice date" : "Bill date", formatDate(todayString())],
      ["Booked on", formatDate(booking.created_at)],
      taxInvoice ? ["Place of supply", stateLabel(booking.place_of_supply)] : null,
      taxInvoice ? ["Reverse charge", "No"] : null,
    ].filter(Boolean);
    $("bMeta").replaceChildren(...meta.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]));

    // replaceChildren() would print a null as the text "null", so leave out missing lines.
    $("bCustomer").replaceChildren(
      ...[
        el("strong", {}, booking.customer_name),
        booking.customer_address ? el("span", { class: "address" }, booking.customer_address) : null,
        el("span", {}, "Mobile: " + booking.customer_phone),
        booking.customer_email ? el("span", {}, booking.customer_email) : null,
        booking.customer_gstin ? el("span", {}, "GSTIN: " + booking.customer_gstin) : null,
      ].filter(Boolean)
    );
    const dates = [booking.travel_date, booking.return_date].filter(Boolean).map((d) => formatDate(d)).join(" to ");
    $("bTrip").replaceChildren(
      ...[
        el("strong", {}, booking.trip_name),
        dates ? el("span", {}, "Dates: " + dates) : null,
        booking.travellers ? el("span", {}, "Travellers: " + booking.travellers) : null,
      ].filter(Boolean)
    );

    // Items. With GST included in the rates, the column headings say so.
    const items = booking.items || [];
    const subtotal = items.reduce((sum, item) => sum + round2(item.quantity * item.rate), 0);
    const showSac = taxInvoice && booking.sac_code;
    const incl = taxInvoice && inclusive ? " (incl. GST)" : "";
    const columns = ["#", "Description", showSac ? "SAC" : null, "Qty", "Rate" + incl, "Amount" + incl].filter(Boolean);
    const span = String(columns.length - 1);
    const line = (label, value, cls) => el("tr", { class: cls || null }, el("td", { colspan: span }, label), el("td", { class: "num" }, value));
    const foot = [];
    if (Number(booking.discount) > 0) {
      foot.push(line("Subtotal" + incl, formatMoney(subtotal)), line("Discount", "− " + formatMoney(booking.discount)));
    }
    if (taxInvoice) foot.push(line("Taxable value", formatMoney(booking.taxable_amount)), ...taxes.map(([label, amount]) => line(label, formatMoney(amount))));
    foot.push(line("Total", formatMoney(booking.total_amount), "grand"));
    $("bItems").replaceChildren(
      el("thead", {}, el("tr", {}, columns.map((name, i) => el("th", { class: i === 0 ? "idx" : i >= columns.length - 3 ? "num" : null }, name)))),
      el(
        "tbody",
        {},
        items.map((item, i) =>
          el(
            "tr",
            {},
            [
              el("td", { class: "idx" }, String(i + 1)),
              el("td", {}, item.description),
              showSac ? el("td", {}, booking.sac_code) : null,
              el("td", { class: "num" }, String(item.quantity)),
              el("td", { class: "num" }, formatMoney(item.rate)),
              el("td", { class: "num" }, formatMoney(round2(item.quantity * item.rate))),
            ].filter(Boolean)
          )
        )
      ),
      el("tfoot", {}, foot)
    );
    $("bWords").replaceChildren(el("span", {}, "Amount in words"), amountInWords(booking.total_amount));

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

    // How to pay the balance: bank details and the UPI QR code.
    const bank = bankDetails();
    $("bBank").hidden = !bank;
    if (bank) {
      const rows = [
        ["A/C holder's name", bank.accountName],
        ["Bank", bank.bankName],
        ["A/C no.", bank.accountNumber],
        ["Branch & IFSC", [bank.branch, bank.ifsc].filter(Boolean).join(" & ")],
        ["SWIFT code", bank.swift],
      ].filter(([, value]) => value);
      $("bBankDetails").replaceChildren(...rows.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]));
    }
    const qrText = balance > 0 ? upiQrText() : null;
    $("bPay").hidden = !qrText;
    if (qrText) {
      const upiId = business.upiId || (businessUpi() || {}).vpa || "";
      $("bQr").src = qrDataUrl(qrText, 4, 2);
      $("bQr").alt = `UPI QR code for ${business.upiName || business.name}`;
      $("bPayTitle").textContent = `Pay the balance of ${formatMoney(balance)} by UPI`;
      $("bUpiId").textContent = upiId;
      $("bUpiIdLine").hidden = !upiId;
    }

    $("billMessage").hidden = true;
    $("bill").hidden = false;
    $("printButton").disabled = false;
  }

  $("printButton").addEventListener("click", () => window.print());
  load();
})();
