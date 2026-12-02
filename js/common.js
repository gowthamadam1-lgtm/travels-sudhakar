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

  /** A UPI payment link (also used for QR codes), or null when no UPI ID is set in config.js. */
  function upiUri(amount, note) {
    const { upiId, upiName, name } = config.business;
    if (!/^[\w.-]{2,256}@[A-Za-z0-9]{2,64}$/.test(upiId || "")) return null;
    return (
      "upi://pay?pa=" + upiId +
      "&pn=" + encodeURIComponent(upiName || name) +
      "&am=" + Number(amount).toFixed(2) +
      "&cu=INR" +
      "&tn=" + encodeURIComponent(note)
    );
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
  };
})();
