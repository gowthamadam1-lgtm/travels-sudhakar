/* Customer payment page: shows one booking (found by the secret link) and lets the customer pay by UPI. */
(function () {
  "use strict";

  const { config, db, el, showToast, formatDate, formatMoney, upiUri, businessPhones, telLink } = window.App;
  const $ = (id) => document.getElementById(id);
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const token = new URLSearchParams(location.search).get("t") || "";
  const round2 = (n) => Math.round(Number(n) * 100) / 100;

  let booking = null;
  let payable = 0; // what is still to be paid after payments waiting for confirmation

  document.querySelectorAll('[data-config="owner"]').forEach((node) => (node.textContent = config.business.owner));
  const phoneLinks = () => businessPhones().map((number, i) => [i ? " / " : "", el("a", { href: telLink(number) }, number)]).flat();
  $("helpPhones").replaceChildren(...phoneLinks());
  $("upiMissingPhones").replaceChildren(...phoneLinks());
  $("invalidContacts").replaceChildren(...businessPhones().map((number) => el("li", {}, el("span", { "aria-hidden": "true" }, "📞"), el("a", { href: telLink(number) }, number))));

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
    const { data, error } = await db.rpc("get_booking_payment", { p_token: token });
    if (error) {
      console.error("Could not load booking", error);
      $("payInvalidText").textContent = "We couldn't load your booking right now. Please check your connection and refresh the page.";
      show("invalid");
      return;
    }
    if (!data || !data.length) {
      show("invalid");
      return;
    }
    booking = data[0];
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
      el(
        "tfoot",
        {},
        Number(booking.discount) > 0 ? [el("tr", {}, el("td", {}, "Subtotal"), el("td", { class: "num" }, formatMoney(subtotal))), el("tr", {}, el("td", {}, "Discount"), el("td", { class: "num" }, "− " + formatMoney(booking.discount)))] : null,
        el("tr", { class: "grand" }, el("td", {}, "Total"), el("td", { class: "num" }, formatMoney(total)))
      )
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
    $("claimSection").hidden = notSet || fullyPaid || checking;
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

  function chooseAmount() {
    const choice = document.querySelector('input[name="payAmount"]:checked');
    $("otherAmountWrap").hidden = !choice || choice.value !== "other";
    const amount = selectedAmount();
    const uri = amount > 0 ? upiUri(amount, `Booking ${booking.booking_no}`) : null;
    const upiReady = Boolean(upiUri(1, "check"));

    $("upiMissing").hidden = upiReady;
    $("upiBox").hidden = !upiReady;
    if (!upiReady) return;

    $("upiId").textContent = config.business.upiId;
    if (uri) {
      const qr = window.qrcode(0, "M");
      qr.addData(uri);
      qr.make();
      $("upiQr").src = qr.createDataURL(5, 4);
      $("upiQr").alt = `UPI QR code to pay ${formatMoney(amount)} to ${config.business.upiName || config.business.name}`;
      $("upiQr").hidden = false;
      $("upiAmount").textContent = `Scan to pay ${formatMoney(amount)}`;
      $("upiAppLink").href = uri;
      $("upiAppLink").removeAttribute("aria-disabled");
      $("claimAmount").value = amount;
    } else {
      $("upiQr").hidden = true;
      $("upiAmount").textContent = `Enter an amount up to ${formatMoney(payable)}`;
      $("upiAppLink").removeAttribute("href");
      $("upiAppLink").setAttribute("aria-disabled", "true");
    }
  }

  $("amountOptions").addEventListener("change", () => {
    chooseAmount();
    const choice = document.querySelector('input[name="payAmount"]:checked');
    if (choice && choice.value === "other") $("otherAmount").focus();
  });
  $("otherAmount").addEventListener("input", chooseAmount);

  $("copyUpi").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(config.business.upiId);
      showToast("UPI ID copied");
    } catch {
      showToast("UPI ID: " + config.business.upiId);
    }
  });

  function setClaimError(message) {
    $("claimError").textContent = message || "";
    $("claimError").hidden = !message;
  }

  $("claimForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    setClaimError("");
    if (!$("claimForm").reportValidity()) return;
    const amount = round2($("claimAmount").value);
    const reference = $("claimRef").value.replace(/\s+/g, "").toUpperCase();
    const balance = round2(Number(booking.total_amount) - Number(booking.amount_paid));
    if (!(amount > 0) || amount > balance) {
      setClaimError(`Please enter the amount you paid (up to ${formatMoney(balance)}).`);
      $("claimAmount").focus();
      return;
    }
    if (!/^[A-Z0-9]{6,40}$/.test(reference)) {
      setClaimError("Please enter the UPI transaction ID (UTR) from your payment app. It's usually a 12-digit number.");
      $("claimRef").focus();
      return;
    }

    const button = $("claimSubmit");
    button.disabled = true;
    button.textContent = "Sending…";
    const { error } = await db.rpc("submit_payment_claim", {
      p_token: token,
      p_amount: amount,
      p_upi_reference: reference,
      p_payer_name: $("claimName").value.trim() || null,
    });
    button.disabled = false;
    button.textContent = "Send payment details";

    if (error) {
      console.error("Could not send payment details", error);
      // These codes carry a message written for customers (see submit_payment_claim).
      setClaimError(
        ["P0001", "P0002", "22023", "23505"].includes(error.code) ? error.message : "Sorry, we couldn't send your payment details. Please check your connection and try again."
      );
      return;
    }

    $("claimForm").reset();
    $("claimThanks").textContent = `Thank you! We've received your payment details (${formatMoney(amount)}, ref ${reference}) and will confirm them shortly.`;
    $("claimThanks").hidden = false;
    await load();
    // Keep the thank-you message on screen; the form stays for any further payment.
    $("claimSection").hidden = false;
    $("claimForm").hidden = payable <= 0;
    $("claimThanks").focus();
  });

  load();
})();
