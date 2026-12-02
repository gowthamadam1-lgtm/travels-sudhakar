/* Customer payment page: shows one booking (found by the secret link) and lets the customer pay by UPI or bank transfer. */
(function () {
  "use strict";

  const { config, db, el, showToast, formatDate, formatMoney, upiUri, businessUpi, upiQrText, qrDataUrl, bankDetails, gstLines, businessPhones, telLink } =
    window.App;
  const $ = (id) => document.getElementById(id);
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const token = new URLSearchParams(location.search).get("t") || "";
  const round2 = (n) => Math.round(Number(n) * 100) / 100;

  // Ways to pay that are set up in config.js.
  const qrText = upiQrText();
  const bank = bankDetails();
  const methods = [qrText ? "upi" : null, bank ? "bank_transfer" : null].filter(Boolean);
  const typedUpiId = config.business.upiId || (businessUpi() || {}).vpa || "";
  const METHOD_TEXT = {
    upi: {
      label: "UPI transaction ID (UTR) *",
      placeholder: "e.g. 412356789012",
      note: "Find the transaction ID in your UPI app's history. It's usually called “UPI Ref No.”, “UTR” or “Transaction ID”.",
      error: "Please enter the UPI transaction ID (UTR) from your payment app. It's usually a 12-digit number.",
      name: "UPI",
    },
    bank_transfer: {
      label: "Bank reference number (UTR) *",
      placeholder: "e.g. 412356789012",
      note: "Find the reference number in your bank app or SMS. It's called “UTR”, “Reference No.” or “IMPS Ref No.”.",
      error: "Please enter the reference number (UTR) of your bank transfer, from your bank app or SMS.",
      name: "bank transfer",
    },
  };

  let booking = null;
  let payable = 0; // what is still to be paid after payments waiting for confirmation

  document.querySelectorAll('[data-config="owner"]').forEach((node) => (node.textContent = config.business.owner));
  const phoneLinks = () => businessPhones().map((number, i) => [i ? " / " : "", el("a", { href: telLink(number) }, number)]).flat();
  $("helpPhones").replaceChildren(...phoneLinks());
  $("payMissingPhones").replaceChildren(...phoneLinks());
  $("invalidContacts").replaceChildren(...businessPhones().map((number) => el("li", {}, el("span", { "aria-hidden": "true" }, "📞"), el("a", { href: telLink(number) }, number))));

  async function copy(value, label) {
    try {
      await navigator.clipboard.writeText(value);
      showToast(`${label} copied`);
    } catch {
      showToast(`${label}: ${value}`);
    }
  }

  // ---- Ways to pay (the same for every booking) ----------------------------

  $("upiBox").hidden = !qrText;
  $("bankBox").hidden = !bank;
  $("payMissing").hidden = methods.length > 0;
  if (qrText) {
    const image = qrDataUrl(qrText, 6, 4);
    $("upiQr").src = image;
    $("upiQr").alt = `UPI QR code for ${config.business.upiName || config.business.name}`;
    $("saveQr").href = image;
    $("upiId").textContent = typedUpiId;
    $("upiIdRow").hidden = !typedUpiId;
  }
  if (bank) {
    const copyButton = (value, label) =>
      el("button", { type: "button", class: "link-button", "aria-label": `Copy ${label}`, onclick: () => copy(value, label) }, "Copy");
    const rows = [
      ["Account name", bank.accountName],
      ["Account number", [el("strong", { class: "mono" }, bank.accountNumber), " ", copyButton(bank.accountNumber, "Account number")]],
      ["IFSC", [el("strong", { class: "mono" }, bank.ifsc), " ", copyButton(bank.ifsc, "IFSC")]],
      ["Bank", [bank.bankName, bank.branch ? bank.branch + " branch" : ""].filter(Boolean).join(", ")],
      ["SWIFT (from abroad)", bank.swift],
    ].filter(([, value]) => value && value.length);
    $("bankDetails").replaceChildren(...rows.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]));
  }

  // The claim form offers only the ways to pay that are set up.
  $("claimMethods").hidden = methods.length < 2;
  function resetClaimMethod() {
    const radio = document.querySelector(`input[name="claimMethod"][value="${methods[0] || "upi"}"]`);
    radio.checked = true;
    showClaimMethod();
  }
  const claimMethod = () => document.querySelector('input[name="claimMethod"]:checked').value;
  function showClaimMethod() {
    const text = METHOD_TEXT[claimMethod()];
    $("claimRefLabel").textContent = text.label;
    $("claimRef").placeholder = text.placeholder;
    $("claimNote").textContent = text.note;
  }
  $("claimMethods").addEventListener("change", () => {
    showClaimMethod();
    setClaimError("");
  });
  resetClaimMethod();

  // ---- The booking ----------------------------------------------------------

  function show(view) {
    $("payLoading").hidden = view !== "loading";
    $("payInvalid").hidden = view !== "invalid";
    $("payContent").hidden = view !== "content";
  }

  async function load() {
    if (!UUID.test(token)) {
      show("invalid");
      return;
    }
    const { data, error } = await db.rpc("get_payment_page", { p_token: token });
    if (error) {
      console.error("Could not load booking", error);
      $("payInvalidText").textContent = "We couldn't load your booking right now. Please check your connection and refresh the page.";
      show("invalid");
      return;
    }
    if (!data) {
      show("invalid");
      return;
    }
    booking = data;
    render();
    show("content");
  }

  function render() {
    const total = Number(booking.total_amount);
    const paid = Number(booking.amount_paid);
    const awaiting = Number(booking.amount_awaiting_confirmation);
    const balance = round2(total - paid);
    payable = Math.max(round2(balance - awaiting), 0);
    document.title = `Booking ${booking.booking_no} | ${config.business.name}`;

    $("pBookingNo").textContent = booking.booking_no;
    $("bankBookingNo").textContent = booking.booking_no;
    $("pHello").textContent = `Hi ${booking.customer_first_name},`;
    const dates = [booking.travel_date, booking.return_date].filter(Boolean).map((d) => formatDate(d)).join(" – ");
    $("pTrip").replaceChildren(
      "Here are the details of your booking for ",
      el("strong", {}, booking.trip_name),
      dates ? ` (${dates})` : "",
      booking.travellers ? `, ${booking.travellers}` : "",
      "."
    );

    const items = Array.isArray(booking.items) ? booking.items : [];
    const subtotal = items.reduce((sum, item) => sum + round2(item.quantity * item.rate), 0);
    const taxes = gstLines(booking);
    const inclusive = booking.gst_inclusive !== false;
    const line = (label, value, cls) => el("tr", { class: cls || null }, el("td", {}, label), el("td", { class: "num" }, value));
    const foot = [];
    if (Number(booking.discount) > 0) foot.push(line("Subtotal", formatMoney(subtotal)), line("Discount", "− " + formatMoney(booking.discount)));
    if (taxes.length && !inclusive) foot.push(line("Amount before GST", formatMoney(booking.taxable_amount)), ...taxes.map(([label, amount]) => line(label, formatMoney(amount))));
    foot.push(line(taxes.length && inclusive ? "Total (incl. GST)" : "Total", formatMoney(total), "grand"));
    if (taxes.length && inclusive) {
      foot.push(el("tr", { class: "tax-note" }, el("td", { colspan: "2" }, "Includes " + taxes.map(([label, amount]) => `${label}: ${formatMoney(amount)}`).join(", "))));
    }
    $("pItems").replaceChildren(
      el("thead", {}, el("tr", {}, el("th", {}, "Item"), el("th", { class: "num" }, "Amount"))),
      el(
        "tbody",
        {},
        items.map((item) =>
          el(
            "tr",
            {},
            el("td", {}, item.description, el("small", {}, `${item.quantity} × ${formatMoney(item.rate)}`)),
            el("td", { class: "num" }, formatMoney(round2(item.quantity * item.rate)))
          )
        )
      ),
      el("tfoot", {}, foot)
    );

    const box = (label, value, extra) => el("div", { class: "money-box" + (extra ? " " + extra : "") }, el("span", {}, label), el("strong", {}, value));
    // replaceChildren() would print a null as the text "null", so leave out missing boxes.
    $("pMoney").replaceChildren(
      ...[
        box("Paid", formatMoney(paid), paid > 0 ? "is-done" : ""),
        awaiting > 0 ? box("Being checked", formatMoney(awaiting)) : null,
        box("Balance due", balance > 0 ? formatMoney(balance) : "Nothing due", balance > 0 ? "is-due" : "is-done"),
      ].filter(Boolean)
    );

    const notSet = total <= 0;
    const fullyPaid = !notSet && balance <= 0;
    const checking = !notSet && !fullyPaid && payable <= 0;
    $("payNotSet").hidden = !notSet;
    $("paidSection").hidden = !fullyPaid;
    $("checkingSection").hidden = !(checking || (awaiting > 0 && !fullyPaid));
    $("checkingText").textContent =
      awaiting > 0 ? `We've received your payment details for ${formatMoney(awaiting)} and will confirm them shortly. Thank you!` : "";
    $("paySection").hidden = notSet || fullyPaid || checking;
    $("claimSection").hidden = notSet || fullyPaid || checking || methods.length === 0;
    if (!$("paySection").hidden) renderAmountOptions(paid, awaiting);
  }

  function renderAmountOptions(paid, awaiting) {
    const advanceLeft = Math.max(round2(Number(booking.advance_amount) - paid - awaiting), 0);
    const options = [];
    if (advanceLeft > 0 && advanceLeft < payable) options.push({ value: advanceLeft, label: `Advance: ${formatMoney(advanceLeft)}` });
    options.push({ value: payable, label: `Full balance: ${formatMoney(payable)}` });
    options.push({ value: "other", label: "Another amount" });

    $("amountOptions").replaceChildren(
      ...options.map((option, i) =>
        el(
          "label",
          { class: "amount-option" },
          el("input", { type: "radio", name: "payAmount", value: String(option.value), checked: i === 0 }),
          el("span", {}, option.label)
        )
      )
    );
    $("otherAmount").max = String(payable);
    $("otherAmount").value = "";
    chooseAmount();
  }

  function selectedAmount() {
    const choice = document.querySelector('input[name="payAmount"]:checked');
    if (!choice) return 0;
    if (choice.value !== "other") return Number(choice.value);
    const value = round2($("otherAmount").value);
    return value > 0 && value <= payable ? value : 0;
  }

  /** The "Pay with a UPI app" link. Each payment attempt gets its own reference. */
  function appUri(amount) {
    const reference = booking.booking_no.replace(/[^A-Za-z0-9]/g, "") + Date.now().toString(36).toUpperCase();
    return upiUri(amount, `Booking ${booking.booking_no}`, reference);
  }

  function chooseAmount() {
    const choice = document.querySelector('input[name="payAmount"]:checked');
    $("otherAmountWrap").hidden = !choice || choice.value !== "other";
    const amount = selectedAmount();
    $("payNowAmount").replaceChildren(
      ...(amount > 0 ? ["Amount to pay now: ", el("strong", {}, formatMoney(amount))] : [`Enter an amount up to ${formatMoney(payable)}.`])
    );
    if (amount > 0) $("claimAmount").value = amount;

    const link = $("upiAppLink");
    const uri = amount > 0 && qrText ? appUri(amount) : null;
    if (uri) {
      link.href = uri;
      link.removeAttribute("aria-disabled");
      link.textContent = `Pay ${formatMoney(amount)} with a UPI app`;
    } else {
      link.removeAttribute("href");
      link.setAttribute("aria-disabled", "true");
      link.textContent = "Pay with a UPI app";
    }
  }

  $("amountOptions").addEventListener("change", () => {
    chooseAmount();
    const choice = document.querySelector('input[name="payAmount"]:checked');
    if (choice && choice.value === "other") $("otherAmount").focus();
  });
  $("otherAmount").addEventListener("input", chooseAmount);
  $("upiAppLink").addEventListener("click", () => {
    const amount = selectedAmount();
    if (amount > 0) $("upiAppLink").href = appUri(amount);
  });
  $("copyUpi").addEventListener("click", () => copy(typedUpiId, "UPI ID"));

  // ---- "Already paid? Tell us" ---------------------------------------------

  function setClaimError(message) {
    $("claimError").textContent = message || "";
    $("claimError").hidden = !message;
  }

  $("claimForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    setClaimError("");
    if (!$("claimForm").reportValidity()) return;
    const method = claimMethod();
    const amount = round2($("claimAmount").value);
    const reference = $("claimRef").value.replace(/\s+/g, "").toUpperCase();
    const balance = round2(Number(booking.total_amount) - Number(booking.amount_paid));
    if (!(amount > 0) || amount > balance) {
      setClaimError(`Please enter the amount you paid (up to ${formatMoney(balance)}).`);
      $("claimAmount").focus();
      return;
    }
    if (!/^[A-Z0-9]{6,40}$/.test(reference)) {
      setClaimError(METHOD_TEXT[method].error);
      $("claimRef").focus();
      return;
    }

    const button = $("claimSubmit");
    button.disabled = true;
    button.textContent = "Sending…";
    const { error } = await db.rpc("report_payment", {
      p_token: token,
      p_amount: amount,
      p_method: method,
      p_reference: reference,
      p_payer_name: $("claimName").value.trim() || null,
    });
    button.disabled = false;
    button.textContent = "Send payment details";

    if (error) {
      console.error("Could not send payment details", error);
      // These codes carry a message written for customers (see report_payment).
      setClaimError(
        ["P0001", "P0002", "22023", "23505"].includes(error.code) ? error.message : "Sorry, we couldn't send your payment details. Please check your connection and try again."
      );
      return;
    }

    $("claimForm").reset();
    resetClaimMethod();
    $("claimThanks").textContent = `Thank you! We've received your payment details (${formatMoney(amount)}, ${METHOD_TEXT[method].name} ref ${reference}) and will confirm them shortly.`;
    $("claimThanks").hidden = false;
    await load();
    // Keep the thank-you message on screen; the form stays for any further payment.
    $("claimSection").hidden = false;
    $("claimForm").hidden = payable <= 0;
    $("claimThanks").focus();
  });

  load();
})();
