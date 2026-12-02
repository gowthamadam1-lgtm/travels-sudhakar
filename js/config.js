/*
 * Site settings. This is the only file you need to edit to update contact,
 * payment or GST details. Empty values are hidden on the website automatically.
 *
 * The Supabase key below is the *publishable* key. It is safe to ship in the
 * browser: the database rules (row level security) decide what it can do.
 */
window.SITE_CONFIG = {
  supabaseUrl: "https://idfbactcktsrlxjfwoxw.supabase.co",
  supabaseKey: "sb_publishable_w8cnqzn-RgPiewFG9Bo25Q_5pPPyUcX",

  business: {
    name: "Unique Tours and Travels",
    owner: "Vijay K",
    // Shown as written, e.g. "+91 98765 43210". Add or remove numbers freely.
    phones: ["+91 97869 66512", "+91 97869 66612"],
    // Digits only, with country code and no "+", e.g. "919876543210"
    whatsapp: "",
    email: "",
    address: "",
    // GST number, printed on bills and in the website footer.
    gstin: "33AXQPV6074Q1ZB",

    // ---- Payments --------------------------------------------------------
    // UPI ID that customers can type into any UPI app.
    upiId: "skvijay1989-5@okhdfcbank",
    // Name shown to customers when they pay.
    upiName: "Unique Tours and Travels",
    // The HDFC SmartHub Vyapar business QR code: the text stored inside the QR
    // image. The payment page and bills show this exact QR code, and the
    // "Pay with a UPI app" button pays the UPI ID inside it, with the amount
    // filled in. To change it, decode the new QR image and paste its text here.
    businessQr:
      "0002010102110216440384360614630404165220240360614635061661000303606146330825HDFC00000015020009656160126460010A0000005240128VYAPAR.168340169791@HDFCBANK27420010A0000005240124STQD626239517183426718215204596253033565802IN5913VIJAYAKUMAR K6007CHENNAI610660006462400524STQD6262395171834267182107083606146363041fdb",
    // Bank account for NEFT / IMPS / RTGS transfers (payment page and bills).
    bank: {
      accountName: "Unique Tours And Travels",
      bankName: "HDFC Bank",
      accountNumber: "50200096561601",
      ifsc: "HDFC0005068",
      branch: "Ponnamaravathy",
      swift: "HDFCINBB",
    },

    // ---- GST for new bookings (each booking can be changed in its form) ---
    // rate: 0 (no GST), 5, 12 or 18. pricesIncludeGst: true if your prices
    // already include GST. sac: service code printed on tax invoices
    // (998555 = tour operator services).
    gstDefaults: { rate: 0, pricesIncludeGst: true, sac: "998555" },
  },
};
