/* Public website: tourist places, reviews and the trip enquiry form. */
(function () {
  "use strict";

  const { config, db, STATES, el, showToast, todayString, stars, debounce } = window.App;
  const business = config.business;

  const state = {
    places: [],
    activeState: "all",
    search: "",
  };

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------

  const menuToggle = document.getElementById("menuToggle");
  const navLinks = document.getElementById("navLinks");
  menuToggle.addEventListener("click", () => {
    const open = navLinks.classList.toggle("open");
    menuToggle.setAttribute("aria-expanded", String(open));
  });
  navLinks.querySelectorAll("a").forEach((link) =>
    link.addEventListener("click", () => {
      navLinks.classList.remove("open");
      menuToggle.setAttribute("aria-expanded", "false");
    })
  );
  document.getElementById("currentYear").textContent = new Date().getFullYear();

  function scrollToSection(id) {
    document.getElementById(id).scrollIntoView({ behavior: "smooth" });
  }

  // ---------------------------------------------------------------------------
  // Contact details from config.js (hidden until they are filled in)
  // ---------------------------------------------------------------------------

  function whatsappLink(text) {
    if (!/^\d{11,15}$/.test(business.whatsapp || "")) return null;
    return "https://wa.me/" + business.whatsapp + (text ? "?text=" + encodeURIComponent(text) : "");
  }

  function renderContactDetails() {
    document.querySelectorAll('[data-config="owner"]').forEach((node) => (node.textContent = business.owner));

    const items = [];
    if (business.phone) items.push(["📞", business.phone, "tel:" + business.phone.replace(/[^\d+]/g, "")]);
    if (whatsappLink()) items.push(["💬", "WhatsApp us", whatsappLink()]);
    if (business.email) items.push(["✉️", business.email, "mailto:" + business.email]);
    if (business.address) items.push(["📍", business.address, null]);

    const list = document.getElementById("contactList");
    const footer = document.getElementById("footerContact");
    list.replaceChildren(
      ...items.map(([icon, label, href]) =>
        el("li", {}, el("span", { "aria-hidden": "true" }, icon), href ? el("a", { href, target: href.startsWith("http") ? "_blank" : null, rel: "noopener" }, label) : label)
      )
    );
    footer.replaceChildren(
      ...(items.length
        ? items.map(([, label, href]) => (href ? el("a", { href, target: href.startsWith("http") ? "_blank" : null, rel: "noopener" }, label) : el("p", {}, label)))
        : [el("p", {}, "Phone & email: coming soon")])
    );
    document.getElementById("contactPending").hidden = items.length > 0;

    const floating = document.getElementById("floatingWhatsApp");
    if (whatsappLink()) {
      floating.href = whatsappLink();
      floating.hidden = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Tourist places
  // ---------------------------------------------------------------------------

  const placeGrid = document.getElementById("placeGrid");
  const placesEmpty = document.getElementById("placesEmpty");
  const searchSummary = document.getElementById("searchSummary");

  function placeholderImage(place) {
    return el("div", { class: "image-fallback", role: "img", "aria-label": place.name }, el("span", { "aria-hidden": "true" }, "🏞️"), place.name);
  }

  function placeCard(place) {
    const media = el("div", { class: "place-image" });
    if (place.image_url) {
      const img = el("img", { src: place.image_url, alt: place.name + ", " + place.state, loading: "lazy" });
      img.addEventListener("error", () => img.replaceWith(placeholderImage(place)), { once: true });
      media.append(img);
    } else {
      media.append(placeholderImage(place));
    }
    media.append(el("span", { class: "badge" }, place.state.toUpperCase()));
    if (place.image_credit) {
      media.append(
        place.image_credit_url
          ? el("a", { class: "photo-credit", href: place.image_credit_url, target: "_blank", rel: "noopener" }, place.image_credit)
          : el("span", { class: "photo-credit" }, place.image_credit)
      );
    }

    const where = [place.location, place.state].filter(Boolean).join(", ");
    return el(
      "article",
      { class: "place-card" },
      media,
      el(
        "div",
        { class: "place-details" },
        el("p", { class: "package-location" }, "📍 " + where),
        el("h3", {}, place.name),
        place.category ? el("span", { class: "place-category" }, place.category) : null,
        el("p", { class: "place-description" }, place.description),
        el(
          "div",
          { class: "place-footer" },
          place.best_time ? el("span", { class: "best-time" }, el("small", {}, "Best time"), place.best_time) : el("span"),
          el("button", { class: "btn btn-navy", type: "button", onclick: () => planTrip(place.name + ", " + place.state) }, "Plan a trip")
        )
      )
    );
  }

  function matchesSearch(place, term) {
    if (!term) return true;
    const haystack = [place.name, place.location, place.state, place.category, place.description].join(" ").toLowerCase();
    return term
      .toLowerCase()
      .split(/\s+/)
      .every((word) => haystack.includes(word));
  }

  function visiblePlaces() {
    return state.places.filter(
      (place) => (state.activeState === "all" || place.state === state.activeState) && matchesSearch(place, state.search)
    );
  }

  function renderPlaces() {
    document.querySelectorAll("#placeFilters .filter-btn").forEach((button) => {
      const active = button.dataset.state === state.activeState;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });

    const places = visiblePlaces();
    placeGrid.replaceChildren(...places.map(placeCard));

    if (state.search) {
      searchSummary.replaceChildren(
        `${places.length} ${places.length === 1 ? "place" : "places"} matching “${state.search}” `,
        el("button", { type: "button", class: "link-button", onclick: clearSearch }, "Clear search")
      );
      searchSummary.hidden = false;
    } else {
      searchSummary.hidden = true;
    }

    placesEmpty.hidden = places.length > 0;
    if (!places.length) {
      placesEmpty.replaceChildren(
        state.places.length
          ? "No places match your search. Tell us where you'd like to go and we'll plan it for you. "
          : "New tourist places will be added soon. ",
        el("a", { href: "#contact" }, "Send an enquiry →")
      );
    }

    for (const name of STATES) {
      const count = state.places.filter((place) => place.state === name).length;
      document.querySelectorAll(`[data-count-for="${name}"]`).forEach((node) => (node.textContent = count ? `(${count} places)` : ""));
    }
  }

  function clearSearch() {
    state.search = "";
    document.getElementById("destinationSearch").value = "";
    renderPlaces();
  }

  function showState(name) {
    state.activeState = name;
    state.search = "";
    document.getElementById("destinationSearch").value = "";
    document.getElementById("stateSearch").value = name;
    renderPlaces();
    scrollToSection("places");
  }

  async function loadPlaces() {
    const { data, error } = await db
      .from("places")
      .select("id, name, state, location, category, description, best_time, image_url, image_credit, image_credit_url, sort_order")
      .eq("is_published", true)
      .order("sort_order")
      .order("name");

    if (error) {
      console.error("Could not load places", error);
      placeGrid.replaceChildren();
      placesEmpty.replaceChildren("We couldn't load the tourist places right now. Please refresh the page in a moment.");
      placesEmpty.hidden = false;
      return;
    }
    state.places = data.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state));
    renderPlaces();
  }

  document.getElementById("placeFilters").addEventListener("click", (event) => {
    const button = event.target.closest(".filter-btn");
    if (!button) return;
    state.activeState = button.dataset.state;
    document.getElementById("stateSearch").value = button.dataset.state;
    renderPlaces();
  });

  document.querySelectorAll(".state-link").forEach((button) => button.addEventListener("click", () => showState(button.dataset.state)));

  document.getElementById("searchForm").addEventListener("submit", (event) => {
    event.preventDefault();
    state.search = document.getElementById("destinationSearch").value.trim();
    state.activeState = document.getElementById("stateSearch").value;
    renderPlaces();
    scrollToSection("places");
    if (state.places.length && !visiblePlaces().length) {
      showToast("No matching places found. Try another place or state.");
    }
  });

  // ---------------------------------------------------------------------------
  // Tour packages (static cards from the design)
  // ---------------------------------------------------------------------------

  const packageFilters = [...document.querySelectorAll("#packageFilters .filter-btn")];
  const packageCards = [...document.querySelectorAll(".package-card")];
  packageFilters.forEach((button) =>
    button.addEventListener("click", () => {
      const category = button.dataset.filter;
      packageCards.forEach((card) => card.classList.toggle("hidden", category !== "all" && card.dataset.category !== category));
      packageFilters.forEach((b) => {
        b.classList.toggle("active", b === button);
        b.setAttribute("aria-pressed", String(b === button));
      });
    })
  );

  document.querySelectorAll(".enquiry-btn").forEach((button) => button.addEventListener("click", () => planTrip(button.dataset.package)));

  // ---------------------------------------------------------------------------
  // Reviews
  // ---------------------------------------------------------------------------

  async function loadReviews() {
    const { data, error } = await db
      .from("reviews")
      .select("id, customer_name, customer_location, rating, review_text, trip_name, created_at")
      .eq("is_published", true)
      .order("created_at", { ascending: false })
      .limit(24);

    const grid = document.getElementById("reviewGrid");
    const empty = document.getElementById("reviewsEmpty");
    const summary = document.getElementById("reviewSummary");

    if (error) {
      console.error("Could not load reviews", error);
      grid.replaceChildren();
      empty.textContent = "We couldn't load reviews right now. Please refresh the page in a moment.";
      empty.hidden = false;
      summary.hidden = true;
      return;
    }

    grid.replaceChildren(
      ...data.map((review) =>
        el(
          "figure",
          { class: "review-card" },
          el("div", { class: "review-stars", "aria-label": `${review.rating} out of 5 stars` }, stars(review.rating)),
          el("blockquote", {}, review.review_text),
          el(
            "figcaption",
            {},
            el("span", { class: "review-avatar", "aria-hidden": "true" }, review.customer_name.trim().charAt(0).toUpperCase()),
            el(
              "span",
              {},
              el("strong", {}, review.customer_name),
              el("small", {}, [review.customer_location, review.trip_name].filter(Boolean).join(" · "))
            )
          )
        )
      )
    );
    empty.textContent = "Reviews from our travellers will appear here soon.";
    empty.hidden = data.length > 0;

    if (data.length) {
      const average = data.reduce((sum, r) => sum + r.rating, 0) / data.length;
      summary.replaceChildren(
        el("span", { class: "review-stars" }, stars(Math.round(average))),
        ` ${average.toFixed(1)} average from ${data.length} ${data.length === 1 ? "review" : "reviews"}`
      );
    }
    summary.hidden = data.length === 0;
  }

  // ---------------------------------------------------------------------------
  // Enquiry form
  // ---------------------------------------------------------------------------

  const form = document.getElementById("enquiryForm");
  const formError = document.getElementById("formError");
  const submitButton = document.getElementById("enquirySubmit");
  const success = document.getElementById("enquirySuccess");
  const travelDate = document.getElementById("travelDate");
  travelDate.min = todayString();

  function planTrip(destination) {
    document.getElementById("customerDestination").value = destination;
    if (!success.hidden) resetForm();
    scrollToSection("contact");
    setTimeout(() => document.getElementById("customerName").focus({ preventScroll: true }), 500);
  }

  function setError(message) {
    formError.textContent = message || "";
    formError.hidden = !message;
  }

  function resetForm() {
    form.reset();
    travelDate.min = todayString();
    success.hidden = true;
    form.hidden = false;
    setError("");
  }

  document.getElementById("customerPhone").addEventListener("input", (event) => {
    event.target.value = event.target.value.replace(/\D/g, "").slice(0, 10);
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    setError("");

    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form));
    if (values.travel_date < todayString()) {
      setError("Please choose today or a future travel date.");
      travelDate.focus();
      return;
    }

    const enquiry = {
      name: values.name.trim(),
      phone: values.phone.trim(),
      destination: values.destination.trim(),
      travel_date: values.travel_date,
      travellers: values.travellers,
      budget: values.budget || null,
      message: values.message.trim() || null,
    };

    submitButton.disabled = true;
    submitButton.textContent = "Sending…";
    // Bots fill every field, including the hidden one; skip saving but act normally.
    const { error } = values.company_website ? { error: null } : await db.from("enquiries").insert(enquiry);
    submitButton.disabled = false;
    submitButton.textContent = "Send Enquiry";

    if (error) {
      console.error("Could not save enquiry", error);
      setError(
        "Sorry, we couldn't send your enquiry. Please check your connection and try again" +
          (business.phone ? `, or call us on ${business.phone}.` : ".")
      );
      return;
    }

    document.getElementById("successName").textContent = enquiry.name.split(" ")[0];
    document.getElementById("successPhone").textContent = enquiry.phone;
    const waButton = document.getElementById("successWhatsApp");
    const waHref = whatsappLink(
      [
        "TUNIJUL TOURS AND TRAVELS - TRAVEL ENQUIRY",
        "",
        "Name: " + enquiry.name,
        "Mobile: " + enquiry.phone,
        "Destination / Package: " + enquiry.destination,
        "Travel Date: " + enquiry.travel_date,
        "Travellers: " + enquiry.travellers,
        "Budget Per Person: " + (enquiry.budget || "Not specified"),
        "Requirements: " + (enquiry.message || "None"),
      ].join("\n")
    );
    waButton.hidden = !waHref;
    if (waHref) waButton.href = waHref;

    form.hidden = true;
    success.hidden = false;
    success.focus();
  });

  document.getElementById("newEnquiry").addEventListener("click", () => {
    resetForm();
    document.getElementById("customerName").focus();
  });

  // ---------------------------------------------------------------------------
  // Start up, and refresh automatically when the admin changes content.
  // ---------------------------------------------------------------------------

  renderContactDetails();
  loadPlaces();
  loadReviews();

  const refreshPlaces = debounce(loadPlaces, 400);
  const refreshReviews = debounce(loadReviews, 400);
  db.channel("public-content")
    .on("postgres_changes", { event: "*", schema: "public", table: "places" }, refreshPlaces)
    .on("postgres_changes", { event: "*", schema: "public", table: "reviews" }, refreshReviews)
    .subscribe();
})();
