/* Admin portal: sign-in, enquiries overview, tourist places and reviews. */
(function () {
  "use strict";

  const { config, db, STATES, el, showToast, formatDate, stars, debounce, todayString, formatMoney, normalisePhone, businessPhones, GST_STATES, stateLabel, taxLabel, gstLines } =
    window.App;

  const BUCKET = "place-images";
  const PUBLIC_PREFIX = `${config.supabaseUrl}/storage/v1/object/public/${BUCKET}/`;
  const MAX_PHOTO_SIDE = 1600;
  const STATUS_LABELS = { new: "New", contacted: "Contacted", booked: "Booked", closed: "Closed" };
  const PANEL_TITLES = { overview: "Overview", bookings: "Bookings & Bills", places: "Tourist Places", reviews: "Customer Reviews" };

  const data = { enquiries: [], places: [], reviews: [], bookings: [], payments: [], claims: [] };
  let channel = null;

  const $ = (id) => document.getElementById(id);

  function showView(name) {
    $("loginView").hidden = name !== "login";
    $("loadingView").hidden = name !== "loading";
    $("appView").hidden = name !== "app";
  }

  function friendlyError(error) {
    const message = (error && error.message) || String(error);
    if (/jwt|expired|not authenticated/i.test(message)) return "Your session has expired. Please sign out and sign in again.";
    if (/row-level security|permission denied/i.test(message)) return "You don't have permission to do this.";
    if (/check constraint/i.test(message)) return "Some details aren't valid. Please check the fields and try again.";
    if (/failed to fetch|network/i.test(message)) return "Couldn't reach the server. Please check your internet connection.";
    return message;
  }

  function setFormError(id, message) {
    $(id).textContent = message || "";
    $(id).hidden = !message;
  }

  /** Opens the confirm dialog and resolves to true if the admin confirms. */
  function confirmDelete(title, message, actionLabel = "Delete", danger = true) {
    const dialog = $("confirmDialog");
    $("confirmTitle").textContent = title;
    $("confirmMessage").textContent = message;
    $("confirmButton").textContent = actionLabel;
    $("confirmButton").className = "btn " + (danger ? "btn-danger" : "btn-navy");
    dialog.returnValue = "";
    dialog.showModal();
    return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true }));
  }

  // Dialogs. Close buttons are type="button" so pressing Enter in a text field
  // saves instead of closing. While a dialog is saving it can't be closed, and
  // each opening gets its own session id so a slow save never acts on a dialog
  // that has since been reopened for something else.
  let dialogSession = 0;

  function openDialog(dialog) {
    dialog.dataset.session = String(++dialogSession);
    dialog.dataset.returnFocus = (document.activeElement && document.activeElement.dataset.focusKey) || "";
    dialog.showModal();
    return dialog.dataset.session;
  }

  /** Shows a save error in the dialog if it is still open for the same item, otherwise as a toast. */
  function reportDialogError(dialog, session, errorId, message) {
    if (dialog.open && dialog.dataset.session === session) setFormError(errorId, message);
    else showToast(message, "error");
  }

  function setBusy(dialog, busy) {
    if (busy) dialog.dataset.busy = "true";
    else delete dialog.dataset.busy;
    dialog.querySelectorAll("[data-close]").forEach((button) => (button.disabled = busy));
  }

  function closeIfSame(dialog, session) {
    if (dialog.open && dialog.dataset.session === session) dialog.close();
  }

  document.querySelectorAll("[data-close]").forEach((button) =>
    button.addEventListener("click", () => {
      const dialog = button.closest("dialog");
      if (!dialog.dataset.busy) dialog.close();
    })
  );
  // Chrome lets a page cancel only one Escape per click, so while a dialog is
  // saving, stop the key itself before it becomes a close request.
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && document.querySelector("dialog[data-busy]")) event.preventDefault();
    },
    true
  );

  document.querySelectorAll("dialog").forEach((dialog) => {
    dialog.addEventListener("cancel", (event) => {
      if (dialog.dataset.busy) event.preventDefault();
    });
    dialog.addEventListener("close", () => {
      const key = dialog.dataset.returnFocus;
      if (!key) return;
      // The browser restores focus to the opener; if that button was re-rendered, find its replacement.
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active && active !== document.body && active.isConnected && !dialog.contains(active)) return;
        const target = document.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
        if (target) target.focus();
      });
    });
  });

  /** Re-renders a list, then puts keyboard focus back on the same control (matched by data-focus-key). */
  function keepFocus(container, render) {
    const active = document.activeElement;
    const key = active && container.contains(active) ? active.dataset.focusKey : null;
    render();
    if (!key) return;
    const target = container.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
    if (target) {
      target.focus({ preventScroll: true });
    } else {
      // The item went away (deleted or filtered out): keep focus inside the list.
      container.tabIndex = -1;
      container.focus({ preventScroll: true });
    }
  }

  // ---------------------------------------------------------------------------
  // Sign in / out
  // ---------------------------------------------------------------------------

  async function start() {
    const { data: sessionData } = await db.auth.getSession();
    if (sessionData.session) await enterApp(sessionData.session.user);
    else showView("login");

    db.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") leaveApp();
    });
  }

  async function enterApp(user) {
    showView("loading");
    const { data: admin, error } = await db.from("admin_users").select("display_name").eq("user_id", user.id).maybeSingle();
    if (error || !admin) {
      await db.auth.signOut();
      showView("login");
      setFormError("loginError", error ? "We couldn't check your admin access. Please try again." : "This account doesn't have admin access.");
      return;
    }

    const name = admin.display_name || user.email;
    $("userName").textContent = name;
    $("userEmail").textContent = user.email;
    $("userInitial").textContent = name.charAt(0).toUpperCase();
    showView("app");
    showPanel(location.hash.slice(1));
    await Promise.all([loadEnquiries(), loadPlaces(), loadReviews(), loadBookings()]);
    subscribe();
  }

  function leaveApp() {
    if (channel) db.removeChannel(channel);
    channel = null;
    data.enquiries = [];
    data.places = [];
    data.reviews = [];
    data.bookings = [];
    data.payments = [];
    data.claims = [];
    viewedBookingId = null;
    document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
    showView("login");
  }

  $("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    setFormError("loginError", "");
    const button = $("loginSubmit");
    button.disabled = true;
    button.textContent = "Signing in…";
    const { data: result, error } = await db.auth.signInWithPassword({
      email: $("loginEmail").value.trim(),
      password: $("loginPassword").value,
    });
    button.disabled = false;
    button.textContent = "Sign in";

    if (error) {
      setFormError("loginError", /invalid login credentials/i.test(error.message) ? "Incorrect email or password." : friendlyError(error));
      return;
    }
    $("loginPassword").value = "";
    await enterApp(result.user);
  });

  $("togglePassword").addEventListener("click", (event) => {
    const input = $("loginPassword");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    event.currentTarget.textContent = show ? "Hide" : "Show";
    event.currentTarget.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });

  $("signOut").addEventListener("click", async () => {
    await db.auth.signOut();
    leaveApp();
  });

  // ---------------------------------------------------------------------------
  // Panels
  // ---------------------------------------------------------------------------

  function showPanel(name) {
    if (!PANEL_TITLES[name]) name = "overview";
    document.querySelectorAll(".panel").forEach((panel) => (panel.hidden = panel.id !== "panel-" + name));
    document.querySelectorAll(".nav-item").forEach((button) => {
      const active = button.dataset.panel === name;
      button.classList.toggle("active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    $("panelTitle").textContent = PANEL_TITLES[name];
    history.replaceState(null, "", "#" + name);
  }

  document.querySelectorAll(".nav-item").forEach((button) => button.addEventListener("click", () => showPanel(button.dataset.panel)));

  function renderStats() {
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    // When only the newest enquiries are loaded, exact totals come from the database.
    const counts = data.enquiryCounts;
    const newCount = counts ? counts.new : data.enquiries.filter((e) => e.status === "new").length;
    const thisWeek = data.enquiries.filter((e) => new Date(e.created_at).getTime() >= weekAgo).length;
    $("statNew").textContent = newCount;
    $("statTotal").textContent = counts ? counts.total : data.enquiries.length;
    $("statWeek").textContent = `${thisWeek} in the last 7 days`;
    $("newBadge").textContent = newCount;
    $("newBadge").hidden = newCount === 0;

    const shownPlaces = data.places.filter((p) => p.is_published).length;
    const hiddenPlaces = data.places.length - shownPlaces;
    $("statPlaces").textContent = shownPlaces;
    $("statPlacesHidden").textContent = hiddenPlaces ? `Shown on website · ${hiddenPlaces} hidden` : "Shown on website";

    const shownReviews = data.reviews.filter((r) => r.is_published);
    $("statReviews").textContent = shownReviews.length;
    $("statRating").textContent = shownReviews.length
      ? `${(shownReviews.reduce((sum, r) => sum + r.rating, 0) / shownReviews.length).toFixed(1)} ★ average`
      : "None shown yet";
  }

  // ---------------------------------------------------------------------------
  // Enquiries (user requirements)
  // ---------------------------------------------------------------------------

  let currentEnquiry = null;
  let enquiriesRequest = 0;
  const ENQUIRY_PAGE = 1000; // Supabase returns at most 1000 rows per request
  const ENQUIRY_LIMIT = 5000;

  async function loadEnquiries() {
    const request = ++enquiriesRequest;
    const rows = [];
    for (let from = 0; from < ENQUIRY_LIMIT; from += ENQUIRY_PAGE) {
      const { data: page, error } = await db
        .from("enquiries")
        .select("*")
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, from + ENQUIRY_PAGE - 1);
      if (request !== enquiriesRequest) return; // a newer refresh has started
      if (error) {
        showToast("Couldn't load enquiries: " + friendlyError(error), "error");
        return;
      }
      rows.push(...page);
      if (page.length < ENQUIRY_PAGE) break;
    }

    let counts = null;
    if (rows.length >= ENQUIRY_LIMIT) {
      const [total, fresh] = await Promise.all([
        db.from("enquiries").select("id", { count: "exact", head: true }),
        db.from("enquiries").select("id", { count: "exact", head: true }).eq("status", "new"),
      ]);
      if (request !== enquiriesRequest) return;
      if (!total.error && !fresh.error) counts = { total: total.count, new: fresh.count };
    }

    data.enquiries = rows;
    data.enquiryCounts = counts;
    $("enquiryLimitNote").hidden = rows.length < ENQUIRY_LIMIT || (counts !== null && counts.total <= rows.length);
    $("enquiryLimitNote").textContent = `Showing the newest ${ENQUIRY_LIMIT.toLocaleString("en-IN")} enquiries. Delete old ones you no longer need to see the rest.`;
    renderEnquiries();
    renderStats();
  }

  function whatsappToCustomer(enquiry) {
    const text = `Hi ${enquiry.name}, this is ${config.business.owner} from ${config.business.name}, about your trip enquiry for ${enquiry.destination}.`;
    return `https://wa.me/91${enquiry.phone}?text=${encodeURIComponent(text)}`;
  }

  function statusSelect(enquiry, onChange) {
    return el(
      "select",
      {
        class: "status-select status-" + enquiry.status,
        "aria-label": "Status for " + enquiry.name,
        "data-focus-key": "status:" + enquiry.id,
        onchange: onChange,
      },
      Object.entries(STATUS_LABELS).map(([value, label]) => el("option", { value, selected: value === enquiry.status }, label))
    );
  }

  function enquiryRow(enquiry) {
    return el(
      "tr",
      { class: enquiry.status === "new" ? "is-new" : null },
      el("td", { "data-label": "Received", class: "nowrap" }, formatDate(enquiry.created_at, true)),
      el(
        "td",
        { "data-label": "Customer" },
        el(
          "div",
          {},
          el("span", { class: "cell-strong" }, enquiry.name),
          el("span", { class: "cell-sub" }, el("a", { href: "tel:+91" + enquiry.phone, "data-focus-key": "tel:" + enquiry.id }, enquiry.phone))
        )
      ),
      el("td", { "data-label": "Destination" }, enquiry.destination),
      el("td", { "data-label": "Travel date", class: "nowrap" }, formatDate(enquiry.travel_date)),
      el("td", { "data-label": "Travellers" }, enquiry.travellers),
      el("td", { "data-label": "Budget" }, enquiry.budget || "—"),
      el("td", { "data-label": "Requirements" }, el("div", { class: "cell-message" }, enquiry.message || "—")),
      el("td", { "data-label": "Status" }, statusSelect(enquiry, (event) => changeStatus(enquiry, event.target))),
      el(
        "td",
        { class: "actions-cell" },
        el(
          "div",
          { class: "row-actions" },
          el(
            "button",
            { type: "button", class: "btn btn-ghost btn-small", "data-focus-key": "view:" + enquiry.id, onclick: () => openEnquiry(enquiry) },
            "View"
          ),
          el(
            "a",
            { class: "btn btn-ghost btn-small", href: whatsappToCustomer(enquiry), target: "_blank", rel: "noopener", "data-focus-key": "wa:" + enquiry.id },
            "WhatsApp"
          )
        )
      )
    );
  }

  function renderEnquiries() {
    const term = $("enquirySearch").value.trim().toLowerCase();
    const status = $("enquiryStatusFilter").value;
    const rows = data.enquiries.filter(
      (e) =>
        (status === "all" || e.status === status) &&
        (!term || [e.name, e.phone, e.destination, e.message, e.admin_notes, e.budget].join(" ").toLowerCase().includes(term))
    );
    keepFocus($("enquiryRows"), () => $("enquiryRows").replaceChildren(...rows.map(enquiryRow)));
    $("enquiryTable").hidden = rows.length === 0;
    $("enquiryEmpty").hidden = rows.length > 0;
    $("enquiryEmpty").textContent = data.enquiries.length
      ? "No enquiries match your search or filter."
      : "No enquiries yet. When visitors fill in the “Plan Your Trip” form on the website, their requirements will appear here.";
  }

  async function saveEnquiry(enquiry, changes) {
    const { data: saved, error } = await db.from("enquiries").update(changes).eq("id", enquiry.id).select().maybeSingle();
    if (error || !saved) throw error || new Error("This enquiry could not be updated. It may have been deleted.");
    Object.assign(enquiry, saved);
    renderEnquiries();
    renderStats();
  }

  // Not disabled while saving: a disabled select loses keyboard focus, and arrow
  // keys can change the value several times in a row. The latest choice wins.
  async function changeStatus(enquiry, select) {
    const status = select.value;
    const attempt = (enquiry.statusAttempt = (enquiry.statusAttempt || 0) + 1);
    const { data: saved, error } = await db.from("enquiries").update({ status }).eq("id", enquiry.id).select().maybeSingle();
    if (attempt !== enquiry.statusAttempt) return; // a newer choice is on its way
    if (error || !saved) {
      renderEnquiries(); // puts the select back to the saved status
      showToast("Couldn't update the status: " + friendlyError(error || "This enquiry may have been deleted."), "error");
      return;
    }
    Object.assign(enquiry, saved);
    renderEnquiries();
    renderStats();
    showToast(`Marked as ${STATUS_LABELS[enquiry.status]}`, "success");
  }

  function openEnquiry(enquiry) {
    currentEnquiry = enquiry;
    const details = [
      ["Received", formatDate(enquiry.created_at, true)],
      ["Name", enquiry.name],
      ["Mobile", enquiry.phone],
      ["Destination", enquiry.destination],
      ["Travel date", formatDate(enquiry.travel_date)],
      ["Travellers", enquiry.travellers],
      ["Budget / person", enquiry.budget || "Not specified"],
      ["Requirements", enquiry.message || "None"],
    ];
    $("enquiryDialogTitle").textContent = "Enquiry from " + enquiry.name;
    $("enquiryDetails").replaceChildren(...details.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]));
    $("enquiryContactActions").replaceChildren(
      el("a", { class: "btn btn-ghost btn-small", href: "tel:+91" + enquiry.phone }, "📞 Call"),
      el("a", { class: "btn btn-ghost btn-small", href: whatsappToCustomer(enquiry), target: "_blank", rel: "noopener" }, "💬 WhatsApp")
    );
    $("enquiryStatus").value = enquiry.status;
    $("enquiryNotes").value = enquiry.admin_notes || "";
    const booking = data.bookings.find((b) => b.enquiry_id === enquiry.id);
    $("bookFromEnquiry").textContent = booking ? `🧾 View booking ${booking.booking_no}` : "🧾 Create booking";
    setFormError("enquiryError", "");
    openDialog($("enquiryDialog"));
  }

  // Errors are shown inside the dialog: toasts sit behind an open modal.
  $("enquiryForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const dialog = $("enquiryDialog");
    const session = dialog.dataset.session;
    const enquiry = currentEnquiry;
    const button = $("saveEnquiry");
    setFormError("enquiryError", "");
    button.disabled = true;
    setBusy(dialog, true);
    try {
      await saveEnquiry(enquiry, { status: $("enquiryStatus").value, admin_notes: $("enquiryNotes").value.trim() || null });
      setBusy(dialog, false);
      closeIfSame(dialog, session);
      showToast("Enquiry updated", "success");
    } catch (error) {
      reportDialogError(dialog, session, "enquiryError", "Couldn't save: " + friendlyError(error));
    } finally {
      button.disabled = false;
      setBusy(dialog, false);
    }
  });

  // The confirmation opens on top of the enquiry dialog, so cancelling it keeps any unsaved edits.
  $("deleteEnquiry").addEventListener("click", async () => {
    const dialog = $("enquiryDialog");
    const enquiry = currentEnquiry;
    if (!(await confirmDelete("Delete this enquiry?", `The enquiry from ${enquiry.name} will be permanently deleted.`))) return;
    setBusy(dialog, true);
    const { data: deleted, error } = await db.from("enquiries").delete().eq("id", enquiry.id).select("id");
    setBusy(dialog, false);
    if (error || !deleted.length) {
      setFormError("enquiryError", "Couldn't delete: " + friendlyError(error || "Not found"));
      return;
    }
    dialog.close();
    data.enquiries = data.enquiries.filter((e) => e.id !== enquiry.id);
    renderEnquiries();
    renderStats();
    showToast("Enquiry deleted");
  });

  $("enquirySearch").addEventListener("input", debounce(renderEnquiries, 150));
  $("enquiryStatusFilter").addEventListener("change", renderEnquiries);

  // ---------------------------------------------------------------------------
  // Tourist places
  // ---------------------------------------------------------------------------

  let editingPlace = null;
  let pendingPhoto = null;
  let pendingPhotoUrl = null;

  let placesRequest = 0;
  async function loadPlaces() {
    const request = ++placesRequest;
    const { data: rows, error } = await db.from("places").select("*").order("sort_order").order("name");
    if (request !== placesRequest) return; // a newer refresh has started
    if (error) {
      showToast("Couldn't load tourist places: " + friendlyError(error), "error");
      return;
    }
    data.places = rows;
    sortPlaces();
    renderPlaces();
    renderStats();
  }

  function sortPlaces() {
    data.places.sort(
      (a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || a.sort_order - b.sort_order || a.name.localeCompare(b.name)
    );
  }

  /** Puts a saved row into the local list so the screen updates without a reload. */
  function upsertLocal(list, row) {
    const index = list.findIndex((item) => item.id === row.id);
    if (index >= 0) list[index] = row;
    else list.push(row);
  }

  function thumb(url, label) {
    const box = el("div", { class: "item-thumb" });
    const fallback = () => el("div", { class: "thumb-fallback", role: "img", "aria-label": label }, "🏞️");
    if (url) {
      const img = el("img", { src: url, alt: label, loading: "lazy" });
      img.addEventListener("error", () => img.replaceWith(fallback()), { once: true });
      box.append(img);
    } else {
      box.append(fallback());
    }
    return box;
  }

  function placeItem(place) {
    const media = thumb(place.image_url, place.name);
    media.append(el("span", { class: "pill " + (place.is_published ? "pill-shown" : "pill-hidden") }, place.is_published ? "Shown" : "Hidden"));
    return el(
      "article",
      { class: "item-card" + (place.is_published ? "" : " is-hidden") },
      media,
      el(
        "div",
        { class: "item-body" },
        el("h3", {}, place.name),
        el("p", { class: "item-meta" }, [place.location, place.state].filter(Boolean).join(", ") + (place.category ? " · " + place.category : "")),
        el("p", { class: "item-desc" }, place.description)
      ),
      el(
        "div",
        { class: "item-actions" },
        el("button", { type: "button", class: "btn btn-ghost btn-small", "data-focus-key": "edit:" + place.id, onclick: () => openPlaceDialog(place) }, "Edit"),
        el(
          "button",
          { type: "button", class: "btn btn-ghost btn-small", "data-focus-key": "toggle:" + place.id, onclick: () => togglePublished("places", place) },
          place.is_published ? "Hide" : "Show"
        ),
        el("button", { type: "button", class: "btn btn-danger-outline btn-small", "data-focus-key": "delete:" + place.id, onclick: () => deletePlace(place) }, "Delete")
      )
    );
  }

  function renderPlaces() {
    const term = $("placeSearch").value.trim().toLowerCase();
    const stateFilter = $("placeStateFilter").value;
    const rows = data.places.filter(
      (p) =>
        (stateFilter === "all" || p.state === stateFilter) &&
        (!term || [p.name, p.location, p.category, p.description].join(" ").toLowerCase().includes(term))
    );
    keepFocus($("placeList"), () => $("placeList").replaceChildren(...rows.map(placeItem)));
    $("placeEmpty").hidden = rows.length > 0;
    $("placeEmpty").textContent = data.places.length ? "No places match your search or filter." : "No tourist places yet. Click “Add tourist place” to add one.";
  }

  function storagePath(url) {
    return url && url.startsWith(PUBLIC_PREFIX) ? decodeURIComponent(url.slice(PUBLIC_PREFIX.length).split("?")[0]) : null;
  }

  /** Deletes an uploaded photo from storage once no place uses it any more. */
  async function removeUnusedPhoto(url) {
    const path = storagePath(url);
    if (!path || data.places.some((p) => p.image_url === url)) return;
    const { error } = await db.storage.from(BUCKET).remove([path]);
    if (error) console.warn("Could not remove old photo", error);
  }

  /** Scales large photos down so uploads are fast and stay under the 5 MB limit. */
  async function preparePhoto(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error("Please choose a JPG, PNG or WebP image.");
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      throw new Error("This image couldn't be read. Please try another photo.");
    }
    const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= 1.5 * 1024 * 1024) {
      bitmap.close();
      return file;
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob) throw new Error("This image couldn't be processed. Please try another photo.");
    if (blob.size > 5 * 1024 * 1024) throw new Error("This photo is too large. Please choose one under 5 MB.");
    return new File([blob], "photo.jpg", { type: "image/jpeg" });
  }

  async function uploadPhoto(file) {
    const photo = await preparePhoto(file);
    const extension = { "image/png": "png", "image/webp": "webp" }[photo.type] || "jpg";
    const path = `places/${crypto.randomUUID()}.${extension}`;
    const { error } = await db.storage.from(BUCKET).upload(path, photo, { contentType: photo.type, cacheControl: "31536000", upsert: false });
    if (error) throw error;
    return db.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
  }

  function updatePhotoPreview() {
    const preview = $("photoPreview");
    if (pendingPhotoUrl) URL.revokeObjectURL(pendingPhotoUrl);
    pendingPhotoUrl = pendingPhoto ? URL.createObjectURL(pendingPhoto) : null;
    const src = pendingPhotoUrl || ($("placeImageUrl").validity.valid && $("placeImageUrl").value.trim());
    if (src) {
      const img = el("img", { src, alt: "Selected photo" });
      img.addEventListener("error", () => img.isConnected && preview.replaceChildren(el("span", {}, "Image link doesn't load")), { once: true });
      preview.replaceChildren(img);
    } else {
      preview.replaceChildren(el("span", {}, "No photo yet"));
    }
    $("removePhoto").hidden = !src;
  }

  function updateDescriptionCounter() {
    $("descCounter").textContent = `${$("placeDescription").value.length}/800`;
  }

  function openPlaceDialog(place) {
    editingPlace = place || null;
    pendingPhoto = null;
    const form = $("placeForm");
    form.reset();
    setFormError("placeError", "");
    $("placeDialogTitle").textContent = place ? "Edit tourist place" : "Add tourist place";

    if (place) {
      $("placeName").value = place.name;
      $("placeState").value = place.state;
      $("placeLocation").value = place.location || "";
      $("placeCategory").value = place.category || "";
      $("placeBestTime").value = place.best_time || "";
      $("placeDescription").value = place.description;
      $("placeImageUrl").value = place.image_url || "";
      $("placeCredit").value = place.image_credit || "";
      $("placeCreditUrl").value = place.image_credit_url || "";
      $("placeOrder").value = place.sort_order;
      $("placePublished").checked = place.is_published;
    } else {
      const stateFilter = $("placeStateFilter").value;
      if (stateFilter !== "all") $("placeState").value = stateFilter;
      $("placeOrder").value = Math.max(0, ...data.places.map((p) => p.sort_order)) + 10;
    }
    updatePhotoPreview();
    updateDescriptionCounter();
    openDialog($("placeDialog"));
  }

  $("placePhotoFile").addEventListener("change", (event) => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      setFormError("placeError", "Please choose a JPG, PNG or WebP image.");
      return;
    }
    setFormError("placeError", "");
    pendingPhoto = file;
    $("placeImageUrl").value = "";
    // A new photo means the old credit (e.g. Wikimedia Commons) no longer applies.
    $("placeCredit").value = "";
    $("placeCreditUrl").value = "";
    updatePhotoPreview();
  });

  $("placeImageUrl").addEventListener("input", () => {
    pendingPhoto = null;
    updatePhotoPreview();
  });

  $("removePhoto").addEventListener("click", () => {
    pendingPhoto = null;
    $("placeImageUrl").value = "";
    $("placeCredit").value = "";
    $("placeCreditUrl").value = "";
    updatePhotoPreview();
  });

  $("placeDescription").addEventListener("input", updateDescriptionCounter);
  $("placeDialog").addEventListener("close", () => {
    pendingPhoto = null;
    updatePhotoPreview();
  });

  $("placeForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const dialog = $("placeDialog");
    const session = dialog.dataset.session;
    // Read everything now; the upload below can take a while.
    const place = editingPlace;
    const photo = pendingPhoto;
    const record = {
      name: $("placeName").value.trim(),
      state: $("placeState").value,
      location: $("placeLocation").value.trim() || null,
      category: $("placeCategory").value.trim() || null,
      best_time: $("placeBestTime").value.trim() || null,
      description: $("placeDescription").value.trim(),
      image_url: $("placeImageUrl").value.trim() || null,
      image_credit: $("placeCredit").value.trim() || null,
      image_credit_url: $("placeCreditUrl").value.trim() || null,
      sort_order: Number.parseInt($("placeOrder").value, 10) || 0,
      is_published: $("placePublished").checked,
    };

    setFormError("placeError", "");
    const button = $("savePlace");
    button.disabled = true;
    button.textContent = photo ? "Uploading photo…" : "Saving…";
    setBusy(dialog, true);

    let uploadedUrl = null;
    try {
      if (photo) record.image_url = uploadedUrl = await uploadPhoto(photo);
      button.textContent = "Saving…";
      const query = place ? db.from("places").update(record).eq("id", place.id) : db.from("places").insert(record);
      const { data: saved, error } = await query.select().maybeSingle();
      if (error || !saved) throw error || new Error("This place could not be saved. It may have been deleted.");

      upsertLocal(data.places, saved);
      sortPlaces();
      renderPlaces();
      renderStats();
      setBusy(dialog, false);
      closeIfSame(dialog, session);
      if (place && place.image_url && place.image_url !== saved.image_url) await removeUnusedPhoto(place.image_url);
      showToast(
        place ? `“${saved.name}” updated` : saved.is_published ? `“${saved.name}” added and now showing on the website` : `“${saved.name}” added (hidden)`,
        "success"
      );
    } catch (error) {
      if (uploadedUrl) await removeUnusedPhoto(uploadedUrl);
      reportDialogError(dialog, session, "placeError", "Couldn't save the place: " + friendlyError(error));
    } finally {
      setBusy(dialog, false);
      button.disabled = false;
      button.textContent = "Save place";
    }
  });

  async function deletePlace(place) {
    if (!(await confirmDelete("Delete this tourist place?", `“${place.name}” will be removed from the website permanently.`))) return;
    const { data: deleted, error } = await db.from("places").delete().eq("id", place.id).select("id");
    if (error || !deleted.length) {
      showToast("Couldn't delete: " + friendlyError(error || "Not found"), "error");
      return;
    }
    data.places = data.places.filter((p) => p.id !== place.id);
    await removeUnusedPhoto(place.image_url);
    renderPlaces();
    renderStats();
    showToast(`“${place.name}” deleted`);
  }

  $("addPlace").addEventListener("click", () => openPlaceDialog(null));
  $("placeSearch").addEventListener("input", debounce(renderPlaces, 150));
  $("placeStateFilter").addEventListener("change", renderPlaces);

  // ---------------------------------------------------------------------------
  // Reviews
  // ---------------------------------------------------------------------------

  let editingReview = null;

  let reviewsRequest = 0;
  async function loadReviews() {
    const request = ++reviewsRequest;
    const { data: rows, error } = await db.from("reviews").select("*").order("created_at", { ascending: false });
    if (request !== reviewsRequest) return; // a newer refresh has started
    if (error) {
      showToast("Couldn't load reviews: " + friendlyError(error), "error");
      return;
    }
    data.reviews = rows;
    renderReviews();
    renderStats();
  }

  function reviewItem(review) {
    return el(
      "article",
      { class: "review-item" + (review.is_published ? "" : " is-hidden") },
      el(
        "div",
        { class: "review-top" },
        el("span", { class: "stars", role: "img", "aria-label": `${review.rating} out of 5 stars` }, stars(review.rating)),
        el(
          "span",
          { class: "review-pills" },
          review.source === "customer" ? el("span", { class: "pill pill-customer" }, "From customer") : null,
          el("span", { class: "pill " + (review.is_published ? "pill-shown" : "pill-hidden") }, review.is_published ? "Shown" : "Hidden")
        )
      ),
      el("blockquote", {}, review.review_text),
      el(
        "p",
        { class: "item-meta" },
        el("strong", {}, review.customer_name),
        [review.customer_location, review.trip_name].filter(Boolean).map((part) => " · " + part).join(""),
        el("br"),
        (review.source === "customer" ? "Posted on the website " : "Added ") + formatDate(review.created_at, true)
      ),
      el(
        "div",
        { class: "item-actions" },
        el("button", { type: "button", class: "btn btn-ghost btn-small", "data-focus-key": "edit:" + review.id, onclick: () => openReviewDialog(review) }, "Edit"),
        el(
          "button",
          { type: "button", class: "btn btn-ghost btn-small", "data-focus-key": "toggle:" + review.id, onclick: () => togglePublished("reviews", review) },
          review.is_published ? "Hide" : "Show"
        ),
        el("button", { type: "button", class: "btn btn-danger-outline btn-small", "data-focus-key": "delete:" + review.id, onclick: () => deleteReview(review) }, "Delete")
      )
    );
  }

  function renderReviews() {
    keepFocus($("reviewList"), () => $("reviewList").replaceChildren(...data.reviews.map(reviewItem)));
    $("reviewEmpty").hidden = data.reviews.length > 0;
  }

  function openReviewDialog(review) {
    editingReview = review || null;
    $("reviewForm").reset();
    setFormError("reviewError", "");
    $("reviewDialogTitle").textContent = review ? "Edit review" : "Add review";
    if (review) {
      $("reviewName").value = review.customer_name;
      $("reviewLocation").value = review.customer_location || "";
      $("rating" + review.rating).checked = true;
      $("reviewTrip").value = review.trip_name || "";
      $("reviewText").value = review.review_text;
      $("reviewPublished").checked = review.is_published;
    }
    openDialog($("reviewDialog"));
  }

  $("reviewForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const dialog = $("reviewDialog");
    const session = dialog.dataset.session;
    const review = editingReview;
    const record = {
      customer_name: $("reviewName").value.trim(),
      customer_location: $("reviewLocation").value.trim() || null,
      rating: Number(new FormData($("reviewForm")).get("rating")),
      trip_name: $("reviewTrip").value.trim() || null,
      review_text: $("reviewText").value.trim(),
      is_published: $("reviewPublished").checked,
    };

    setFormError("reviewError", "");
    const button = $("saveReview");
    button.disabled = true;
    button.textContent = "Saving…";
    setBusy(dialog, true);
    try {
      const query = review ? db.from("reviews").update(record).eq("id", review.id) : db.from("reviews").insert(record);
      const { data: saved, error } = await query.select().maybeSingle();
      if (error || !saved) throw error || new Error("This review could not be saved. It may have been deleted.");
      upsertLocal(data.reviews, saved);
      data.reviews.sort((a, b) => b.created_at.localeCompare(a.created_at));
      renderReviews();
      renderStats();
      setBusy(dialog, false);
      closeIfSame(dialog, session);
      showToast(
        review ? "Review updated" : saved.is_published ? "Review added and now showing on the website" : "Review added (hidden)",
        "success"
      );
    } catch (error) {
      reportDialogError(dialog, session, "reviewError", "Couldn't save the review: " + friendlyError(error));
    } finally {
      setBusy(dialog, false);
      button.disabled = false;
      button.textContent = "Save review";
    }
  });

  async function deleteReview(review) {
    if (!(await confirmDelete("Delete this review?", `The review from ${review.customer_name} will be removed from the website permanently.`))) return;
    const { data: deleted, error } = await db.from("reviews").delete().eq("id", review.id).select("id");
    if (error || !deleted.length) {
      showToast("Couldn't delete: " + friendlyError(error || "Not found"), "error");
      return;
    }
    data.reviews = data.reviews.filter((r) => r.id !== review.id);
    renderReviews();
    renderStats();
    showToast("Review deleted");
  }

  $("addReview").addEventListener("click", () => openReviewDialog(null));

  // ---------------------------------------------------------------------------
  // Shared: show / hide on the website
  // ---------------------------------------------------------------------------

  async function togglePublished(table, item) {
    const { data: saved, error } = await db.from(table).update({ is_published: !item.is_published }).eq("id", item.id).select().maybeSingle();
    if (error || !saved) {
      showToast("Couldn't update: " + friendlyError(error || "Not found"), "error");
      return;
    }
    Object.assign(item, saved);
    if (table === "places") renderPlaces();
    else renderReviews();
    renderStats();
    showToast(saved.is_published ? "Now showing on the website" : "Hidden from the website", "success");
  }

  // ---------------------------------------------------------------------------
  // Bookings, payments and bills
  // ---------------------------------------------------------------------------

  const BOOKING_STATUS = { pending: "Pending", confirmed: "Confirmed", completed: "Completed", cancelled: "Cancelled" };
  const PAYMENT_METHODS = { upi: "UPI", cash: "Cash", bank_transfer: "Bank transfer", card: "Card", other: "Other" };
  const BOOKING_LIMIT = 2000;
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const CLAIM_METHODS = { upi: "UPI", bank_transfer: "Bank transfer" };
  const claimRef = (claim) => `${CLAIM_METHODS[claim.method] || "UPI"} ref ${claim.upi_reference}`;
  const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
  // The business's own GST state (first two digits of its GSTIN): CGST + SGST there, IGST elsewhere.
  const HOME_STATE = /^\d{2}/.test(config.business.gstin || "") ? config.business.gstin.slice(0, 2) : "33";
  const GST_DEFAULTS = { rate: 0, pricesIncludeGst: true, sac: "", ...(config.business.gstDefaults || {}) };

  let bookingsRequest = 0;
  let editingBooking = null; // booking open in the form; null for a new one
  let bookingEnquiry = null; // enquiry a new booking is being created from
  let viewedBookingId = null; // booking open in the details dialog

  const bookingById = (id) => data.bookings.find((b) => b.id === id);
  const paymentsFor = (booking) => data.payments.filter((p) => p.booking_id === booking.id);
  const claimsFor = (booking) => data.claims.filter((c) => c.booking_id === booking.id);
  const paidFor = (booking) => round2(paymentsFor(booking).reduce((sum, p) => sum + Number(p.amount), 0));
  const balanceFor = (booking) => round2(Number(booking.total_amount) - paidFor(booking));
  const isActive = (booking) => booking.status === "pending" || booking.status === "confirmed";
  const billUrl = (booking) => "bill.html?id=" + encodeURIComponent(booking.id);
  const paymentLink = (booking) => new URL("pay.html?t=" + booking.payment_token, location.href).href;

  /** Loads up to `max` rows, 1000 at a time (the most Supabase returns per request). */
  async function fetchAll(makeQuery, max) {
    const rows = [];
    for (let from = 0; from < max; from += 1000) {
      const { data: page, error } = await makeQuery().range(from, Math.min(from + 1000, max) - 1);
      if (error) return { error };
      rows.push(...page);
      if (page.length < 1000) break;
    }
    return { data: rows };
  }

  async function loadBookings() {
    const request = ++bookingsRequest;
    const [bookings, payments, claims] = await Promise.all([
      fetchAll(() => db.from("bookings").select("*").order("created_at", { ascending: false }).order("id"), BOOKING_LIMIT),
      fetchAll(() => db.from("payments").select("*").order("paid_on").order("created_at").order("id"), 20000),
      fetchAll(() => db.from("payment_claims").select("*").eq("status", "pending").order("created_at").order("id"), 1000),
    ]);
    if (request !== bookingsRequest) return; // a newer refresh has started
    const error = bookings.error || payments.error || claims.error;
    if (error) {
      showToast("Couldn't load bookings: " + friendlyError(error), "error");
      return;
    }
    data.bookings = bookings.data;
    data.payments = payments.data;
    data.claims = claims.data;
    $("bookingLimitNote").hidden = bookings.data.length < BOOKING_LIMIT;
    $("bookingLimitNote").textContent = `Showing the newest ${BOOKING_LIMIT.toLocaleString("en-IN")} bookings.`;
    renderAllBookings();
  }

  function renderAllBookings() {
    renderBookings();
    renderClaims();
    renderBookingStats();
    if (viewedBookingId && $("bookingView").open) renderBookingView();
  }

  function bookingStatusPill(booking) {
    return el("span", { class: "pill bstatus-" + booking.status }, BOOKING_STATUS[booking.status]);
  }

  function bookingRow(booking) {
    const balance = balanceFor(booking);
    const waiting = claimsFor(booking).length;
    return el(
      "tr",
      { class: waiting ? "is-new" : null },
      el(
        "td",
        { "data-label": "Booking", class: "nowrap" },
        el("div", {}, el("span", { class: "cell-strong" }, booking.booking_no), el("span", { class: "cell-sub" }, formatDate(booking.created_at)))
      ),
      el(
        "td",
        { "data-label": "Customer" },
        el(
          "div",
          {},
          el("span", { class: "cell-strong" }, booking.customer_name),
          el("span", { class: "cell-sub" }, el("a", { href: "tel:+91" + booking.customer_phone, "data-focus-key": "btel:" + booking.id }, booking.customer_phone))
        )
      ),
      el("td", { "data-label": "Trip" }, booking.trip_name),
      el("td", { "data-label": "Travel date", class: "nowrap" }, booking.travel_date ? formatDate(booking.travel_date) : "—"),
      el("td", { "data-label": "Total", class: "num" }, formatMoney(booking.total_amount)),
      el(
        "td",
        { "data-label": "Paid", class: "num" },
        el("div", {}, formatMoney(paidFor(booking)), waiting ? el("span", { class: "cell-sub waiting" }, `${waiting} to confirm`) : null)
      ),
      el(
        "td",
        { "data-label": "Balance", class: "num " + (balance > 0 ? "balance-due" : "balance-clear") },
        balance > 0 ? formatMoney(balance) : Number(booking.total_amount) > 0 ? "Paid ✓" : "—"
      ),
      el("td", { "data-label": "Status" }, bookingStatusPill(booking)),
      el(
        "td",
        { class: "actions-cell" },
        el(
          "div",
          { class: "row-actions" },
          el(
            "button",
            { type: "button", class: "btn btn-ghost btn-small", "data-focus-key": "bview:" + booking.id, onclick: () => openBookingView(booking.id) },
            "Open"
          ),
          el("a", { class: "btn btn-ghost btn-small", href: billUrl(booking), target: "_blank", rel: "noopener", "data-focus-key": "bbill:" + booking.id }, "Bill")
        )
      )
    );
  }

  function renderBookings() {
    const term = $("bookingSearch").value.trim().toLowerCase();
    const filter = $("bookingStatusFilter").value;
    const rows = data.bookings.filter(
      (b) =>
        (filter === "all" || (filter === "active" ? isActive(b) : b.status === filter)) &&
        (!term || [b.booking_no, b.customer_name, b.customer_phone, b.customer_email, b.trip_name].join(" ").toLowerCase().includes(term))
    );
    keepFocus($("bookingRows"), () => $("bookingRows").replaceChildren(...rows.map(bookingRow)));
    $("bookingTable").hidden = rows.length === 0;
    $("bookingEmpty").hidden = rows.length > 0;
    $("bookingEmpty").textContent = data.bookings.length
      ? "No bookings match your search or filter."
      : "No bookings yet. Click “New booking”, or open an enquiry on the Overview page and choose “Create booking”.";
  }

  function claimItem(claim, showBooking) {
    const booking = bookingById(claim.booking_id);
    const details = [claimRef(claim), claim.payer_name ? `paid by ${claim.payer_name}` : null, formatDate(claim.created_at, true)];
    return el(
      "article",
      { class: "claim-item" },
      el(
        "div",
        { class: "claim-main" },
        el("strong", { class: "claim-amount" }, formatMoney(claim.amount)),
        showBooking && booking ? el("span", {}, `${booking.booking_no} · ${booking.customer_name} · ${booking.trip_name}`) : null,
        el("span", { class: "cell-sub" }, details.filter(Boolean).join(" · "))
      ),
      el(
        "div",
        { class: "row-actions" },
        showBooking && booking
          ? el(
              "button",
              { type: "button", class: "btn btn-ghost btn-small", "data-focus-key": "copen:" + claim.id, onclick: () => openBookingView(booking.id) },
              "Open booking"
            )
          : null,
        el(
          "button",
          { type: "button", class: "btn btn-navy btn-small", "data-focus-key": "caccept:" + claim.id, onclick: () => acceptClaim(claim) },
          "Confirm received"
        ),
        el(
          "button",
          { type: "button", class: "btn btn-danger-outline btn-small", "data-focus-key": "creject:" + claim.id, onclick: () => rejectClaim(claim) },
          "Not received"
        )
      )
    );
  }

  function renderClaims() {
    $("claimsCard").hidden = data.claims.length === 0;
    keepFocus($("claimList"), () => $("claimList").replaceChildren(...data.claims.map((claim) => claimItem(claim, true))));
    $("claimBadge").textContent = data.claims.length;
    $("claimBadge").hidden = data.claims.length === 0;
  }

  function renderBookingStats() {
    const active = data.bookings.filter(isActive);
    const month = todayString().slice(0, 7);
    const thisMonth = data.payments.filter((p) => p.paid_on.slice(0, 7) === month);
    $("statClaims").textContent = data.claims.length;
    $("statActive").textContent = active.length;
    $("statActiveSub").textContent = `${active.filter((b) => b.status === "confirmed").length} confirmed · ${
      active.filter((b) => b.status === "pending").length
    } waiting for advance`;
    $("statReceived").textContent = formatMoney(thisMonth.reduce((sum, p) => sum + Number(p.amount), 0));
    $("statReceivedSub").textContent = `${thisMonth.length} ${thisMonth.length === 1 ? "payment" : "payments"}`;
    $("statBalance").textContent = formatMoney(active.reduce((sum, b) => sum + Math.max(balanceFor(b), 0), 0));
  }

  $("bookingSearch").addEventListener("input", debounce(renderBookings, 150));
  $("bookingStatusFilter").addEventListener("change", renderBookings);

  // --- Booking form ----------------------------------------------------------

  function addItemRow(item) {
    const row = el(
      "div",
      { class: "item-row" },
      el("input", {
        class: "item-desc",
        "aria-label": "Item description",
        maxlength: "200",
        required: true,
        value: item.description,
        placeholder: "e.g. Innova car, 4 days",
      }),
      el("input", { class: "item-qty", type: "number", min: "0.01", max: "1000", step: "any", inputmode: "decimal", "aria-label": "Quantity", required: true, value: String(item.quantity) }),
      el("input", {
        class: "item-rate",
        type: "number",
        min: "0",
        max: "10000000",
        step: "any",
        inputmode: "decimal",
        "aria-label": "Rate in rupees",
        required: true,
        value: item.rate === "" ? "" : String(item.rate),
      }),
      el("span", { class: "item-amount num" }),
      el(
        "button",
        {
          type: "button",
          class: "icon-btn",
          "aria-label": "Remove this item",
          onclick: () => {
            row.remove();
            if (!$("bkItems").children.length) addItemRow({ description: "", quantity: 1, rate: "" });
            updateBookingTotals();
            $("bkAddItem").focus();
          },
        },
        "×"
      )
    );
    $("bkItems").append(row);
    return row;
  }

  function readItems() {
    return [...$("bkItems").querySelectorAll(".item-row")].map((row) => ({
      description: row.querySelector(".item-desc").value.trim(),
      quantity: Number(row.querySelector(".item-qty").value),
      rate: Number(row.querySelector(".item-rate").value),
    }));
  }

  /**
   * GST on `net` (the amount after discount), worked out in whole paise exactly like the
   * database trigger private.prepare_booking(): CGST + SGST for customers in our own state,
   * IGST for other states, with the rates either including GST or before GST.
   */
  function computeGst(net, rate, inclusive, place) {
    const paise = Math.round(net * 100);
    if (!rate) return { taxable: net, cgst: 0, sgst: 0, igst: 0, total: net };
    if (place === HOME_STATE) {
      const half = Math.round(inclusive ? (paise * rate) / (200 + 2 * rate) : (paise * rate) / 200);
      const taxable = inclusive ? paise - 2 * half : paise;
      return { taxable: taxable / 100, cgst: half / 100, sgst: half / 100, igst: 0, total: (taxable + 2 * half) / 100 };
    }
    const igst = Math.round(inclusive ? (paise * rate) / (100 + rate) : (paise * rate) / 100);
    const taxable = inclusive ? paise - igst : paise;
    return { taxable: taxable / 100, cgst: 0, sgst: 0, igst: igst / 100, total: (taxable + igst) / 100 };
  }

  function readGst() {
    return { gst_rate: Number($("bkGstRate").value) || 0, gst_inclusive: $("bkGstMode").value === "inclusive", place_of_supply: $("bkPlace").value };
  }

  /** Shows each line's amount and the totals; the database works out the same total when saving. */
  function updateBookingTotals() {
    let subtotal = 0;
    for (const row of $("bkItems").querySelectorAll(".item-row")) {
      const amount = round2((Number(row.querySelector(".item-qty").value) || 0) * (Number(row.querySelector(".item-rate").value) || 0));
      subtotal = round2(subtotal + amount);
      row.querySelector(".item-amount").textContent = formatMoney(amount);
    }
    const discount = Number($("bkDiscount").value) || 0;
    const { gst_rate: rate, gst_inclusive: inclusive, place_of_supply: place } = readGst();
    const tax = computeGst(Math.max(round2(subtotal - discount), 0), rate, inclusive, place);
    const advance = Number($("bkAdvance").value) || 0;
    document.querySelectorAll("#bookingForm [data-gst]").forEach((node) => (node.hidden = !rate));

    const taxRows = !rate
      ? []
      : place === HOME_STATE
        ? [[taxLabel("CGST", rate / 2), tax.cgst], [taxLabel("SGST", rate / 2), tax.sgst]]
        : [[taxLabel("IGST", rate), tax.igst]];
    const pair = (term, value, cls) => [el("dt", { class: cls || null }, term), el("dd", { class: cls || null }, value)];
    $("bkTotals").replaceChildren(
      ...pair("Subtotal", formatMoney(subtotal)),
      ...pair("Discount", "− " + formatMoney(discount)),
      ...(rate ? [...pair("Taxable value", formatMoney(tax.taxable)), ...taxRows.flatMap(([label, amount]) => pair(label, formatMoney(amount)))] : []),
      ...pair(rate && inclusive ? "Total (incl. GST)" : "Total", formatMoney(tax.total), "grand"),
      ...pair("Advance to collect", formatMoney(advance))
    );
    return { total: tax.total, advance };
  }

  $("bkItems").addEventListener("input", updateBookingTotals);
  $("bkDiscount").addEventListener("input", updateBookingTotals);
  $("bkAdvance").addEventListener("input", updateBookingTotals);
  ["bkGstRate", "bkGstMode", "bkPlace"].forEach((id) => $(id).addEventListener("change", updateBookingTotals));
  $("bkGstin").addEventListener("input", () => {
    // A customer's GSTIN starts with their state code, which is also the place of supply.
    const gstin = $("bkGstin").value.trim().toUpperCase();
    $("bkGstin").setCustomValidity("");
    if (GSTIN.test(gstin) && GST_STATES[gstin.slice(0, 2)] && $("bkPlace").value !== gstin.slice(0, 2)) {
      $("bkPlace").value = gstin.slice(0, 2);
      updateBookingTotals();
    }
  });
  $("bkSac").addEventListener("input", () => $("bkSac").setCustomValidity(""));

  // Customer's state for GST: our own state and the states we tour first, then the rest A to Z.
  const firstStates = [...new Set([HOME_STATE, "33", "32", "29", "34"])].filter((code) => GST_STATES[code]);
  const otherStates = Object.keys(GST_STATES)
    .filter((code) => !firstStates.includes(code))
    .sort((a, b) => GST_STATES[a].localeCompare(GST_STATES[b]));
  $("bkPlace").replaceChildren(
    el("optgroup", { label: "Tamil Nadu, Kerala, Karnataka, Puducherry" }, firstStates.map((code) => el("option", { value: code }, stateLabel(code)))),
    el("optgroup", { label: "Other states" }, otherStates.map((code) => el("option", { value: code }, stateLabel(code))))
  );
  $("bkPhone").addEventListener("input", () => $("bkPhone").setCustomValidity(""));
  $("bkAddItem").addEventListener("click", () => {
    addItemRow({ description: "", quantity: 1, rate: "" }).querySelector(".item-desc").focus();
    updateBookingTotals();
  });

  function openBookingForm(booking, enquiry) {
    editingBooking = booking || null;
    bookingEnquiry = booking ? null : enquiry || null;
    $("bookingForm").reset();
    $("bkPhone").setCustomValidity("");
    $("bkGstin").setCustomValidity("");
    $("bkSac").setCustomValidity("");
    setFormError("bookingError", "");
    $("bkItems").replaceChildren();
    $("bookingDialogTitle").textContent = booking ? `Edit booking ${booking.booking_no}` : enquiry ? `New booking for ${enquiry.name}` : "New booking";

    if (booking) {
      $("bkName").value = booking.customer_name;
      $("bkPhone").value = booking.customer_phone;
      $("bkEmail").value = booking.customer_email || "";
      $("bkTrip").value = booking.trip_name;
      $("bkTravelDate").value = booking.travel_date || "";
      $("bkReturnDate").value = booking.return_date || "";
      $("bkTravellers").value = booking.travellers || "";
      $("bkStatus").value = booking.status;
      $("bkDiscount").value = booking.discount;
      $("bkAdvance").value = booking.advance_amount;
      $("bkNotes").value = booking.notes || "";
      $("bkAddress").value = booking.customer_address || "";
      $("bkGstRate").value = String(Number(booking.gst_rate) || 0);
      $("bkGstMode").value = booking.gst_inclusive === false ? "exclusive" : "inclusive";
      $("bkPlace").value = booking.place_of_supply || HOME_STATE;
      $("bkGstin").value = booking.customer_gstin || "";
      $("bkSac").value = booking.sac_code || "";
    } else {
      // New booking: the GST settings from config.js.
      $("bkGstRate").value = [0, 5, 12, 18].includes(Number(GST_DEFAULTS.rate)) ? String(Number(GST_DEFAULTS.rate)) : "0";
      $("bkGstMode").value = GST_DEFAULTS.pricesIncludeGst === false ? "exclusive" : "inclusive";
      $("bkPlace").value = HOME_STATE;
      $("bkSac").value = GST_DEFAULTS.sac || "";
    }
    if (!booking && enquiry) {
      $("bkName").value = enquiry.name;
      $("bkPhone").value = enquiry.phone;
      $("bkTrip").value = enquiry.destination;
      $("bkTravelDate").value = enquiry.travel_date || "";
      $("bkTravellers").value = enquiry.travellers || "";
      $("bkNotes").value = [enquiry.message, enquiry.admin_notes].filter(Boolean).join("\n");
    }
    const items = booking && booking.items.length ? booking.items : [{ description: "", quantity: 1, rate: "" }];
    items.forEach(addItemRow);
    updateBookingTotals();
    openDialog($("bookingDialog"));
  }

  $("addBooking").addEventListener("click", () => openBookingForm(null, null));

  $("bookingForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const dialog = $("bookingDialog");
    const session = dialog.dataset.session;
    const booking = editingBooking;
    const enquiry = bookingEnquiry;
    setFormError("bookingError", "");

    const phone = normalisePhone($("bkPhone").value);
    $("bkPhone").setCustomValidity($("bkPhone").value && !phone ? "Please enter a valid 10-digit mobile number." : "");
    const gst = readGst();
    const gstin = $("bkGstin").value.replace(/\s/g, "").toUpperCase();
    const sac = $("bkSac").value.trim();
    // These fields are only shown (and checked) when the booking has GST.
    $("bkGstin").setCustomValidity(gst.gst_rate && gstin && !GSTIN.test(gstin) ? "Please enter the customer's 15-character GSTIN, or leave it empty." : "");
    $("bkSac").setCustomValidity(gst.gst_rate && sac && !/^\d{4,8}$/.test(sac) ? "The SAC code has 4 to 8 digits, e.g. 998555." : "");
    if (!$("bookingForm").reportValidity()) return;

    const items = readItems();
    const { total, advance } = updateBookingTotals();
    const travelDate = $("bkTravelDate").value;
    const returnDate = $("bkReturnDate").value;
    if (advance > total) {
      setFormError("bookingError", `The advance (${formatMoney(advance)}) can't be more than the total (${formatMoney(total)}).`);
      $("bkAdvance").focus();
      return;
    }
    if (travelDate && returnDate && returnDate < travelDate) {
      setFormError("bookingError", "The return date is before the travel date.");
      $("bkReturnDate").focus();
      return;
    }

    const record = {
      customer_name: $("bkName").value.trim(),
      customer_phone: phone,
      customer_email: $("bkEmail").value.trim() || null,
      trip_name: $("bkTrip").value.trim(),
      travel_date: travelDate || null,
      return_date: returnDate || null,
      travellers: $("bkTravellers").value.trim() || null,
      items,
      discount: Number($("bkDiscount").value) || 0,
      advance_amount: advance,
      status: $("bkStatus").value,
      notes: $("bkNotes").value.trim() || null,
      customer_address: $("bkAddress").value.trim() || null,
      ...gst,
      customer_gstin: GSTIN.test(gstin) ? gstin : null,
      sac_code: /^\d{4,8}$/.test(sac) ? sac : null,
    };
    if (!booking && enquiry) record.enquiry_id = enquiry.id;

    const button = $("saveBooking");
    button.disabled = true;
    setBusy(dialog, true);
    try {
      const query = booking ? db.from("bookings").update(record).eq("id", booking.id) : db.from("bookings").insert(record);
      const { data: saved, error } = await query.select().maybeSingle();
      if (error || !saved) throw error || new Error("This booking could not be saved. It may have been deleted.");
      upsertLocal(data.bookings, saved);
      data.bookings.sort((a, b) => b.created_at.localeCompare(a.created_at));
      renderAllBookings();
      setBusy(dialog, false);
      closeIfSame(dialog, session);
      showToast(booking ? `${saved.booking_no} updated` : `Booking ${saved.booking_no} created`, "success");
      // The totals may have changed, so start the payment form again from the new amounts.
      if (booking && viewedBookingId === saved.id && $("bookingView").open) resetPaymentForm(saved);
      if (!booking) {
        if (enquiry && enquiry.status !== "booked") {
          await saveEnquiry(enquiry, { status: "booked" }).catch((err) => console.warn("Could not mark the enquiry as booked", err));
        }
        showPanel("bookings");
        openBookingView(saved.id);
      }
    } catch (error) {
      reportDialogError(dialog, session, "bookingError", "Couldn't save the booking: " + friendlyError(error));
    } finally {
      setBusy(dialog, false);
      button.disabled = false;
    }
  });

  // Enquiry dialog: turn the enquiry into a booking (or open its booking).
  $("bookFromEnquiry").addEventListener("click", () => {
    const enquiry = currentEnquiry;
    const existing = data.bookings.find((b) => b.enquiry_id === enquiry.id);
    $("enquiryDialog").close();
    if (existing) {
      showPanel("bookings");
      openBookingView(existing.id);
    } else {
      openBookingForm(null, enquiry);
    }
  });

  // --- Booking details --------------------------------------------------------

  function paymentMessage(booking) {
    const paid = paidFor(booking);
    const balance = balanceFor(booking);
    const advanceDue = round2(Number(booking.advance_amount) - paid);
    const phone = businessPhones()[0];
    const lines = [
      `Hi ${booking.customer_name.trim().split(" ")[0]}, thank you for booking with ${config.business.name}!`,
      "",
      `Booking: ${booking.booking_no}`,
      `Trip: ${booking.trip_name}${booking.travel_date ? " (" + formatDate(booking.travel_date) + ")" : ""}`,
      `Total: ${formatMoney(booking.total_amount)}${Number(booking.gst_rate) > 0 ? " (incl. GST)" : ""}`,
    ];
    if (advanceDue > 0) lines.push(`Advance to pay now: ${formatMoney(advanceDue)}`);
    if (paid > 0) lines.push(`Paid so far: ${formatMoney(paid)}`);
    if (balance > 0) lines.push(`Balance: ${formatMoney(balance)}`, "", "You can see your booking and pay by UPI or bank transfer here:", paymentLink(booking));
    lines.push("", `– ${config.business.owner}${phone ? ", " + phone : ""}`);
    return lines.join("\n");
  }

  /** Amount to suggest for the next payment: what is left of the advance, else the balance. */
  function suggestedAmount(booking) {
    const advanceLeft = round2(Number(booking.advance_amount) - paidFor(booking));
    const balance = balanceFor(booking);
    return advanceLeft > 0 ? advanceLeft : balance > 0 ? balance : "";
  }

  function resetPaymentForm(booking) {
    setFormError("paymentError", "");
    $("payAmount").value = suggestedAmount(booking);
    $("payMethod").value = "upi";
    $("payReference").value = "";
    $("payDate").value = todayString();
  }

  function openBookingView(id) {
    viewedBookingId = id;
    const booking = bookingById(id);
    if (!booking) return;
    renderBookingView();
    resetPaymentForm(booking);
    if (!$("bookingView").open) openDialog($("bookingView"));
  }

  /** "5%, included in the rates: CGST @ 2.5% ₹547.62 + SGST @ 2.5% ₹547.62 (33 - Tamil Nadu)" */
  function gstSummary(booking) {
    const lines = gstLines(booking);
    if (!lines.length) return null;
    const taxes = lines.map(([label, amount]) => `${label} ${formatMoney(amount)}`).join(" + ");
    return `${Number(booking.gst_rate)}%, ${booking.gst_inclusive === false ? "added to the rates" : "included in the rates"}: ${taxes} (${stateLabel(booking.place_of_supply)})`;
  }

  function renderBookingView() {
    const booking = bookingById(viewedBookingId);
    if (!booking) {
      // Deleted (here or by another admin) while open.
      if ($("bookingView").open) $("bookingView").close();
      return;
    }
    const paid = paidFor(booking);
    const balance = balanceFor(booking);
    const payments = paymentsFor(booking);
    const claims = claimsFor(booking);
    const dates = [booking.travel_date, booking.return_date].filter(Boolean).map((d) => formatDate(d)).join(" – ");

    $("bookingViewTitle").replaceChildren(`Booking ${booking.booking_no} `, bookingStatusPill(booking));
    const summary = [
      ["Customer", booking.customer_name],
      ["Mobile", el("a", { href: "tel:+91" + booking.customer_phone }, booking.customer_phone)],
      ["Email", booking.customer_email],
      ["Address", booking.customer_address],
      ["GSTIN", booking.customer_gstin],
      ["Trip", booking.trip_name],
      ["Travel dates", dates],
      ["Travellers", booking.travellers],
      ["GST", gstSummary(booking)],
      ["Notes", booking.notes],
    ].filter(([, value]) => value);
    $("bvSummary").replaceChildren(el("dl", { class: "detail-list" }, summary.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)])));

    const box = (label, value, extra) => el("div", { class: "money-box" + (extra ? " " + extra : "") }, el("span", {}, label), el("strong", {}, value));
    $("bvMoney").replaceChildren(
      box("Total", formatMoney(booking.total_amount)),
      box("Advance", formatMoney(booking.advance_amount), paid >= Number(booking.advance_amount) && Number(booking.advance_amount) > 0 ? "is-done" : ""),
      box("Paid", formatMoney(paid)),
      box("Balance", balance > 0 ? formatMoney(balance) : "Nothing due", balance > 0 ? "is-due" : "is-done")
    );

    $("bvLink").value = paymentLink(booking);
    $("bvShare").replaceChildren(
      el(
        "a",
        {
          class: "btn btn-whatsapp btn-small",
          href: `https://wa.me/91${booking.customer_phone}?text=${encodeURIComponent(paymentMessage(booking))}`,
          target: "_blank",
          rel: "noopener",
        },
        "💬 Send on WhatsApp"
      ),
      el("a", { class: "btn btn-ghost btn-small", href: paymentLink(booking), target: "_blank", rel: "noopener" }, "Open payment page")
    );

    $("bvClaimsSection").hidden = claims.length === 0;
    keepFocus($("bvClaims"), () => $("bvClaims").replaceChildren(...claims.map((claim) => claimItem(claim, false))));

    keepFocus($("bvPayments"), () =>
      $("bvPayments").replaceChildren(
        payments.length
          ? el(
              "table",
              { class: "data-table payments-table" },
              el("thead", {}, el("tr", {}, ["Date", "Paid by", "Reference", "Amount", ""].map((h) => el("th", { class: h === "Amount" ? "num" : null }, h)))),
              el(
                "tbody",
                {},
                payments.map((payment) =>
                  el(
                    "tr",
                    {},
                    el("td", { "data-label": "Date", class: "nowrap" }, formatDate(payment.paid_on)),
                    el("td", { "data-label": "Paid by" }, PAYMENT_METHODS[payment.method] || payment.method),
                    el("td", { "data-label": "Reference" }, [payment.reference, payment.note].filter(Boolean).join(" · ") || "—"),
                    el("td", { "data-label": "Amount", class: "num" }, formatMoney(payment.amount)),
                    el(
                      "td",
                      { class: "actions-cell" },
                      el(
                        "button",
                        {
                          type: "button",
                          class: "btn btn-danger-outline btn-small",
                          "data-focus-key": "pdel:" + payment.id,
                          "aria-label": `Delete payment of ${formatMoney(payment.amount)} on ${formatDate(payment.paid_on)}`,
                          onclick: () => deletePayment(payment),
                        },
                        "Delete"
                      )
                    )
                  )
                )
              )
            )
          : el("p", { class: "card-sub" }, "No payments yet.")
      )
    );
    $("printBill").href = billUrl(booking);
  }

  $("bvCopy").addEventListener("click", async () => {
    const input = $("bvLink");
    try {
      await navigator.clipboard.writeText(input.value);
    } catch {
      input.select();
      document.execCommand("copy");
    }
    showToast("Payment link copied", "success");
  });

  $("editBooking").addEventListener("click", () => openBookingForm(bookingById(viewedBookingId), null));
  $("payAmount").addEventListener("input", () => setFormError("paymentError", ""));

  $("deleteBooking").addEventListener("click", async () => {
    const booking = bookingById(viewedBookingId);
    if (!booking) return;
    const ok = await confirmDelete(
      `Delete booking ${booking.booking_no}?`,
      `The booking for ${booking.customer_name}, its ${paymentsFor(booking).length} recorded payment(s) and its payment link will be deleted permanently.`
    );
    if (!ok) return;
    const { data: deleted, error } = await db.from("bookings").delete().eq("id", booking.id).select("id");
    if (error || !deleted.length) {
      showToast("Couldn't delete: " + friendlyError(error || "Not found"), "error");
      return;
    }
    $("bookingView").close();
    data.bookings = data.bookings.filter((b) => b.id !== booking.id);
    data.payments = data.payments.filter((p) => p.booking_id !== booking.id);
    data.claims = data.claims.filter((c) => c.booking_id !== booking.id);
    renderAllBookings();
    showToast(`Booking ${booking.booking_no} deleted`);
  });

  /** After money comes in: a pending booking becomes confirmed once its advance is paid. */
  async function afterPayment(bookingId) {
    const booking = bookingById(bookingId);
    if (booking && booking.status === "pending" && Number(booking.advance_amount) > 0 && paidFor(booking) >= Number(booking.advance_amount)) {
      const { data: saved, error } = await db.from("bookings").update({ status: "confirmed" }).eq("id", booking.id).select().maybeSingle();
      if (!error && saved) {
        upsertLocal(data.bookings, saved);
        renderAllBookings();
        showToast(`Advance received: ${saved.booking_no} is now confirmed`, "success");
        return true;
      }
    }
    renderAllBookings();
    return false;
  }

  $("paymentForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    setFormError("paymentError", "");
    const booking = bookingById(viewedBookingId);
    if (!booking || !$("paymentForm").reportValidity()) return;
    const amount = round2($("payAmount").value);
    const balance = balanceFor(booking);
    if (!(amount > 0)) {
      setFormError("paymentError", "Please enter the amount received.");
      $("payAmount").focus();
      return;
    }
    if (amount > balance) {
      setFormError(
        "paymentError",
        balance > 0
          ? `That's more than the balance due (${formatMoney(balance)}). If the price changed, edit the booking first.`
          : "Nothing is due on this booking. If the price changed, edit the booking first."
      );
      $("payAmount").focus();
      return;
    }

    const button = $("savePayment");
    button.disabled = true;
    const { data: saved, error } = await db
      .from("payments")
      .insert({ booking_id: booking.id, amount, method: $("payMethod").value, reference: $("payReference").value.trim() || null, paid_on: $("payDate").value })
      .select()
      .maybeSingle();
    button.disabled = false;
    if (error || !saved) {
      setFormError("paymentError", "Couldn't record the payment: " + friendlyError(error || "Not saved"));
      return;
    }
    data.payments.push(saved);
    const confirmed = await afterPayment(booking.id);
    if (!confirmed) showToast(`${formatMoney(amount)} recorded for ${booking.booking_no}`, "success");
    resetPaymentForm(bookingById(booking.id));
  });

  async function deletePayment(payment) {
    const ok = await confirmDelete("Delete this payment?", `${formatMoney(payment.amount)} received on ${formatDate(payment.paid_on)} will be removed from the booking and its bill.`);
    if (!ok) return;
    const { data: deleted, error } = await db.from("payments").delete().eq("id", payment.id).select("id");
    if (error || !deleted.length) {
      showToast("Couldn't delete: " + friendlyError(error || "Not found"), "error");
      return;
    }
    data.payments = data.payments.filter((p) => p.id !== payment.id);
    renderAllBookings();
    showToast("Payment deleted");
  }

  async function acceptClaim(claim) {
    const ok = await confirmDelete(
      "Confirm this payment?",
      `Only confirm once ${formatMoney(claim.amount)} (${claimRef(claim)}) has reached your bank account. It will be added to the booking and its bill.`,
      "Confirm received",
      false
    );
    if (!ok) return;
    const { error } = await db.rpc("accept_payment_claim", { p_claim_id: claim.id });
    if (error) {
      showToast("Couldn't confirm: " + friendlyError(error), "error");
      return;
    }
    await loadBookings();
    const confirmed = await afterPayment(claim.booking_id);
    if (!confirmed) showToast(`${formatMoney(claim.amount)} confirmed and added to the bill`, "success");
  }

  async function rejectClaim(claim) {
    const ok = await confirmDelete(
      "Mark as not received?",
      `Do this if ${formatMoney(claim.amount)} (${claimRef(claim)}) never reached your account. It will not be added to the bill.`,
      "Not received"
    );
    if (!ok) return;
    const { data: saved, error } = await db
      .from("payment_claims")
      .update({ status: "rejected", reviewed_at: new Date().toISOString() })
      .eq("id", claim.id)
      .select("id")
      .maybeSingle();
    if (error || !saved) {
      showToast("Couldn't update: " + friendlyError(error || "Not found"), "error");
      return;
    }
    data.claims = data.claims.filter((c) => c.id !== claim.id);
    renderAllBookings();
    showToast("Marked as not received");
  }

  // ---------------------------------------------------------------------------
  // Live updates: new enquiries appear without refreshing.
  // ---------------------------------------------------------------------------

  function subscribe() {
    if (channel) db.removeChannel(channel);
    const refreshEnquiries = debounce(loadEnquiries, 300);
    const refreshPlaces = debounce(loadPlaces, 300);
    const refreshReviews = debounce(loadReviews, 300);
    const refreshBookings = debounce(loadBookings, 300);
    channel = db
      .channel("admin-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "enquiries" }, (payload) => {
        if (payload.eventType === "INSERT") showToast(`New enquiry from ${payload.new.name} for ${payload.new.destination}`, "success");
        refreshEnquiries();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "places" }, refreshPlaces)
      .on("postgres_changes", { event: "*", schema: "public", table: "reviews" }, (payload) => {
        if (payload.eventType === "INSERT" && payload.new.source === "customer") {
          showToast(`New review from ${payload.new.customer_name}: ${stars(payload.new.rating)}`, "success");
        }
        refreshReviews();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "bookings" }, refreshBookings)
      .on("postgres_changes", { event: "*", schema: "public", table: "payments" }, refreshBookings)
      .on("postgres_changes", { event: "*", schema: "public", table: "payment_claims" }, (payload) => {
        if (payload.eventType === "INSERT") {
          showToast(
            `A customer sent ${payload.new.method === "bank_transfer" ? "a bank transfer" : "a UPI payment"} of ${formatMoney(payload.new.amount)}. Check it in Bookings & Bills.`,
            "success"
          );
        }
        refreshBookings();
      })
      .subscribe();
  }

  start();
})();
