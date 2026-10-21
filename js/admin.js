/* Admin portal: sign-in, enquiries overview, tourist places and reviews. */
(function () {
  "use strict";

  const { config, db, STATES, el, showToast, formatDate, stars, debounce } = window.App;

  const BUCKET = "place-images";
  const PUBLIC_PREFIX = `${config.supabaseUrl}/storage/v1/object/public/${BUCKET}/`;
  const MAX_PHOTO_SIDE = 1600;
  const STATUS_LABELS = { new: "New", contacted: "Contacted", booked: "Booked", closed: "Closed" };
  const PANEL_TITLES = { overview: "Overview", places: "Tourist Places", reviews: "Customer Reviews" };

  const data = { enquiries: [], places: [], reviews: [] };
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
  function confirmDelete(title, message) {
    const dialog = $("confirmDialog");
    $("confirmTitle").textContent = title;
    $("confirmMessage").textContent = message;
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
    await Promise.all([loadEnquiries(), loadPlaces(), loadReviews()]);
    subscribe();
  }

  function leaveApp() {
    if (channel) db.removeChannel(channel);
    channel = null;
    data.enquiries = [];
    data.places = [];
    data.reviews = [];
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
        el("span", { class: "pill " + (review.is_published ? "pill-shown" : "pill-hidden") }, review.is_published ? "Shown" : "Hidden")
      ),
      el("blockquote", {}, review.review_text),
      el(
        "p",
        { class: "item-meta" },
        el("strong", {}, review.customer_name),
        [review.customer_location, review.trip_name].filter(Boolean).map((part) => " · " + part).join(""),
        el("br"),
        "Added " + formatDate(review.created_at)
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
  // Live updates: new enquiries appear without refreshing.
  // ---------------------------------------------------------------------------

  function subscribe() {
    if (channel) db.removeChannel(channel);
    const refreshEnquiries = debounce(loadEnquiries, 300);
    const refreshPlaces = debounce(loadPlaces, 300);
    const refreshReviews = debounce(loadReviews, 300);
    channel = db
      .channel("admin-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "enquiries" }, (payload) => {
        if (payload.eventType === "INSERT") showToast(`New enquiry from ${payload.new.name} for ${payload.new.destination}`, "success");
        refreshEnquiries();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "places" }, refreshPlaces)
      .on("postgres_changes", { event: "*", schema: "public", table: "reviews" }, refreshReviews)
      .subscribe();
  }

  start();
})();
