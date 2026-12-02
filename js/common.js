/* Shared helpers for the public site and the admin portal. */
(function () {
  "use strict";

  const config = window.SITE_CONFIG;
  // Only the admin portal keeps a login session. The public site always talks
  // to Supabase as an anonymous visitor, even if the admin is signed in to the
  // portal in another tab, so it never shows hidden places or reviews.
  const isAdminPortal = document.documentElement.dataset.page === "admin";
  const db = window.supabase.createClient(
    config.supabaseUrl,
    config.supabaseKey,
    isAdminPortal ? {} : { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: "tunijul-public" } }
  );

  const STATES = ["Tamil Nadu", "Kerala", "Karnataka"];

  /**
   * Builds a DOM element. Text is always set with textContent, so content
   * coming from the database can never inject HTML.
   */
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, "");
      else node.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  let toastTimer;
  function showToast(message, kind) {
    const toast = document.getElementById("toast");
    if (!toast) return;
    toast.textContent = message;
    toast.className = "toast show" + (kind ? " toast-" + kind : "");
    // As a popover the toast sits in the top layer, above any open dialog.
    // Re-opening it moves it above a dialog opened since it was last shown.
    if (typeof toast.showPopover === "function") {
      toast.setAttribute("popover", "manual");
      if (toast.matches(":popover-open")) toast.hidePopover();
      toast.showPopover();
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove("show");
      if (toast.matches && toast.matches(":popover-open")) toast.hidePopover();
    }, 4000);
  }

  /** Today's date (plus `offsetDays`) in the visitor's time zone, as YYYY-MM-DD. */
  function todayString(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
  }

  function formatDate(value, withTime) {
    if (!value) return "";
    // Plain dates (YYYY-MM-DD) are parsed as local dates to avoid an off-by-one in IST.
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value + "T00:00:00") : new Date(value);
    const options = { day: "numeric", month: "short", year: "numeric" };
    if (withTime) Object.assign(options, { hour: "numeric", minute: "2-digit" });
    return date.toLocaleString("en-IN", options);
  }

  /** The business phone numbers from config.js (accepts `phones` or the older single `phone`). */
  function businessPhones() {
    const { phones, phone } = config.business;
    return (Array.isArray(phones) ? phones : phone ? [phone] : []).filter(Boolean);
  }

  /** "+91 97869 66512" -> "tel:+919786966512" */
  function telLink(number) {
    return "tel:" + number.replace(/[^\d+]/g, "");
  }

  /** Returns a 10-digit Indian mobile number, accepting +91 / 91 / 0 prefixes, or null. */
  function normalisePhone(raw) {
    let digits = String(raw || "").replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    return /^[6-9]\d{9}$/.test(digits) ? digits : null;
  }

  /** ₹ amounts in the Indian style: ₹1,23,456 (paise shown only when there are any). */
  function formatMoney(value) {
    const amount = Number(value) || 0;
    const fraction = Number.isInteger(Math.round(amount * 100) / 100) ? 0 : 2;
    return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: fraction, maximumFractionDigits: fraction }).format(amount);
  }

  const UPI_ID = /^[\w.-]{2,256}@[A-Za-z0-9]{2,64}$/;

  /** Reads the tag-length-value fields of an EMV ("Bharat QR") payload into { tag: value }. */
  function emvFields(payload) {
    const fields = {};
    for (let i = 0; i + 4 <= payload.length; ) {
      const length = Number(payload.slice(i + 2, i + 4));
      if (!Number.isInteger(length)) break;
      fields[payload.slice(i, i + 2)] = payload.slice(i + 4, i + 4 + length);
      i += 4 + length;
    }
    return fields;
  }

  /** The UPI payee inside the business QR from config.js, as { vpa, mcc }, or null. */
  function businessUpi() {
    const payload = String(config.business.businessQr || "").trim();
    if (/^upi:\/\/pay\?/i.test(payload)) {
      const params = new URLSearchParams(payload.slice(payload.indexOf("?") + 1));
      const vpa = (params.get("pa") || "").toLowerCase();
      return UPI_ID.test(vpa) ? { vpa, mcc: params.get("mc") || "" } : null;
    }
    // EMV QR: the UPI ID is field 01 of one of the merchant account templates (tags 26 to 51).
    const fields = emvFields(payload);
    for (let tag = 26; tag <= 51; tag++) {
      const vpa = (emvFields(fields[String(tag)] || "")["01"] || "").toLowerCase();
      if (UPI_ID.test(vpa)) return { vpa, mcc: fields["52"] || "" };
    }
    return null;
  }

  /**
   * A UPI payment link with the amount filled in (the "Pay with a UPI app" button), or null when
   * no UPI ID is set up. It pays the business QR's merchant UPI ID when there is one, otherwise
   * the UPI ID from config.js. Merchant payments also carry the merchant code and a reference.
   */
  function upiUri(amount, note, reference) {
    const merchant = businessUpi();
    const vpa = merchant ? merchant.vpa : config.business.upiId;
    if (!UPI_ID.test(vpa || "")) return null;
    const params = ["pa=" + vpa, "pn=" + encodeURIComponent(config.business.upiName || config.business.name)];
    if (merchant && /^\d{4}$/.test(merchant.mcc)) params.push("mc=" + merchant.mcc);
    if (merchant && reference) params.push("tr=" + encodeURIComponent(reference));
    params.push("am=" + Number(amount).toFixed(2), "cu=INR", "tn=" + encodeURIComponent(note));
    return "upi://pay?" + params.join("&");
  }

  /** The QR code customers scan: the business QR, else one for the UPI ID (no amount), else null. */
  function upiQrText() {
    if (businessUpi()) return String(config.business.businessQr).trim();
    const { upiId, upiName, name } = config.business;
    return UPI_ID.test(upiId || "") ? `upi://pay?pa=${upiId}&pn=${encodeURIComponent(upiName || name)}&cu=INR` : null;
  }

  /** A QR code as a data: URL. Needs js/vendor/qrcode-generator on the page. */
  function qrDataUrl(text, cellSize, margin) {
    const qr = window.qrcode(0, "M");
    qr.addData(text);
    qr.make();
    return qr.createDataURL(cellSize, margin);
  }

  /** The bank account from config.js, or null when it isn't filled in. */
  function bankDetails() {
    const bank = config.business.bank || {};
    return bank.accountNumber && bank.ifsc ? bank : null;
  }

  // GST state codes, used for the "place of supply" on bills.
  const GST_STATES = {
    "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
    "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
    "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
    "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
    "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
    "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands",
    "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory",
  };
  /** "33" -> "33 - Tamil Nadu" */
  const stateLabel = (code) => (GST_STATES[code] ? `${code} - ${GST_STATES[code]}` : code || "");
  /** "CGST @ 2.5%", "IGST @ 5%" */
  const taxLabel = (name, rate) => `${name} @ ${Number(rate)}%`;

  /** A booking's tax lines: CGST and SGST (customer in our state), IGST (other states), or none. */
  function gstLines(booking) {
    const rate = Number(booking.gst_rate) || 0;
    if (!rate) return [];
    return Number(booking.igst_amount) > 0
      ? [[taxLabel("IGST", rate), Number(booking.igst_amount)]]
      : [
          [taxLabel("CGST", rate / 2), Number(booking.cgst_amount)],
          [taxLabel("SGST", rate / 2), Number(booking.sgst_amount)],
        ];
  }

  function stars(rating) {
    const r = Math.max(0, Math.min(5, Number(rating) || 0));
    return "★".repeat(r) + "☆".repeat(5 - r);
  }

  /** Calls fn at most once per `wait` ms, after the last call. */
  function debounce(fn, wait) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  window.App = {
    config,
    db,
    STATES,
    el,
    showToast,
    todayString,
    formatDate,
    stars,
    debounce,
    businessPhones,
    telLink,
    normalisePhone,
    formatMoney,
    upiUri,
    businessUpi,
    upiQrText,
    qrDataUrl,
    bankDetails,
    GST_STATES,
    stateLabel,
    taxLabel,
    gstLines,
  };
})();
