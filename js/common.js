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
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 4000);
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

  window.App = { config, db, STATES, el, showToast, todayString, formatDate, stars, debounce };
})();
