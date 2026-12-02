/* Public website: tourist places, reviews and the trip enquiry form. */
(function () {
  "use strict";

  const { config, db, STATES, el, showToast, todayString, formatDate, stars, debounce, businessPhones, telLink, normalisePhone } = window.App;
  const business = config.business;

  const state = {
    places: [],
    placesStatus: "loading", // "loading" | "ready" | "error"
    activeState: "all",
    search: "",
  };

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------

  const menuToggle = document.getElementById("menuToggle");
  const navLinks = document.getElementById("navLinks");

  function setMenu(open) {
    navLinks.classList.toggle("open", open);
    menuToggle.setAttribute("aria-expanded", String(open));
  }

  menuToggle.addEventListener("click", () => {
    const open = !navLinks.classList.contains("open");
    setMenu(open);
    // The links come before the toggle in the page, so move focus into the menu.
    if (open) navLinks.querySelector("a").focus();
  });
  navLinks.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && navLinks.classList.contains("open")) {
      setMenu(false);
      menuToggle.focus();
    }
  });
  navLinks.querySelectorAll("a").forEach((link) => link.addEventListener("click", () => setMenu(false)));
  document.getElementById("currentYear").textContent = new Date().getFullYear();

  function scrollToSection(id) {
    document.getElementById(id).scrollIntoView({ behavior: "smooth" });
  }

  /** Scrolls to the places list and moves keyboard focus there too. */
  function goToPlaces() {
    scrollToSection("places");
    document.getElementById("placesHeading").focus({ preventScroll: true });
  }

  function plural(count, word) {
    return `${count} ${count === 1 ? word : word + "s"}`;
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
    for (const number of businessPhones()) items.push(["📞", number, telLink(number)]);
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

    const gstin = document.getElementById("footerGstin");
    gstin.textContent = business.gstin ? "GSTIN: " + business.gstin : "";
    gstin.hidden = !business.gstin;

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
      .split(/[^\p{L}\p{M}\p{N}]+/u)
      .filter(Boolean)
      .every((word) => haystack.includes(word));
  }

  function visiblePlaces() {
    return state.places.filter(
      (place) => (state.activeState === "all" || place.state === state.activeState) && matchesSearch(place, state.search)
    );
  }

  function renderPlaces({ announce = true } = {}) {
    document.querySelectorAll("#placeFilters .filter-btn").forEach((button) => {
      const active = button.dataset.state === state.activeState;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });

    // Keep the loading skeleton or the error message until places have loaded.
    if (state.placesStatus !== "ready") return;
    placeGrid.removeAttribute("aria-busy");

    const places = visiblePlaces();
    placeGrid.replaceChildren(...places.map(placeCard));

    if (state.search) {
      searchSummary.replaceChildren(
        `${plural(places.length, "place")} matching “${state.search}” `,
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

    if (announce) {
      const where = state.activeState === "all" ? "" : ` in ${state.activeState}`;
      document.getElementById("placesStatus").textContent = `Showing ${plural(places.length, "place")}${where}.`;
    }

    for (const name of STATES) {
      const count = state.places.filter((place) => place.state === name).length;
      document.querySelectorAll(`[data-count-for="${name}"]`).forEach((node) => (node.textContent = count ? `(${plural(count, "place")})` : ""));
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
    goToPlaces();
  }

  let placesRequest = 0;
  let placesSnapshot = "";
  async function loadPlaces() {
    const request = ++placesRequest;
    const { data, error } = await db
      .from("places")
      .select("id, name, state, location, category, description, best_time, image_url, image_credit, image_credit_url, sort_order")
      .eq("is_published", true)
      .order("sort_order")
      .order("name");
    if (request !== placesRequest) return; // a newer refresh has started

    if (error) {
      console.error("Could not load places", error);
      // A failed background refresh keeps the places already on screen.
      if (state.placesStatus === "ready") return;
      state.placesStatus = "error";
      placeGrid.replaceChildren();
      placeGrid.removeAttribute("aria-busy");
      placesEmpty.replaceChildren("We couldn't load the tourist places right now. Please refresh the page in a moment.");
      placesEmpty.hidden = false;
      return;
    }
    // Nothing changed since the last load: don't rebuild the cards (that would drop keyboard focus).
    const snapshot = JSON.stringify(data);
    if (state.placesStatus === "ready" && snapshot === placesSnapshot) return;
    placesSnapshot = snapshot;
    state.places = data.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state));
    state.placesStatus = "ready";
    renderPlaces({ announce: false });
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
    goToPlaces();
    if (state.placesStatus === "ready" && state.places.length && !visiblePlaces().length) {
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

  const REVIEWS_PER_PAGE = 6;
  const reviewGrid = document.getElementById("reviewGrid");
  const moreReviews = document.getElementById("moreReviews");
  let reviews = [];
  let reviewsShown = REVIEWS_PER_PAGE;
  let reviewsRequest = 0;
  let reviewsLoaded = false;
  let reviewsSnapshot = "";

  function reviewCard(review) {
    return el(
      "figure",
      { class: "review-card" },
      el("div", { class: "review-stars", role: "img", "aria-label": `${review.rating} out of 5 stars` }, stars(review.rating)),
      el("blockquote", {}, review.review_text),
      el(
        "figcaption",
        {},
        el("span", { class: "review-avatar", "aria-hidden": "true" }, review.customer_name.trim().charAt(0).toUpperCase()),
        el(
          "span",
          {},
          el("strong", {}, review.customer_name),
          el("small", {}, [review.customer_location, review.trip_name, formatDate(review.created_at)].filter(Boolean).join(" · "))
        )
      )
    );
  }

  function renderReviews() {
    reviewGrid.replaceChildren(...reviews.slice(0, reviewsShown).map(reviewCard));
    moreReviews.hidden = reviews.length <= reviewsShown;
    moreReviews.textContent = `Show more reviews (${reviews.length - reviewsShown} more)`;
  }

  async function loadReviews() {
    const request = ++reviewsRequest;
    const { data, error } = await db
      .from("reviews")
      .select("id, customer_name, customer_location, rating, review_text, trip_name, created_at")
      .eq("is_published", true)
      .order("created_at", { ascending: false })
      .limit(100);
    if (request !== reviewsRequest) return; // a newer refresh has started

    const empty = document.getElementById("reviewsEmpty");
    const summary = document.getElementById("reviewSummary");

    if (error) {
      console.error("Could not load reviews", error);
      if (reviewsLoaded) return; // keep what is on screen after a failed background refresh
      reviewGrid.replaceChildren();
      empty.textContent = "We couldn't load reviews right now. Please refresh the page in a moment.";
      empty.hidden = false;
      summary.hidden = true;
      return;
    }

    const snapshot = JSON.stringify(data);
    if (reviewsLoaded && snapshot === reviewsSnapshot) return; // unchanged: leave the page alone
    reviewsSnapshot = snapshot;
    reviewsLoaded = true;

    reviews = data;
    renderReviews();
    empty.textContent = "No reviews yet. Be the first to share your experience!";
    empty.hidden = data.length > 0;

    if (data.length) {
      const average = data.reduce((sum, r) => sum + r.rating, 0) / data.length;
      summary.replaceChildren(
        el("span", { class: "review-stars", "aria-hidden": "true" }, stars(Math.round(average))),
        ` ${average.toFixed(1)} out of 5, average from ${plural(data.length, "review")}`
      );
    }
    summary.hidden = data.length === 0;
  }

  moreReviews.addEventListener("click", () => {
    const firstNew = reviewsShown;
    reviewsShown += REVIEWS_PER_PAGE;
    renderReviews();
    // Move keyboard focus to the first newly shown review.
    const card = reviewGrid.children[firstNew];
    if (card) {
      card.tabIndex = -1;
      card.focus();
    }
  });

  // --- Customers post their own reviews -------------------------------------

  const RATING_WORDS = { 1: "Poor", 2: "Fair", 3: "Good", 4: "Very good", 5: "Excellent" };
  const writeReview = document.getElementById("writeReview");
  const reviewFormWrap = document.getElementById("reviewFormWrap");
  const reviewForm = document.getElementById("reviewForm");
  const reviewSubmit = document.getElementById("reviewSubmit");
  const reviewThanks = document.getElementById("reviewThanks");
  const ratingLabel = document.getElementById("ratingLabel");

  function setReviewError(message) {
    const box = document.getElementById("reviewFormError");
    box.textContent = message || "";
    box.hidden = !message;
  }

  function showReviewForm(open) {
    reviewFormWrap.hidden = !open;
    writeReview.setAttribute("aria-expanded", String(open));
    if (open) {
      reviewThanks.hidden = true;
      reviewForm.querySelector('input[name="rating"]').focus();
    }
  }

  writeReview.addEventListener("click", () => showReviewForm(reviewFormWrap.hidden));
  document.getElementById("reviewCancel").addEventListener("click", () => {
    showReviewForm(false);
    writeReview.focus();
  });

  reviewForm.addEventListener("change", (event) => {
    if (event.target.name === "rating") ratingLabel.textContent = `${event.target.value} – ${RATING_WORDS[event.target.value]}`;
  });

  reviewForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setReviewError("");
    if (!reviewForm.reportValidity()) return;

    const values = Object.fromEntries(new FormData(reviewForm));
    if (values.customer_name.trim().length < 2) {
      setReviewError("Please enter your name.");
      document.getElementById("reviewerName").focus();
      return;
    }
    if (values.review_text.trim().length < 10) {
      setReviewError("Please write a few words about your trip (at least 10 characters).");
      document.getElementById("reviewerText").focus();
      return;
    }

    const review = {
      customer_name: values.customer_name.trim(),
      customer_location: values.customer_location.trim() || null,
      rating: Number(values.rating),
      trip_name: values.trip_name.trim() || null,
      review_text: values.review_text.trim(),
    };

    reviewSubmit.disabled = true;
    reviewSubmit.textContent = "Posting…";
    // Bots fill every field, including the hidden one; skip saving but act normally.
    const { error } = values.hp_check ? { error: null } : await db.from("reviews").insert(review);
    reviewSubmit.disabled = false;
    reviewSubmit.textContent = "Post my review";

    if (error) {
      console.error("Could not post review", error);
      setReviewError(
        error.code === "P0001"
          ? "Too many reviews have been posted from your connection just now. Please try again in an hour."
          : ["23514", "42501"].includes(error.code)
            ? "Some of the details couldn't be accepted. Please check them and try again."
            : "Sorry, we couldn't post your review. Please check your connection and try again."
      );
      return;
    }

    reviewForm.reset();
    ratingLabel.textContent = "Tap a star to rate";
    showReviewForm(false);
    reviewThanks.textContent = `Thank you, ${review.customer_name.split(" ")[0]}! Your review is now live.`;
    reviewThanks.hidden = false;
    reviewThanks.focus();
    await loadReviews();
  });

  // ---------------------------------------------------------------------------
  // Enquiry form
  // ---------------------------------------------------------------------------

  const form = document.getElementById("enquiryForm");
  const formError = document.getElementById("formError");
  const submitButton = document.getElementById("enquirySubmit");
  const success = document.getElementById("enquirySuccess");
  const travelDate = document.getElementById("travelDate");
  const phoneInput = document.getElementById("customerPhone");
  // The database accepts travel dates up to two years ahead (in UTC), so stop a day short.
  const MAX_DAYS_AHEAD = 729;

  function setDateLimits() {
    travelDate.min = todayString();
    travelDate.max = todayString(MAX_DAYS_AHEAD);
  }
  setDateLimits();

  function planTrip(destination) {
    if (!success.hidden) resetForm();
    document.getElementById("customerDestination").value = destination;
    scrollToSection("contact");
    setTimeout(() => document.getElementById("customerName").focus({ preventScroll: true }), 500);
  }

  function setError(message) {
    formError.textContent = message || "";
    formError.hidden = !message;
  }

  function resetForm() {
    form.reset();
    phoneInput.setCustomValidity("");
    setDateLimits();
    success.hidden = true;
    form.hidden = false;
    setError("");
  }

  phoneInput.addEventListener("input", () => {
    phoneInput.value = phoneInput.value.replace(/[^\d+\s-]/g, "");
    phoneInput.setCustomValidity("");
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    setError("");

    const phone = normalisePhone(phoneInput.value);
    phoneInput.setCustomValidity(phoneInput.value && !phone ? "Please enter a valid 10-digit mobile number, e.g. 98765 43210." : "");
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form));
    for (const [key, id, label] of [["name", "customerName", "your name"], ["destination", "customerDestination", "where you'd like to go"]]) {
      if (values[key].trim().length < 2) {
        setError(`Please enter ${label}.`);
        document.getElementById(id).focus();
        return;
      }
    }
    if (values.travel_date < todayString() || values.travel_date > todayString(MAX_DAYS_AHEAD)) {
      setError("Please choose a travel date between today and two years from now.");
      travelDate.focus();
      return;
    }

    const enquiry = {
      name: values.name.trim(),
      phone,
      destination: values.destination.trim(),
      travel_date: values.travel_date,
      travellers: values.travellers,
      budget: values.budget || null,
      message: values.message.trim() || null,
    };

    submitButton.disabled = true;
    submitButton.textContent = "Sending…";
    // Bots fill every field, including the hidden one; skip saving but act normally.
    const { error } = values.hp_check ? { error: null } : await db.from("enquiries").insert(enquiry);
    submitButton.disabled = false;
    submitButton.textContent = "Send Enquiry";

    if (error) {
      console.error("Could not save enquiry", error);
      const orCall = businessPhones().length ? `, or call us on ${businessPhones().join(" / ")}.` : ".";
      // 23514 = a database check failed, 42501 = the row was refused: the details, not the connection.
      setError(
        ["23514", "42501"].includes(error.code)
          ? "Some of the details couldn't be accepted. Please check them and try again" + orCall
          : "Sorry, we couldn't send your enquiry. Please check your connection and try again" + orCall
      );
      return;
    }

    document.getElementById("successName").textContent = enquiry.name.split(" ")[0];
    document.getElementById("successPhone").textContent = enquiry.phone;
    const waButton = document.getElementById("successWhatsApp");
    const waHref = whatsappLink(
      [
        business.name.toUpperCase() + " - TRAVEL ENQUIRY",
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

  // Realtime only delivers changes to rows a visitor is allowed to see, so when
  // the admin hides a place or review, open pages are not told. Refresh every
  // couple of minutes while the page is visible, and when the visitor returns.
  const REFRESH_EVERY_MS = 2 * 60 * 1000;
  let lastRefresh = Date.now();
  function refreshIfStale(minAgeMs) {
    if (document.visibilityState !== "visible" || Date.now() - lastRefresh < minAgeMs) return;
    lastRefresh = Date.now();
    refreshPlaces();
    refreshReviews();
  }
  setInterval(() => refreshIfStale(REFRESH_EVERY_MS), 15 * 1000);
  document.addEventListener("visibilitychange", () => refreshIfStale(30 * 1000));
})();
