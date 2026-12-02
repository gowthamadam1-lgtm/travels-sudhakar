/*
 * Site settings. This is the only file you need to edit to update contact
 * details. Empty values are hidden on the website automatically.
 *
 * The Supabase key below is the *publishable* key. It is safe to ship in the
 * browser: the database rules (row level security) decide what it can do.
 */
window.SITE_CONFIG = {
  supabaseUrl: "https://idfbactcktsrlxjfwoxw.supabase.co",
  supabaseKey: "sb_publishable_w8cnqzn-RgPiewFG9Bo25Q_5pPPyUcX",

  business: {
    name: "TUNIJUL Tours and Travels",
    owner: "Vijay K",
    // Shown as written, e.g. "+91 98765 43210". Add or remove numbers freely.
    phones: ["+91 97869 66512", "+91 97869 66612"],
    // Digits only, with country code and no "+", e.g. "919876543210"
    whatsapp: "",
    email: "",
    address: "",

    // UPI details for booking payments. Customers see a QR code for this UPI ID.
    // A business/merchant UPI ID works most reliably with every UPI app.
    upiId: "",
    upiName: "",
  },
};
