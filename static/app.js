"use strict";
const $ = (s) => document.querySelector(s),
  screen = $("#screen"),
  dialog = $("#editor");
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const states = [
  "Proposed",
  "Planning",
  "Ready",
  "In progress",
  "Complete",
  "Cancelled",
];
const types = [
  "Flight",
  "Meeting",
  "Lodging",
  "Tour",
  "Restaurant",
  "Car rental",
  "Event",
  "Transportation",
  "Transit",
  "Meal",
  "Personal",
  "Note",
  "Other",
];
const newTypes = [
  "Flight",
  "Meeting",
  "Lodging",
  "Tour",
  "Restaurant",
  "Car rental",
  "Event",
  "Transportation",
  "Note",
];
let active = null,
  submit = null;
const undoStacks = new Map(),
  eventKeys = [
    "id",
    "title",
    "kind",
    "day",
    "start",
    "end",
    "location",
    "status",
    "notes",
    "confirmation_number",
    "end_day",
    "start_zone",
    "end_zone",
    "start_fold",
    "end_fold",
    "origin_id",
    "destination_id",
    "carrier",
    "flight_number",
    "departure_airport",
    "arrival_airport",
    "departure_terminal",
    "arrival_terminal",
    "departure_gate",
    "arrival_gate",
    "needs_file",
  ];
const snapshot = (e) =>
  Object.fromEntries(
    eventKeys.map((k) => [k, k === "end_day" ? e[k] || e.day : (e[k] ?? "")]),
  );
const sameEvent = (a, b) =>
  JSON.stringify(snapshot(a)) === JSON.stringify(snapshot(b));
// A Note marks a moment on the agenda and has no duration.
const isMoment = (e) => (e._source || e).kind === "Note";
const eventDocs = (t, e) =>
  (t.documents || []).filter(
    (d) =>
      !d.deleted_at &&
      d.status !== "Rejected" &&
      d.purpose === "engagement" &&
      d.event_id === e.id,
  );
// A placeholder Note still waiting for its document.
const needsFile = (t, e) =>
  !!(e._source || e).needs_file && !eventDocs(t, e._source || e).length;
function stackFor(id) {
  if (!undoStacks.has(id)) undoStacks.set(id, []);
  return undoStacks.get(id);
}
async function undoLast() {
  const id = active.id,
    stack = stackFor(id),
    last = stack.at(-1);
  if (!last) return;
  const button = $("#undo");
  button.disabled = true;
  try {
    const fresh = await api(`/api/trips/${id}`),
      current = fresh.events.find((e) => e.id === last.after.id);
    if (!current || !sameEvent(current, last.after)) {
      throw Error(
        "This activity changed after your edit. Undo was not applied.",
      );
    }
    if (last.before.confirmation_number !== last.after.confirmation_number) {
      const health = await api("/api/health");
      if (!health.features?.includes("confirmation_number"))
        throw Error(
          "Restart Hoku before undoing a confirmation number change.",
        );
    }
    await api(`/api/trips/${id}/events`, last.before);
    stack.pop();
    await trip(id);
    $("#notice").textContent = "Previous agenda item restored.";
  } catch (err) {
    $("#notice").textContent = err.message;
    button.disabled = false;
  }
}
async function api(path, body, signal) {
  const r = await fetch(
    path,
    body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        }
      : { signal },
  );
  const data = await r.json();
  if (!r.ok)
    throw Object.assign(Error(data.error || "Request failed"), {
      status: r.status,
      data,
    });
  return data;
}
function nav(page) {
  $("#home").classList.toggle("active", !active);
}
let restoringHistory = false;
function rememberView(view, id = null, mode = null, fromDashboard = false) {
  const route = {
    hoku: true,
    view,
    id: id === null ? null : String(id),
    mode,
    fromDashboard,
  };
  // Kept so a phone that reloads the page (after switching apps, say) comes
  // back to the same screen instead of the start page.
  try {
    localStorage.setItem("hoku-last-view", JSON.stringify(route));
  } catch {}
  if (restoringHistory) return;
  if (JSON.stringify(history.state) === JSON.stringify(route)) return;
  if (!history.state?.hoku) history.replaceState(route, "");
  else history.pushState(route, "");
}
async function restoreView(route) {
  restoringHistory = true;
  try {
    if (dialog.open) dialog.close();
    if (route?.hoku && route.view === "trip" && route.id)
      await trip(route.id, route.mode);
    else if (route?.hoku && route.view === "book" && route.id) {
      await trip(route.id);
      if (active && String(active.id) === route.id)
        await demoBook(active, route.fromDashboard ? () => dashboard() : null);
    } else await dashboard(route?.view === "accounts" ? "accounts" : "home");
  } catch (err) {
    await dashboard();
    $("#notice").textContent = err.message;
  } finally {
    restoringHistory = false;
  }
}
window.addEventListener("popstate", (event) => {
  restoreView(event.state).catch(
    (err) => ($("#notice").textContent = err.message),
  );
});
function displayDate(day) {
  const d = tripDate(day);
  return Number.isNaN(+d)
    ? String(day || "")
    : new Intl.DateTimeFormat("en-US", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }).format(d);
}
function dates(a, b) {
  return `${esc(displayDate(a))} — ${esc(displayDate(b))}`;
}
function field(name, label, type = "text", value = "", options = []) {
  return `<label>${esc(label)}${type === "select" ? `<select name="${name}">${options.map((x) => `<option ${x === value ? "selected" : ""}>${esc(x)}</option>`).join("")}</select>` : type === "textarea" ? `<textarea name="${name}">${esc(value)}</textarea>` : `<input name="${name}" type="${type}" value="${esc(value)}" ${["date", "time"].includes(type) ? "required" : ""}>`}</label>`;
}
let modalBusy = false,
  backdropSaves = false,
  backdropDown = false;
function modal(title, fields, handler, actionLabel = "Save") {
  $("#edit-delete-trip")?.remove();
  $("#form-title").textContent = title;
  $("#fields").innerHTML = fields;
  $("#error").textContent = "";
  const button = $('#form button[type="submit"]');
  button.textContent = actionLabel;
  button.hidden = false;
  button.disabled = false;
  submit = handler;
  backdropSaves = ["Save", "Confirm change"].includes(actionLabel);
  backdropDown = false;
  $("#close").title = "Discard changes";
  $("#close").setAttribute("aria-label", "Discard changes");
  if (!dialog.open) dialog.showModal();
  const address = $("#form").elements.location;
  if (address?.type === "text") bindAddressSearch(address);
}
function outsideDialog(e) {
  const r = dialog.getBoundingClientRect();
  return (
    e.target === dialog &&
    (e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom)
  );
}
dialog.addEventListener("pointerdown", (e) => {
  backdropDown = outsideDialog(e);
});
dialog.addEventListener("click", (e) => {
  if (!backdropDown || !outsideDialog(e) || modalBusy) return;
  backdropDown = false;
  const button = $('#form button[type="submit"]');
  if (button.hidden) {
    dialog.close();
    return;
  }
  if (backdropSaves) $("#form").requestSubmit();
});
dialog.addEventListener("cancel", (e) => {
  if (modalBusy) e.preventDefault();
});
$("#close").onclick = () => {
  if (!modalBusy) dialog.close();
};
$("#form").onsubmit = async (e) => {
  e.preventDefault();
  if (modalBusy) return;
  modalBusy = true;
  const button = $('#form button[type="submit"]');
  button.disabled = true;
  $("#close").disabled = true;
  try {
    await submit(Object.fromEntries(new FormData(e.target)));
    dialog.close();
    $("#notice").textContent = "Saved successfully.";
  } catch (err) {
    $("#error").textContent = err.message;
  } finally {
    modalBusy = false;
    button.disabled = false;
    $("#close").disabled = false;
  }
};
async function requireMulti() {
  const health = await api("/api/health");
  if (!health.features?.includes("multi_destination"))
    throw Error("Restart Hoku to enable multi-destination support.");
}
const timeZones = () => [
  "UTC",
  ...(Intl.supportedValuesOf?.("timeZone") || [
    "America/Denver",
    "America/New_York",
    "Pacific/Honolulu",
    "Asia/Tokyo",
    "Europe/London",
  ]),
];
// Offline city reference. Labels disambiguate common names; no searches leave this device.
const citiesLocal = [
  ["Honolulu, Hawaii, US", "Pacific/Honolulu"],
  ["Orlando, Florida, US", "America/New_York"],
  ["Denver, Colorado, US", "America/Denver"],
  ["Colorado Springs, Colorado, US", "America/Denver"],
  ["Washington, DC, US", "America/New_York"],
  ["New York, New York, US", "America/New_York"],
  ["Los Angeles, California, US", "America/Los_Angeles"],
  ["San Francisco, California, US", "America/Los_Angeles"],
  ["San Diego, California, US", "America/Los_Angeles"],
  ["Seattle, Washington, US", "America/Los_Angeles"],
  ["Las Vegas, Nevada, US", "America/Los_Angeles"],
  ["Phoenix, Arizona, US", "America/Phoenix"],
  ["Chicago, Illinois, US", "America/Chicago"],
  ["Dallas, Texas, US", "America/Chicago"],
  ["Houston, Texas, US", "America/Chicago"],
  ["Atlanta, Georgia, US", "America/New_York"],
  ["Boston, Massachusetts, US", "America/New_York"],
  ["Miami, Florida, US", "America/New_York"],
  ["Anchorage, Alaska, US", "America/Anchorage"],
  ["Tokyo, Japan", "Asia/Tokyo"],
  ["Osaka, Japan", "Asia/Tokyo"],
  ["Yokohama, Japan", "Asia/Tokyo"],
  ["Seoul, South Korea", "Asia/Seoul"],
  ["Busan, South Korea", "Asia/Seoul"],
  ["Singapore", "Asia/Singapore"],
  ["Sydney, Australia", "Australia/Sydney"],
  ["Canberra, Australia", "Australia/Sydney"],
  ["Melbourne, Australia", "Australia/Melbourne"],
  ["Perth, Australia", "Australia/Perth"],
  ["Auckland, New Zealand", "Pacific/Auckland"],
  ["New Delhi, India", "Asia/Kolkata"],
  ["Mumbai, India", "Asia/Kolkata"],
  ["Bengaluru, India", "Asia/Kolkata"],
  ["London, United Kingdom", "Europe/London"],
  ["Paris, France", "Europe/Paris"],
  ["Berlin, Germany", "Europe/Berlin"],
  ["Rome, Italy", "Europe/Rome"],
  ["Brussels, Belgium", "Europe/Brussels"],
  ["Toronto, Canada", "America/Toronto"],
  ["Vancouver, Canada", "America/Vancouver"],
  ["Mexico City, Mexico", "America/Mexico_City"],
  ["Dubai, UAE", "Asia/Dubai"],
  ["Bangkok, Thailand", "Asia/Bangkok"],
  ["Manila, Philippines", "Asia/Manila"],
  ["Taipei, Taiwan", "Asia/Taipei"],
  ["Hong Kong", "Asia/Hong_Kong"],
  ["Jakarta, Indonesia", "Asia/Jakarta"],
  ["Kuala Lumpur, Malaysia", "Asia/Kuala_Lumpur"],
];
const cityCatalog = [
  ...citiesLocal,
  ...timeZones()
    .filter((z) => z.includes("/"))
    .map((z) => [
      z.split("/").at(-1).replaceAll("_", " ") + " (" + z.split("/")[0] + ")",
      z,
    ]),
];
function resolveCity(value) {
  const q = value.trim().toLowerCase();
  const exact = cityCatalog.find(([name]) => name.toLowerCase() === q);
  if (exact) return exact[1];
  const matches = cityCatalog.filter(
    ([name]) => name.split(/,| \(/)[0].toLowerCase() === q,
  );
  const unique = [...new Set(matches.map((x) => x[1]))];
  return unique.length === 1 ? unique[0] : "";
}
function cityDatalist() {
  return `<datalist id="city-options">${[...new Set(cityCatalog.map((c) => c[0]))].map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist>`;
}
function cityInput() {
  return '<label>City / destination<input data-city required autocomplete="off" placeholder="Enter city"></label><div class="city-resolution"><small data-resolved></small><details data-custom hidden><summary>Manual location options</summary><label>Time zone<input data-zone list="zone-options" placeholder="IANA time zone"></label></details></div>';
}
function bindCityAutocomplete(input, onMatch) {
  input.removeAttribute("list");
  input.autocomplete = "off";
  input.setAttribute("aria-autocomplete", "inline");
  let timer,
    seq = 0,
    proposal = null,
    suppress = false;
  const cancelPending = () => {
    clearTimeout(timer);
    ++seq;
  };
  const commit = () => {
    if (!proposal) return false;
    const match = proposal.match;
    proposal = null;
    cancelPending();
    input.setSelectionRange(input.value.length, input.value.length);
    onMatch(match);
    return true;
  };
  const reject = () => {
    if (!proposal) return;
    const typed = proposal.typed;
    proposal = null;
    cancelPending();
    input.value = typed;
    input.setSelectionRange(typed.length, typed.length);
    suppress = true;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    suppress = false;
  };
  const normalized = (value) =>
    value
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  input.addEventListener("input", (e) => {
    if (suppress) return;
    proposal = null;
    cancelPending();
    const typed = input.value,
      q = typed.trim(),
      current = seq;
    if (q.length < 3 || e.inputType?.startsWith("delete")) return;
    timer = setTimeout(async () => {
      let rows = [];
      try {
        rows =
          (await api("/api/location-reference", { kind: "city", query: q }))
            .matches || [];
      } catch {}
      if (
        current !== seq ||
        !input.isConnected ||
        document.activeElement !== input ||
        input.value !== typed ||
        input.selectionStart !== typed.length ||
        input.selectionEnd !== typed.length
      )
        return;
      const local = citiesLocal
        .filter(([label]) => normalized(label).startsWith(normalized(q)))
        .map(([label, zone]) => ({ label, zone }));
      const matches = [...rows, ...local];
      const exact = matches.find((r) => normalized(r.label) === normalized(q));
      if (exact) {
        onMatch({ ...exact, label: typed });
        return;
      }
      const match = matches.find(
        (r) =>
          r.label.toLowerCase().startsWith(typed.toLowerCase()) &&
          r.label.length > typed.length,
      );
      if (!match) return;
      proposal = { typed, match };
      input.value = match.label;
      input.setSelectionRange(typed.length, match.label.length);
    }, 150);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && proposal) {
      e.preventDefault();
      e.stopPropagation();
      reject();
    } else if (
      proposal &&
      ["Tab", "Enter", "ArrowRight", "End"].includes(e.key)
    ) {
      if (e.key !== "Tab") e.preventDefault();
      commit();
    } else if (e.key === "Escape") cancelPending();
  });
  input.addEventListener("blur", () => {
    commit();
    cancelPending();
  });
  input.addEventListener("click", () => {
    if (proposal && input.selectionStart === input.selectionEnd) commit();
  });
}
function bindLocationReference(input, kind, onMatch = () => {}) {
  if (kind === "city") {
    bindCityAutocomplete(input, onMatch);
    return;
  }
  const list = document.createElement("div");
  list.className = "location-reference-results";
  list.setAttribute("aria-live", "polite");
  list.hidden = true;
  input.after(list);
  input.removeAttribute("list");
  input.autocomplete = "off";
  let timer,
    seq = 0,
    picking = false;
  const close = () => {
    list.hidden = true;
    list.replaceChildren();
  };
  const show = (rows, source) => {
    list.replaceChildren();
    list.hidden = false;
    if (!rows.length) {
      list.textContent =
        kind === "address" && source !== "reference"
          ? "Address reference data not installed — enter the address manually."
          : "No matching location — enter manually.";
      return;
    }
    for (const row of rows) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = row.label;
      b.addEventListener("click", () => {
        picking = true;
        clearTimeout(timer);
        ++seq;
        input.value = row.label;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        onMatch(row);
        picking = false;
        close();
      });
      list.append(b);
    }
  };
  input.addEventListener("input", () => {
    if (picking) return;
    clearTimeout(timer);
    const q = input.value.trim(),
      current = ++seq;
    close();
    if (q.length < 3) return;
    timer = setTimeout(async () => {
      try {
        const result = await api("/api/location-reference", { kind, query: q });
        if (current !== seq || !input.isConnected) return;
        const rows = [...result.matches];
        if (kind === "city")
          for (const [label, zone] of cityCatalog.filter(([label]) =>
            label.toLowerCase().includes(q.toLowerCase()),
          )) {
            if (!rows.some((r) => r.label === label))
              rows.push({ label, zone });
          }
        show(rows.slice(0, 8), result.source);
      } catch {
        if (current === seq && input.isConnected) {
          const rows =
            kind === "city"
              ? cityCatalog
                  .filter(([label]) =>
                    label.toLowerCase().includes(q.toLowerCase()),
                  )
                  .map(([label, zone]) => ({ label, zone }))
              : [];
          show(rows.slice(0, 8), "unavailable");
        }
      }
    }, 200);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      close();
    }
  });
}
// Live address search (through Hoku's server). Results near the item's
// selected trip city come first. Typing freely always works.
function bindAddressSearch(input) {
  const list = document.createElement("div");
  list.className = "location-reference-results";
  list.hidden = true;
  input.after(list);
  input.autocomplete = "off";
  let timer,
    seq = 0;
  const close = () => {
    list.hidden = true;
    list.replaceChildren();
  };
  const cityName = () => {
    const form = input.form,
      id = (form?.elements.origin_id || form?.elements.destination_id)?.value;
    return (
      (active?.destinations || []).find((d) => String(d.id) === String(id))
        ?.name || ""
    );
  };
  input.addEventListener("input", (e) => {
    if (e.isTrusted === false && input.dataset.picked) return;
    delete input.dataset.picked;
    clearTimeout(timer);
    const q = input.value.trim(),
      current = ++seq;
    if (q.length < 3) return close();
    timer = setTimeout(async () => {
      try {
        const r = await api("/api/address-search", {
          query: q,
          city: cityName(),
        });
        if (current !== seq || !input.isConnected) return;
        list.replaceChildren();
        for (const row of r.matches) {
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = row.label;
          b.addEventListener("mousedown", (ev) => ev.preventDefault());
          b.addEventListener("click", () => {
            ++seq;
            input.dataset.picked = "1";
            input.value = row.label;
            close();
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          list.append(b);
        }
        list.hidden = !r.matches.length;
      } catch {
        if (current === seq) close();
      }
    }, 350);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !list.hidden) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  input.addEventListener("blur", () => setTimeout(close, 150));
}
function bindCityInput(row) {
  const input = row.querySelector("[data-city]"),
    manual = row.querySelector("[data-zone]"),
    status = row.querySelector("[data-resolved]"),
    custom = row.querySelector("[data-custom]");
  let selected = null;
  const update = () => {
    if (selected?.label !== input.value) selected = null;
    const resolved = selected?.zone || resolveCity(input.value);
    row.dataset.resolvedZone = resolved;
    if (resolved) {
      status.textContent = "";
      manual.value = "";
      custom.hidden = true;
      custom.open = false;
    } else if (!input.value.trim()) {
      status.textContent = "";
      custom.hidden = true;
      custom.open = false;
    }
  };
  input.addEventListener("input", update);
  input.addEventListener("change", () => {
    update();
    if (input.value.trim() && !row.dataset.resolvedZone) {
      status.textContent = "Choose a matching city or enter a time zone.";
      custom.hidden = false;
    }
  });
  bindLocationReference(input, "city", (result) => {
    selected = result;
    update();
  });
  update();
}
function readCity(row) {
  const name = row.querySelector("[data-city]").value.trim(),
    zone =
      row.dataset.resolvedZone || row.querySelector("[data-zone]").value.trim();
  if (!name || !zone) {
    const custom = row.querySelector("[data-custom]");
    custom.hidden = false;
    custom.open = true;
    throw Error(
      "Choose a matching city or enter the time zone for an unlisted city.",
    );
  }
  return { name, zone };
}
const zoneDatalist = () =>
  `<datalist id="zone-options">${[...new Set(timeZones())].map((z) => `<option value="${esc(z)}"></option>`).join("")}</datalist>`;
function zoneField(name, label, value = "") {
  return `<label>${esc(label)}<input list="zone-options" name="${name}" value="${esc(value)}" placeholder="IANA time zone" autocomplete="off"></label>`;
}
function foldField(name, label, value) {
  return `<label>${esc(label)}<select name="${name}"><option value="" ${value == null || value === "" ? "selected" : ""}>Automatic (normal time)</option><option value="0" ${String(value) === "0" ? "selected" : ""}>First occurrence</option><option value="1" ${String(value) === "1" ? "selected" : ""}>Second occurrence</option></select></label>`;
}
function cityField(name, label, value = "", required = false) {
  return `<label>${esc(label)}<select name="${name}" ${required ? "required" : ""}><option value="">${required ? "Choose city" : "Not set"}</option>${(active?.destinations || []).map((d) => `<option value="${d.id}" ${String(value) === String(d.id) ? "selected" : ""}>${esc(d.name)} · ${esc(d.zone)}</option>`).join("")}</select></label>`;
}
// Which trip city you're in at a local date and time, from the itinerary:
// a hotel stay covering that time, else the last arrival before it, else the
// departure city of the next leg (local trips within one city don't count).
// Mirrors itinerary.city_at(). Returns a destination id as a string, or "".
function cityAt(date, time = "00:00", excludeStay = null) {
  const cities = active?.destinations || [];
  if (!date || !cities.length) return "";
  if (cities.length === 1) return String(cities[0].id);
  const moment = date + "T" + time;
  const stays = (active.hotel_stays || []).filter(
    (s) =>
      s.id !== excludeStay &&
      s.status !== "Cancelled" &&
      s.destination_id &&
      s.checkin_day + "T" + s.checkin_time <= moment &&
      moment < s.checkout_day + "T" + s.checkout_time,
  );
  const planned = [...new Set(stays.map((s) => String(s.destination_id)))];
  if (planned.length === 1) return planned[0];
  const legs = (active.events || [])
    .filter(
      (e) =>
        ["Flight", "Transportation", "Transit"].includes(e.kind) &&
        e.status !== "Cancelled" &&
        e.origin_id &&
        e.destination_id &&
        e.origin_id !== e.destination_id,
    )
    .map((e) => ({
      from: String(e.origin_id),
      to: String(e.destination_id),
      leaves: e.day + "T" + e.start,
      arrives: (e.end_day || e.day) + "T" + e.end,
    }));
  const arrived = legs
    .filter((l) => l.arrives <= moment)
    .sort((x, y) => (x.arrives < y.arrives ? -1 : 1))
    .pop();
  if (arrived) return arrived.to;
  const next = legs
    .filter((l) => l.leaves >= moment)
    .sort((x, y) => (x.leaves < y.leaves ? -1 : 1))[0];
  return next ? next.from : "";
}
// A trip city named in an address ("Cocoa" or "1 Main St, Cocoa Beach").
function cityInAddress(address) {
  const text = (address || "").trim().toLowerCase();
  if (text.length < 4) return "";
  const hits = (active?.destinations || []).filter((c) => {
    const base = c.name.split(/,| \(/)[0].trim().toLowerCase();
    return base.length > 2 && (text.includes(base) || base.startsWith(text));
  });
  return hits.length === 1 ? String(hits[0].id) : "";
}
function suggestedCityField(name, value = "") {
  return `<div class="suggested-city"><p class="city-hint" id="city-suggestion"></p><div id="city-fallback" hidden>${cityField(name, "City", value)}</div></div>`;
}
// Short zone name for a date, such as "HST" or "EST" (falls back to the zone id).
function zoneAbbr(zone, date) {
  try {
    return (
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        timeZoneName: "short",
      })
        .formatToParts(new Date((date || active?.start_date) + "T12:00:00Z"))
        .find((x) => x.type === "timeZoneName")?.value || zone
    );
  } catch {
    return zone;
  }
}
// The item's city only sets its time zone, so it shows as a quiet hint under
// the address ("Time zone: Honolulu (HST) · change") and becomes a question
// only when it can't be worked out.
function bindSuggestedCity(name, dateField, timeField, excludeStay) {
  const form = $("#form"),
    select = form.elements[name],
    status = $("#city-suggestion"),
    fallback = $("#city-fallback");
  if (!select) return;
  const cities = active.destinations || [];
  const original = select.value;
  let override = false,
    picking = false;
  const show = () => {
    const c = cities.find((x) => String(x.id) === select.value);
    if (!cities.length) {
      status.textContent = "";
      fallback.hidden = true;
      return;
    }
    if (c && !picking) {
      const city = c.name.split(",")[0];
      status.innerHTML = `Time zone: ${esc(city)} (${esc(zoneAbbr(c.zone, form.elements[dateField]?.value))})${cities.length > 1 ? ' · <button type="button" class="link-button" id="city-change">change</button>' : ""}`;
      fallback.hidden = true;
      const change = $("#city-change");
      if (change)
        change.onclick = () => {
          picking = true;
          show();
          select.focus();
        };
    } else {
      status.textContent = c
        ? "Time zone:"
        : "Which city is this in? It sets the time zone.";
      fallback.hidden = false;
    }
  };
  function update() {
    if (!override) {
      const address = form.elements.location?.value || "";
      select.value =
        cityInAddress(address) ||
        original ||
        cityAt(
          form.elements[dateField]?.value,
          form.elements[timeField]?.value,
          excludeStay,
        );
    }
    show();
  }
  select.addEventListener("change", () => {
    override = true;
    picking = false;
    show();
  });
  [
    form.elements.location,
    form.elements[dateField],
    form.elements[timeField],
  ].forEach((input) => input?.addEventListener("input", update));
  update();
}
function mapLink(address) {
  return `<a class="map-link" href="https://www.google.com/maps/search/?api=1&amp;query=${encodeURIComponent(address)}" target="_blank" rel="noopener noreferrer" title="Open address in Google Maps (external site)">${esc(address)}</a>`;
}
function newTrip(existing = {}) {
  const editing = !!existing.id,
    legacy = editing && !(existing.destinations || []).length;
  modal(
    editing ? "Edit trip" : "Create trip",
    field("title", "Trip name", "text", existing.title) +
      (legacy
        ? field("destination", "Destination", "text", existing.destination)
        : "") +
      '<p class="muted">Add cities, including the origin if needed. Time zones are resolved automatically.</p><div id="destination-inputs"></div><button type="button" id="more-destination">+ Add city</button>' +
      cityDatalist() +
      zoneDatalist() +
      field("start_date", "Earliest local date", "date", existing.start_date) +
      field("end_date", "Latest local date", "date", existing.end_date) +
      field("state", "Status", "select", existing.state || "Proposed", states) +
      field(
        "description",
        "Purpose / overview",
        "textarea",
        existing.description,
      ) +
      (editing
        ? '<p class="muted">Changing trip dates does not move existing agenda items. Adjust conflicting items first.</p>'
        : ""),
    async (data) => {
      await requireMulti();
      data.destinations = [
        ...$("#destination-inputs").querySelectorAll(".destination-row"),
      ].map(readCity);
      if (editing) {
        await api(`/api/trips/${existing.id}/edit`, data);
        await dashboard("trips");
      } else {
        const t = await api("/api/trips", data);
        await trip(t.id);
      }
    },
  );
  const add = (value = {}) => {
    if ($("#destination-inputs").children.length >= 30) return;
    const row = document.createElement("div");
    row.className = "destination-row";
    row.innerHTML =
      cityInput() +
      '<button type="button" class="remove-city" title="Remove city">Remove</button>';
    $("#destination-inputs").append(row);
    row.querySelector("[data-city]").value = value.name || "";
    bindCityInput(row);
    if (value.zone && !row.dataset.resolvedZone) {
      row.querySelector("[data-zone]").value = value.zone;
      row.querySelector("[data-custom]").hidden = false;
      row.querySelector("[data-custom]").open = true;
    }
    row.querySelector("button").onclick = () => {
      if (legacy || $("#destination-inputs").children.length > 1) row.remove();
    };
  };
  if (editing) {
    (existing.destinations || []).forEach(add);
  } else add();
  $("#more-destination").onclick = () => add();
  if (editing && !existing.deleted_at && existing.can_edit !== false) {
    const button = document.createElement("button");
    button.type = "button";
    button.id = "edit-delete-trip";
    button.className = "danger";
    button.textContent = "Delete trip";
    button.onclick = () => confirmDeleteTrip(existing);
    $('#form button[type="submit"]').after(button);
  }
}

function confirmDeleteTrip(t) {
  modal(
    "Delete trip",
    `<p>Move <strong>${esc(t.title || t.summary?.title || `Trip ${t.trip_reference || `#${t.id}`}`)}</strong> to Deleted trips? You can restore it for 180 days before permanent deletion.</p>`,
    async () => {
      await lifecycle(t.id, "delete");
      dashboardFilter = "Active";
      await dashboard("trips");
    },
    "Delete trip",
  );
}
function addCity() {
  const tid = active.id;
  modal(
    "Add destination",
    `<div id="single-city">${cityInput()}</div>` +
      cityDatalist() +
      zoneDatalist(),
    async () => {
      await requireMulti();
      await api(`/api/trips/${tid}/destinations`, readCity($("#single-city")));
      await trip(tid);
    },
  );
  bindCityInput($("#single-city"));
}
function hotelModal(stay = {}) {
  const tid = active.id;
  modal(
    stay.id ? "Edit hotel stay" : "Add hotel stay",
    field("title", "Hotel name", "text", stay.title) +
      field("location", "Address / location", "text", stay.location) +
      suggestedCityField("destination_id", stay.destination_id) +
      field(
        "confirmation_number",
        "Confirmation number",
        "text",
        stay.confirmation_number,
      ) +
      `<div class="endpoint-fields"><fieldset><legend>Check-in</legend>${field("checkin_day", "Date", "date", stay.checkin_day || active.start_date)}${field("checkin_time", "Time", "time", stay.checkin_time || "15:00")}</fieldset><fieldset><legend>Check-out</legend>${field("checkout_day", "Date", "date", stay.checkout_day || active.end_date)}${field("checkout_time", "Time", "time", stay.checkout_time || "11:00")}</fieldset></div>` +
      `<input type="hidden" name="status" value="${esc(stay.status || "Confirmed")}">` +
      field("notes", "Notes", "textarea", stay.notes) +
      "<details><summary>Advanced time settings</summary>" +
      foldField("checkin_fold", "Check-in repeated hour", stay.checkin_fold) +
      foldField(
        "checkout_fold",
        "Check-out repeated hour",
        stay.checkout_fold,
      ) +
      '</details><p class="muted">A linked check-in and check-out will appear separately on the agenda.</p>',
    async (data) => {
      await requireMulti();
      if (stay.id) data.id = stay.id;
      await api(`/api/trips/${tid}/hotel-stays`, data);
      await trip(tid);
    },
  );
  bindSuggestedCity("destination_id", "checkin_day", "checkin_time", stay.id);
}
let dashboardFilter = "Active";
let demoSession = null,
  demoScope = "mine";
async function selectDemoUser(email, discardNotes = false) {
  // Choosing another account signs the current person out.
  const user = demoSession?.user,
    leaving = user && (user.acting_by?.email || user.email);
  await finishNotes();
  if (
    leaving &&
    leaving !== email &&
    notesDrafts(leaving).length &&
    !discardNotes
  )
    return confirmDiscardNotes(email);
  await api("/api/demo-session", { email });
  closeAccount();
  if (leaving && leaving !== email)
    notesDrafts(leaving).forEach((key) => localStorage.removeItem(key));
  demoScope = "mine";
  await dashboard("trips");
}
function confirmDiscardNotes(email) {
  modal(
    "Unsaved trip notes",
    `<p>Some trip notes you typed haven't been saved yet. Changing profile deletes them from this browser.</p><div class="view-actions"><button type="button" id="notes-stay" class="primary">Go back</button><button type="button" id="notes-discard" class="danger">Delete them and change profile</button></div>`,
    async () => {},
  );
  $('#form button[type="submit"]').hidden = true;
  $("#notes-stay").onclick = () => dialog.close();
  $("#notes-discard").onclick = () => {
    dialog.close();
    selectDemoUser(email, true).catch(
      (e) => ($("#notice").textContent = e.message),
    );
  };
}
// Per-browser display-name preferences.
function loadPreviewPreferences(key, valid) {
  try {
    const rows = JSON.parse(localStorage.getItem(key) || "[]");
    return new Map(
      Array.isArray(rows)
        ? rows.filter(
            (row) =>
              Array.isArray(row) &&
              row.length === 2 &&
              typeof row[0] === "string" &&
              valid(row[1]),
          )
        : [],
    );
  } catch {
    return new Map();
  }
}
const previewNames = loadPreviewPreferences(
  "hoku-demo-names",
  (v) => typeof v === "string" && v.length > 0 && v.length <= 100,
);
function savePreviewPreferences() {
  try {
    localStorage.setItem("hoku-demo-names", JSON.stringify([...previewNames]));
  } catch {}
}
function scopeOptions() {
  return `<option value="mine" ${demoScope === "mine" ? "selected" : ""}>My trips</option><option value="shared" ${demoScope === "shared" ? "selected" : ""}>Shared trips</option>${demoSession.user?.role === "admin" ? `<option value="all" ${demoScope === "all" ? "selected" : ""}>All trips</option>` : ""}`;
}
function personName(email) {
  const u = (demoSession?.users || []).find((x) => x.email === email);
  return u ? previewName(u) : email;
}
function previewName(u) {
  return previewNames.get(u.email) || u.name;
}
function accountSettingsPreview() {
  const user = demoSession?.user;
  if (!user) {
    dashboard("accounts");
    return;
  }
  const acting = user.acting_by;
  const others = (demoSession.users || []).filter(
    (u) =>
      u.email !== (acting?.email || user.email) &&
      !(demoSession.delegates || []).some((d) => d.email === u.email),
  );
  const delegation = `<h3>Acting for someone</h3>${acting ? `<p>You're acting for <strong>${esc(user.email)}</strong>. Changes you make are recorded as yours on their behalf.</p><button type="button" id="act-self" class="primary">Back to my own account</button>` : (demoSession.can_act_for || []).length ? `<p class="muted">You can act for:</p><div class="view-actions">${demoSession.can_act_for.map((u) => `<button type="button" data-act-for="${esc(u.email)}">Act for ${esc(previewName(u))}</button>`).join("")}</div>` : '<p class="muted">Nobody has made you their delegate.</p>'}<h3>People who can act for you</h3><p class="muted">A delegate signs in as themselves and can do everything you can on your trips (except administrator tasks). They never need your email login.</p>${(demoSession.delegates || []).map((d) => `<div class="side-row"><span><strong>${esc(previewName(d))}</strong><small>${esc(d.email)}</small></span><button type="button" class="danger" data-delegate-remove="${esc(d.email)}">Remove</button></div>`).join("") || '<p class="muted">No delegates.</p>'}${acting ? "" : `<label>Add a delegate<select id="delegate-add"><option value="">Choose a person…</option>${others.map((u) => `<option value="${esc(u.email)}">${esc(previewName(u))} (${esc(u.email)})</option>`).join("")}</select></label>`}`;
  modal(
    "Account settings",
    field("display_name", "Display name", "text", previewName(user)) +
      `<label>Email<input value="${esc(user.email)}" readonly></label><div class="view-actions"><button type="button" id="profile-theme">Theme: ${document.body.classList.contains("light") ? "Light" : "Dark"}</button><button type="button" id="profile-switch">Change profile</button></div>` +
      `<div class="delegation-settings">${delegation}</div>`,
    async (data) => {
      const name = String(data.display_name || "").trim();
      if (!name || name.length > 100)
        throw Error("Enter a display name of 1–100 characters.");
      previewNames.set(user.email, name);
      savePreviewPreferences();
    },
  );
  $("#profile-theme").onclick = () => {
    document.body.classList.toggle("light");
    localStorage.setItem(
      "hoku-theme",
      document.body.classList.contains("light") ? "light" : "dark",
    );
    $("#profile-theme").textContent =
      "Theme: " +
      (document.body.classList.contains("light") ? "Light" : "Dark");
  };
  $("#profile-switch").onclick = () => {
    dialog.close();
    dashboard("accounts");
  };
  const actAs = async (email) => {
    try {
      await finishNotes();
      await api("/api/account/act-as", { email });
      closeAccount();
      dialog.close();
      await dashboard();
    } catch (err) {
      $("#error").textContent = err.message;
    }
  };
  if ($("#act-self")) $("#act-self").onclick = () => actAs(null);
  $("#fields")
    .querySelectorAll("[data-act-for]")
    .forEach((b) => (b.onclick = () => actAs(b.dataset.actFor)));
  const changeDelegate = async (action, email) => {
    try {
      const r = await api("/api/account/delegates", { action, email });
      demoSession.delegates = r.delegates;
      accountSettingsPreview();
    } catch (err) {
      $("#error").textContent = err.message;
    }
  };
  $("#fields")
    .querySelectorAll("[data-delegate-remove]")
    .forEach(
      (b) =>
        (b.onclick = () => changeDelegate("remove", b.dataset.delegateRemove)),
    );
  if ($("#delegate-add"))
    $("#delegate-add").onchange = (e) =>
      e.target.value && changeDelegate("add", e.target.value);
}
function manageUsers() {
  if (demoSession?.user?.role !== "admin") return;
  const members = demoSession.managed_users || [];
  const adminCount = members.filter(
    (u) => u.active && u.role === "admin",
  ).length;
  modal(
    "Manage users",
    `<div class="section-head"><h3>Accounts</h3><button type="button" id="add-profile">+ Add user</button></div>${members.map((u) => `<div class="side-row user-admin-row"><span><strong>${esc(previewName(u))}</strong><small>${esc(u.email)} · ${u.role === "admin" ? "Administrator" : u.active ? "Active" : "Inactive"}</small></span>${u.role !== "admin" ? `<div class="view-actions"><button type="button" data-user-promote="${esc(u.email)}" ${u.active ? "" : "disabled"}>Promote</button><button type="button" data-user-toggle="${esc(u.email)}">${u.active ? "Inactivate" : "Activate"}</button><button type="button" class="danger" data-user-remove="${esc(u.email)}">Remove</button></div>` : `<div class="view-actions"><button type="button" class="danger" data-user-demote="${esc(u.email)}" ${u.active && adminCount <= 1 ? 'disabled title="At least one active administrator must remain"' : ""}>Demote</button></div>`}</div>`).join("")}`,
    async () => {},
    "Close",
  );
  $('#form button[type="submit"]').hidden = true;
  const update = async (action, email, name) => {
    await api("/api/admin/users", { action, email, name });
    await dashboard("trips");
  };
  $("#add-profile").onclick = () =>
    modal(
      "Add user",
      field("name", "Display name") + field("email", "Email address", "email"),
      async (data) => update("add", data.email, data.name),
      "Add user",
    );
  $("#fields")
    .querySelectorAll("[data-user-toggle]")
    .forEach(
      (b) =>
        (b.onclick = () => {
          const u = members.find((x) => x.email === b.dataset.userToggle);
          modal(
            u.active ? "Inactivate user" : "Activate user",
            `<p>${u.active ? "Disable access for" : "Restore access for"} <strong>${esc(previewName(u))}</strong>?</p>`,
            async () => update(u.active ? "inactivate" : "activate", u.email),
            u.active ? "Inactivate" : "Activate",
          );
        }),
    );
  $("#fields")
    .querySelectorAll("[data-user-remove]")
    .forEach(
      (b) =>
        (b.onclick = () => {
          const u = members.find((x) => x.email === b.dataset.userRemove);
          modal(
            "Remove user",
            `<p>Permanently remove <strong>${esc(previewName(u))}</strong>? Their trip memberships will be removed. Sole-traveler trips will be archived for 180 days. Shared trips they own transfer to the next traveler alphabetically and are scheduled for archival 30 days after the trip end date.</p>`,
            async () => {
              await update("remove", u.email);
              previewNames.delete(u.email);
              savePreviewPreferences();
            },
            "Remove user",
          );
        }),
    );
  $("#fields")
    .querySelectorAll("[data-user-demote]")
    .forEach(
      (b) =>
        (b.onclick = () => {
          const u = members.find((x) => x.email === b.dataset.userDemote);
          modal(
            "Demote administrator",
            `<p>Return <strong>${esc(previewName(u))}</strong> to Member?</p>`,
            async () => update("demote", u.email),
            "Demote",
          );
        }),
    );
  $("#fields")
    .querySelectorAll("[data-user-promote]")
    .forEach(
      (b) =>
        (b.onclick = () => {
          const u = members.find((x) => x.email === b.dataset.userPromote);
          modal(
            "Promote administrator",
            `<p>Make <strong>${esc(previewName(u))}</strong> an administrator? Administrators can see and manage every trip and all users.</p>`,
            async () => update("promote", u.email),
            "Promote",
          );
        }),
    );
}
// Administrator settings for the model service and per-task model choice.
async function aiSettings() {
  let settings;
  try {
    settings = await api("/api/admin/ai");
  } catch (err) {
    $("#notice").textContent = err.message;
    return;
  }
  const cfg = settings.config;
  let models = [];
  const option = (value, label, selected) =>
    `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(label)}</option>`;
  const modelLabel = (m) =>
    [
      m.name,
      m.size,
      (m.capabilities || []).includes("vision") ? "reads images" : "",
    ]
      .filter(Boolean)
      .join(" · ");
  const chatModels = () =>
    models.filter(
      (m) => !m.capabilities || m.capabilities.includes("completion"),
    );
  const modelOptions = (selected) => {
    const list = chatModels();
    const missing =
      selected && selected !== "auto" && !list.some((m) => m.name === selected)
        ? option(selected, selected + " (not found)", selected)
        : "";
    return (
      list.map((m) => option(m.name, modelLabel(m), selected)).join("") +
      missing
    );
  };
  const selects = () => {
    $("#ai-default-model").innerHTML =
      option("auto", "Auto", cfg.default_model) +
      modelOptions(cfg.default_model);
    for (const task of settings.tasks) {
      const current = cfg.models[task.key] || "";
      $(`[data-ai-task="${task.key}"]`).innerHTML =
        option("", "Same as default", current) +
        option("auto", "Auto", current) +
        modelOptions(current);
    }
  };
  const formValues = () => {
    const f = $("#form").elements;
    const values = {
      api: f.ai_api.value,
      url: f.ai_url.value,
      api_key: f.ai_key.value,
      auto_model: f.ai_auto.value,
      default_model: f.ai_default.value,
      timeout: Number(f.ai_timeout.value),
      models: {},
    };
    if (f.ai_clear_key?.checked) values.clear_api_key = true;
    for (const task of settings.tasks)
      values.models[task.key] = $(`[data-ai-task="${task.key}"]`).value;
    return values;
  };
  const check = async () => {
    const status = $("#ai-status");
    status.textContent = "Checking connection…";
    status.classList.remove("conflict");
    // Keep what the admin picked while the lists are rebuilt.
    Object.assign(cfg, formValues());
    const r = await api("/api/admin/ai/models", formValues()).catch((e) => ({
      ok: false,
      error: e.message,
    }));
    if (!r.ok) {
      models = [];
      status.textContent = r.error;
      status.classList.add("conflict");
    } else {
      models = r.models;
      status.textContent =
        `Connected · ${chatModels().length} chat model${chatModels().length === 1 ? "" : "s"} available. Right now: ` +
        settings.tasks.map((t) => `${t.label} → ${r.plan[t.key]}`).join("; ");
    }
    selects();
  };
  modal(
    "AI settings",
    `<p class="muted">Choose the model service and which model each task uses. <strong>Auto</strong> sends the router name below if you set one, so a model-routing service on the host can choose; otherwise Hoku picks the largest installed model that can do the task.</p>
    <label>Model service<select name="ai_api">${option("ollama", "Ollama", cfg.api)}${option("openai", "OpenAI-compatible (routers, vLLM, LM Studio…)", cfg.api)}</select></label>
    <label>Address<input name="ai_url" value="${esc(cfg.url)}" placeholder="http://127.0.0.1:11434" autocomplete="off"></label>
    <label>API key<input name="ai_key" type="password" autocomplete="new-password" placeholder="${cfg.api_key_set ? "Saved · leave blank to keep" : "Optional"}"></label>
    ${cfg.api_key_set ? '<label class="attestation"><input type="checkbox" name="ai_clear_key"> Remove the saved key</label>' : ""}
    <label>Router name for Auto (optional)<input name="ai_auto" value="${esc(cfg.auto_model)}" placeholder="for example: auto" autocomplete="off"></label>
    <label>Default model<select name="ai_default" id="ai-default-model"></select></label>
    ${settings.tasks.map((t) => `<label>${esc(t.label)}<select data-ai-task="${esc(t.key)}"></select></label>`).join("")}
    <label>Timeout (seconds)<input name="ai_timeout" type="number" min="5" max="900" value="${esc(cfg.timeout)}"></label>
    <div class="view-actions"><button type="button" id="ai-check">Check connection</button></div>
    <p id="ai-status" class="muted" role="status"></p>`,
    async () => {
      const saved = await api("/api/admin/ai", formValues());
      Object.assign(cfg, saved.config);
    },
  );
  selects();
  $("#ai-check").onclick = check;
  check();
}
function accountHome() {
  screen.innerHTML = `<div class="dashboard-toolbar"><h1>Choose account</h1>${demoSession.user ? '<button id="account-back">Back to dashboard</button>' : ""}</div><p class="muted">Development sign-in · will be replaced by Cloudflare Access.</p><div class="grid demo-account-grid">${(demoSession.users || []).map((u) => `<button type="button" class="card demo-account-card" data-account="${esc(u.email)}"><strong>${esc(previewName(u))}</strong><span>${esc(u.email)}</span><small>${esc(u.role)}${u.email === demoSession.user?.email ? " · Current account" : ""}</small></button>`).join("")}</div>`;
  screen
    .querySelectorAll("[data-account]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          selectDemoUser(b.dataset.account).catch(
            (e) => ($("#notice").textContent = e.message),
          )),
    );
  if ($("#account-back")) $("#account-back").onclick = () => dashboard();
}
function travelTeamRows(t) {
  const members = (t.attendees || []).map((u) => ({
    name: u.name,
    role: u.email,
    permission: "Editor",
  }));
  if (t.can_manage_access)
    for (const grant of t.grants || []) {
      if (!members.some((u) => u.role === grant.email)) {
        const account = (demoSession.users || []).find(
          (u) => u.email === grant.email,
        );
        members.push({
          name: account?.name || grant.email,
          role: grant.email,
          permission:
            grant.attendee || grant.permission === "edit"
              ? "Editor"
              : "Read Only",
        });
      }
    }
  return members;
}
function manageDemoAccess(t) {
  modal(
    "Share trip",
    `<p class="muted">Owner: ${esc(t.owner_email)}</p>${(t.grants || []).map((g) => `<p>${esc(g.email)} · ${g.attendee ? "Attendee (edit)" : esc(g.permission)}</p>`).join("")}<label>Email<input name="email" type="email" list="share-account-emails" placeholder="Enter email address" required autocomplete="off"></label><datalist id="share-account-emails">${demoSession.users
      .filter((u) => u.email !== t.owner_email)
      .map(
        (u) =>
          `<option value="${esc(u.email)}" label="${esc(u.name)}"></option>`,
      )
      .join(
        "",
      )}</datalist><label>Permission<select name="permission"><option value="read">Read</option><option value="edit">Edit</option><option value="remove">Remove access</option></select></label><label class="attestation"><input type="checkbox" name="attendee"> Attendee (inherits edit access)</label>`,
    async (data) => {
      await api(`/api/trips/${t.id}/access`, {
        ...data,
        attendee: data.attendee === "on",
      });
      await trip(t.id);
    },
    "Save access",
  );
}
// Escaped text with **bold** and "* " bullets shown as "• ".
function richText(text) {
  return esc(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/^(\s*)[*-]\s+/gm, "$1• ");
}
let assistantHistory = { trip: null, turns: [] };
function tripAssistant(t) {
  if (assistantHistory.trip !== t.id)
    assistantHistory = { trip: t.id, turns: [] };
  modal(
    "Trip assistant",
    `<p class="muted">Ask about this trip, or ask for help preparing (\"Help me prepare for my meeting with the mayor\"). Your local model uses this trip's agenda, hotels, travelers, notes and documents, including files attached to agenda items.</p><div id="assistant-log" aria-live="polite"></div>${field("question", "Your question")}<div class="view-actions"><button type="button" id="assistant-ask" class="primary">Ask</button><button type="button" id="assistant-clear">New conversation</button></div>`,
    async () => {},
  );
  $('#form button[type="submit"]').hidden = true;
  const log = $("#assistant-log"),
    input = $("#form").elements.question,
    ask = $("#assistant-ask");
  const sourceName = (src) =>
    src.kind === "notes"
      ? src.title
      : `${src.kind === "document" ? "Document" : src.kind === "stay" ? "Hotel" : "Agenda"}: ${src.title}`;
  const sourceButton = (src) =>
    `<button type="button" class="source-link" data-kind="${esc(src.kind)}" data-id="${src.id}">${esc(sourceName(src))}</button>`;
  const canAddNotes = t.can_edit !== false && t.notes;
  const render = () => {
    log.innerHTML = assistantHistory.turns
      .map(
        (turn, i) =>
          `<div class="assistant-turn"><p class="assistant-question">${esc(turn.question)}</p>${turn.pending ? '<p class="muted">Thinking… local models can take a little while.</p>' : turn.error ? `<p class="error">${esc(turn.error)}</p>` : `<p class="assistant-answer">${richText(turn.answer)}</p>${turn.sources.length ? `<div class="assistant-sources">${turn.sources.map(sourceButton).join("")}</div>` : ""}<div class="assistant-foot"><small class="muted">${esc(turn.model)}</small>${canAddNotes ? `<button type="button" class="notes-add" data-turn="${i}" ${turn.noted ? "disabled" : ""}>${esc(turn.noted || "Add to trip notes")}</button>` : ""}</div>`}</div>`,
      )
      .join("");
    log.querySelectorAll(".notes-add").forEach((b) => {
      b.onclick = async () => {
        const turn = assistantHistory.turns[Number(b.dataset.turn)];
        b.disabled = true;
        b.textContent = "Adding…";
        try {
          const saved = await notesFor(t).append(
            `[AI-generated answer from the trip assistant]\nQuestion: ${turn.question}\nAnswer: ${turn.answer.replace(/\*\*(.+?)\*\*/g, "$1")}\nSources: ${turn.sources.map(sourceName).join("; ") || "none named"}\n[End of AI-generated answer]\n`,
          );
          turn.noted = saved
            ? "Added to trip notes"
            : "Added, but not saved yet. See Trip notes.";
          b.textContent = turn.noted;
        } catch (err) {
          b.disabled = false;
          b.textContent = err.message;
        }
      };
    });
    log.querySelectorAll(".source-link").forEach((b) => {
      const id = Number(b.dataset.id);
      b.onclick = () => {
        if (b.dataset.kind === "notes") return goToNotes();
        if (b.dataset.kind === "document") return openOriginalDocument(id);
        const e =
          b.dataset.kind === "stay"
            ? active.events.find(
                (x) =>
                  x.reservation_id === id && x.reservation_role === "checkin",
              )
            : active.events.find((x) => x.id === id);
        if (e) eventDetails(e.id);
      };
    });
    log.scrollTop = log.scrollHeight;
  };
  render();
  input.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      ask.click();
    }
  };
  $("#assistant-clear").onclick = () => {
    assistantHistory.turns = [];
    render();
    input.focus();
  };
  ask.onclick = async () => {
    const question = input.value.trim();
    if (!question || ask.disabled) return;
    const history = assistantHistory.turns
      .filter((x) => x.answer)
      .slice(-4)
      .map((x) => ({ question: x.question, answer: x.answer }));
    const turn = { question, pending: true };
    assistantHistory.turns.push(turn);
    input.value = "";
    ask.disabled = true;
    render();
    try {
      Object.assign(
        turn,
        await api(`/api/trips/${t.id}/assistant`, { question, history }),
      );
    } catch (err) {
      turn.error = err.message;
    }
    turn.pending = false;
    ask.disabled = false;
    if (dialog.open && $("#assistant-log")) render();
    input.focus();
  };
  input.focus();
}
// The trip book is the agenda on US Letter sheets. The lines come ready-made from
// the server, which also writes them to the Word file.
async function demoBook(t, onBack = null) {
  let book;
  try {
    book = await api("/api/trips/" + t.id + "/personal-book");
  } catch (e) {
    $("#notice").textContent = e.message;
    return;
  }
  if (!book.days) {
    $("#notice").textContent = "Restart Hoku to open the new trip book.";
    return;
  }
  rememberView("book", t.id, null, !!onBack);
  const rows = book.days.flatMap((day) => [
    `<h2 class="book-day">${esc(day.label)}</h2>`,
    ...day.lines.flatMap((line) =>
      line.type === "aside"
        ? [
            `<p class="book-aside ${line.tone === "blue" ? "blue" : "red"}">${esc(line.text)}</p>`,
          ]
        : [
            `<div class="book-item"><strong>${esc(line.time)}:</strong><span>${esc(line.text)}${line.confirmation ? ` <b>(Conf # ${copyNumber(line.confirmation)})</b>` : ""}</span></div>`,
            ...line.details.map(
              (d) => `<div class="book-detail">${esc(d)}</div>`,
            ),
          ],
    ),
  ]);
  screen.innerHTML = `<div class="book-controls"><button id="book-back">${onBack ? "Back to dashboard" : "Back to trip"}</button><h1>Trip book</h1><div class="view-actions"><button id="book-print" class="primary">Print / Save PDF</button><button id="book-word">Export Word</button></div></div><div class="book-preview"></div>`;
  const preview = screen.querySelector(".book-preview");
  const addPage = () => {
    preview.insertAdjacentHTML(
      "beforeend",
      `<section class="book-page"><div class="book-title">${esc(book.title)}</div><div class="book-body"></div><div class="book-number">Page | ${preview.children.length + 1}</div></section>`,
    );
    return preview.lastElementChild.querySelector(".book-body");
  };
  let body = addPage();
  for (const row of rows.length ? rows : ["<p>No agenda items.</p>"]) {
    body.insertAdjacentHTML("beforeend", row);
    if (
      body.scrollHeight <= body.clientHeight + 1 ||
      body.children.length === 1
    )
      continue;
    // Start a new sheet, taking along a day heading left at the bottom.
    const moved = [body.lastElementChild];
    if (
      moved[0].previousElementSibling.matches(".book-day") &&
      body.children.length > 2
    )
      moved.unshift(moved[0].previousElementSibling);
    body = addPage();
    body.append(...moved);
  }
  fitBook();
  $("#book-back").onclick = onBack || (() => trip(t.id));
  $("#book-print").onclick = () => window.print();
  $("#book-word").onclick = async () => {
    const button = $("#book-word");
    button.disabled = true;
    try {
      const response = await fetch(
        "/api/trips/" + book.id + "/personal-book.docx",
      );
      if (!response.ok)
        throw Error((await response.json()).error || "Word export failed");
      const url = URL.createObjectURL(await response.blob()),
        link = document.createElement("a");
      link.href = url;
      link.download = "hoku-trip-book-" + book.trip_reference + ".docx";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      $("#notice").textContent = e.message;
    } finally {
      button.disabled = false;
    }
  };
}
// Shrink the Letter sheets to fit a narrow screen; printing ignores this.
function fitBook() {
  const preview = document.querySelector(".book-preview");
  if (!preview) return;
  const scale = Math.min(1, preview.clientWidth / 816);
  for (const page of preview.children) page.style.zoom = scale;
}
window.addEventListener("resize", fitBook);
async function dashboardCalendar() {
  if (!demoSession?.user || demoScope !== "mine") return;
  let records;
  try {
    records = await api("/api/personal-calendar");
  } catch (e) {
    $("#notice").textContent = e.message;
    return;
  }
  const now = new Date();
  let month = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
  const popup = document.createElement("dialog");
  popup.className = "dashboard-calendar-dialog";
  const render = () => {
    const year = month.getUTCFullYear(),
      m = month.getUTCMonth(),
      offset = new Date(Date.UTC(year, m, 1)).getUTCDay(),
      length = new Date(Date.UTC(year, m + 1, 0)).getUTCDate(),
      count = Math.ceil((offset + length) / 7),
      title = new Intl.DateTimeFormat("en-US", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }).format(month);
    const weeks = Array.from({ length: count }, (_, week) => {
      const days = Array.from({ length: 7 }, (_, col) => {
        const day = week * 7 + col - offset + 1;
        return day < 1 || day > length
          ? null
          : {
              day,
              key: new Date(Date.UTC(year, m, day)).toISOString().slice(0, 10),
            };
      });
      const lanes = [],
        ribbons = [];
      for (const record of records) {
        const covered = days
          .map((day, col) =>
            day && day.key >= record.start_date && day.key <= record.end_date
              ? col + 1
              : null,
          )
          .filter(Boolean);
        if (!covered.length) continue;
        const start = covered[0],
          end = covered.at(-1) + 1;
        let lane = lanes.findIndex((last) => last <= start);
        if (lane < 0) {
          lane = lanes.length;
          lanes.push(end);
        } else lanes[lane] = end;
        ribbons.push(
          `<button type="button" class="dashboard-trip-ribbon" data-ribbon-trip="${record.id}" data-ribbon-start="${start}" data-ribbon-end="${end}" data-ribbon-lane="${lane + 2}" title="${esc(record.title)}">${esc(record.title)}</button>`,
        );
      }
      return `<div class="dashboard-month-week" data-calendar-lanes="${Math.max(1, lanes.length)}">${days.map((d) => (d ? `<div class="dashboard-month-cell"><span>${d.day}</span></div>` : '<div class="dashboard-month-cell outside"></div>')).join("")}${ribbons.join("")}</div>`;
    }).join("");
    popup.innerHTML = `<div class="modal-head"><h2>Travel calendar</h2><button type="button" data-calendar-close>Close</button></div>${records.length ? "" : '<p class="muted">No trips that you own or are traveling on.</p>'}<div class="dashboard-calendar-toolbar"><button type="button" data-calendar-prev aria-label="Previous month">‹</button><strong>${esc(title)}</strong><button type="button" data-calendar-next aria-label="Next month">›</button></div><div class="dashboard-month-grid">${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => `<div class="dashboard-month-weekday">${d}</div>`).join("")}${weeks}</div>`;
    popup.querySelectorAll("[data-calendar-lanes]").forEach((week) => {
      week.style.gridTemplateRows = `28px repeat(${week.dataset.calendarLanes}, minmax(26px,auto))`;
    });
    popup.querySelectorAll("[data-ribbon-start]").forEach((ribbon) => {
      ribbon.style.gridColumn = `${ribbon.dataset.ribbonStart} / ${ribbon.dataset.ribbonEnd}`;
      ribbon.style.gridRow = ribbon.dataset.ribbonLane;
      ribbon.onclick = () => {
        popup.close();
        trip(ribbon.dataset.ribbonTrip);
      };
    });
    popup.querySelector("[data-calendar-close]").onclick = () => popup.close();
    popup.querySelector("[data-calendar-prev]").onclick = () => {
      month = new Date(Date.UTC(year, m - 1, 1));
      render();
    };
    popup.querySelector("[data-calendar-next]").onclick = () => {
      month = new Date(Date.UTC(year, m + 1, 1));
      render();
    };
  };
  popup.addEventListener("close", () => popup.remove(), { once: true });
  document.body.append(popup);
  render();
  popup.showModal();
}
async function lifecycle(id, action, state) {
  const health = await api("/api/health");
  if (!health.features?.includes("trip_lifecycle"))
    throw Error("Restart Hoku to enable trip status and deletion.");
  return api(`/api/trips/${id}/lifecycle`, { action, state });
}
function tripDate(s) {
  return new Date(s + "T00:00:00Z");
}
function formatTripDates(t) {
  const n =
    Math.round((tripDate(t.end_date) - tripDate(t.start_date)) / 86400000) + 1;
  return (
    displayDate(t.start_date) +
    (t.start_date === t.end_date ? "" : " – " + displayDate(t.end_date)) +
    " (" +
    n +
    " " +
    (n === 1 ? "day" : "days") +
    ")"
  );
}
function tripCountdown(t) {
  const now = new Date(),
    today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()),
    start = +tripDate(t.start_date),
    end = +tripDate(t.end_date),
    delta = Math.round((start - today) / 86400000);
  return delta > 0
    ? "Starts in " + delta + " " + (delta === 1 ? "day" : "days")
    : today <= end
      ? "In progress"
      : "Ended " + Math.round((today - end) / 86400000) + " days ago";
}
function showIdentity() {
  $("#identity-label").textContent = demoSession.user?.acting_by
    ? `${demoSession.user.acting_by.email} · acting for ${demoSession.user.email}`
    : demoSession.user?.email || "Not signed in";
  $("#identity-label").classList.toggle(
    "acting",
    !!demoSession.user?.acting_by,
  );
}
async function dashboard(page = "home") {
  rememberView(page === "accounts" ? "accounts" : "dashboard");
  active = null;
  nav(page);
  demoSession = await api("/api/session");
  showIdentity();
  if (page === "accounts" || !demoSession.user) {
    accountHome();
    return;
  }
  if (demoScope === "all" && demoSession.user?.role !== "admin")
    demoScope = "mine";
  const adminScope = demoSession.user?.role === "admin" && demoScope === "all";
  const list = await api("/api/trips");
  const filters = ["Active", "All trips", ...states, "Deleted trips"];
  const visible = list
    .filter(
      (t) =>
        adminScope ||
        (demoScope === "mine"
          ? t.owner_email === demoSession.user.email || t.attendee
          : t.owner_email !== demoSession.user.email &&
            !t.attendee &&
            t.shared_with_me),
    )
    .filter((t) =>
      dashboardFilter === "Deleted trips"
        ? !!t.deleted_at
        : !t.deleted_at &&
          (dashboardFilter === "All trips" ||
            (dashboardFilter === "Active"
              ? !["Complete", "Cancelled"].includes(t.state)
              : t.state === dashboardFilter)),
    );
  screen.innerHTML = `<div class="dashboard-toolbar"><h1>Trips</h1><div class="view-actions"><label>Scope<select id="demo-scope">${scopeOptions()}</select></label><label>Show<select id="trip-filter">${filters.map((f) => `<option ${f === dashboardFilter ? "selected" : ""}>${esc(f)}</option>`).join("")}</select></label>${demoSession.user?.role === "admin" ? '<button id="manage-users">Manage users</button><button id="ai-settings">AI settings</button><button id="flight-settings">Flight data</button>' : ""}${adminScope ? '<label>Trip reference<input id="admin-reference-search" type="search" placeholder="Search code" maxlength="6"></label>' : ""}${demoScope === "mine" ? '<button id="dashboard-calendar">Calendar</button>' : ""}<button class="primary" id="new">+ New trip</button></div></div><div class="grid trip-grid">${visible.map((t) => `<article class="card trip-tile" data-trip-reference="${esc(t.trip_reference || "")}"><span class="status">${esc(t.deleted_at ? "Deleted" : t.state)}</span>${t.deleted_at ? `<h2>${esc(t.title)}</h2>` : `<h2 class="trip-title-link" data-trip="${t.id}" role="button" tabindex="0" title="Open trip">${esc(t.title)}</h2>`}<div class="trip-destination">${esc(t.destination)}${demoScope !== "mine" ? `<span class="trip-owner">Owner: ${esc(t.owner_email || "removed")}</span>` : ""}</div><p class="trip-dates">${esc(formatTripDates(t))}</p><p class="trip-countdown">${esc(tripCountdown(t))}</p><div class="tile-actions">${t.deleted_at ? `<button data-restore="${t.id}" ${t.can_edit === false ? "disabled" : ""}>Restore trip</button>${t.can_manage_access ? `<button class="danger" data-purge="${t.id}">Permanently delete</button>` : ""}` : `<button data-trip="${t.id}">Open trip</button><button data-book-trip="${t.id}">Trip book</button>${t.can_edit !== false ? `<button data-edit-trip="${t.id}">Edit trip</button>` : `<span class="muted">Read only</span>${t.can_delete ? `<button class="danger" data-admin-delete="${t.id}">Delete trip</button>` : ""}`}`}${t.trip_reference ? `<small class="trip-card-reference" title="Trip reference">${esc(t.trip_reference)}</small>` : ""}</div></article>`).join("") || '<p class="muted">No trips match this view.</p>'}</div>`;
  if ($("#manage-users")) $("#manage-users").onclick = manageUsers;
  if ($("#ai-settings")) $("#ai-settings").onclick = aiSettings;
  if ($("#flight-settings")) $("#flight-settings").onclick = flightSettings;
  if ($("#demo-scope"))
    $("#demo-scope").onchange = (e) => {
      const value = e.target.value;
      demoScope = value;
      dashboard(page);
    };
  $("#new").onclick = () => newTrip();
  screen.querySelectorAll("[data-admin-delete]").forEach(
    (b) =>
      (b.onclick = () => {
        const selected = visible.find(
          (t) => String(t.id) === b.dataset.adminDelete,
        );
        if (selected) confirmDeleteTrip(selected);
      }),
  );
  if ($("#dashboard-calendar"))
    $("#dashboard-calendar").onclick = dashboardCalendar;
  screen.querySelectorAll("[data-edit-trip]").forEach(
    (b) =>
      (b.onclick = async () => {
        try {
          newTrip(await api(`/api/trips/${b.dataset.editTrip}`));
        } catch (err) {
          $("#notice").textContent = err.message;
        }
      }),
  );
  $("#trip-filter").onchange = (e) => {
    dashboardFilter = e.target.value;
    dashboard(page);
  };
  screen.querySelectorAll("[data-trip]").forEach((b) => {
    b.onclick = () => trip(b.dataset.trip);
    if (b.tagName !== "BUTTON")
      b.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          trip(b.dataset.trip);
        }
      };
  });
  screen.querySelectorAll("[data-book-trip]").forEach(
    (b) =>
      (b.onclick = () => {
        const selected = visible.find(
          (t) => String(t.id) === b.dataset.bookTrip,
        );
        if (selected) demoBook(selected, () => dashboard(page));
      }),
  );
  screen.querySelectorAll("[data-restore]").forEach(
    (b) =>
      (b.onclick = async () => {
        b.disabled = true;
        try {
          await lifecycle(Number(b.dataset.restore), "restore");
          await dashboard(page);
          $("#notice").textContent = "Trip restored.";
        } catch (err) {
          $("#notice").textContent = err.message;
          b.disabled = false;
        }
      }),
  );
  if ($("#admin-reference-search"))
    $("#admin-reference-search").oninput = (e) => {
      const q = e.target.value.trim().toUpperCase();
      screen
        .querySelectorAll("[data-trip-reference]")
        .forEach(
          (card) =>
            (card.style.display = card.dataset.tripReference.includes(q)
              ? ""
              : "none"),
        );
    };
  screen.querySelectorAll("[data-purge]").forEach(
    (b) =>
      (b.onclick = () => {
        const t = list.find((t) => t.id === Number(b.dataset.purge));
        modal(
          "Permanently delete trip",
          `<p>This permanently removes <strong>${esc(t.title)}</strong>, its agenda, documents and history. This cannot be undone.</p>${field("confirmation", "Type DELETE to confirm")}`,
          async (data) => {
            if (data.confirmation !== "DELETE")
              throw Error("Type DELETE to confirm.");
            await api(`/api/trips/${t.id}/lifecycle`, {
              action: "purge",
              confirmation: data.confirmation,
            });
            await dashboard(page);
          },
          "Permanently delete",
        );
      }),
  );
}
function chooseItem(e = {}) {
  modal(
    "New agenda item",
    `<div class="type-picker">${newTypes.map((k) => `<button type="button" data-kind="${esc(k)}">${esc(k)}</button>`).join("")}</div>`,
    async () => {},
  );
  $('#form button[type="submit"]').hidden = true;
  $("#fields")
    .querySelectorAll("[data-kind]")
    .forEach(
      (b) => (b.onclick = () => eventModal({ ...e, kind: b.dataset.kind })),
    );
}
function flightLookupModal(e = {}) {
  let found = [],
    searched = "";
  const key = () => {
    const f = $("#form").elements;
    return [f.day.value, f.carrier.value, f.flight_number.value].join("|");
  };
  const when = (day, time) => `${dayLabel(day)} ${time}`;
  const render = () => {
    const box = $("#flight-results");
    if (!found.length) {
      box.innerHTML =
        '<p class="muted">No flight with that number departs on that date. Check the airline code and date, or enter the details manually.</p>';
      return;
    }
    box.innerHTML = found
      .map(
        (f, i) =>
          `<label class="flight-choice"><input type="radio" name="flight_choice" value="${i}" ${i === 0 ? "checked" : ""}><span><strong>${esc(f.flight_number)} · ${esc(f.departure_airport)} → ${esc(f.arrival_airport)}</strong><small>${esc(f.departure_city)} ${esc(when(f.day, f.start))} → ${esc(f.arrival_city)} ${esc(when(f.end_day, f.end))} (local times)${f.aircraft_type ? ` · ${esc(f.aircraft_type)}` : ""}${f.status?.cancelled ? " · Cancelled" : ""}</small></span></label>`,
      )
      .join("");
    $('#form button[type="submit"]').textContent = "Add flight";
  };
  modal(
    "Add flight",
    field("day", "Departure date", "date", e.day || active.start_date) +
      field("carrier", "Airline code", "text", e.carrier) +
      field("flight_number", "Flight number", "text", e.flight_number) +
      field(
        "confirmation_number",
        "Confirmation number (optional)",
        "text",
        e.confirmation_number,
      ) +
      '<div id="flight-results" role="status"></div><p class="muted">Times come from FlightAware: live data from two days before departure, published airline schedules further ahead.</p><button type="button" id="manual-flight">Enter flight details manually</button>',
    async (data) => {
      if (searched !== key() || data.flight_choice === undefined) {
        $("#flight-results").innerHTML =
          '<p class="muted">Looking up the flight…</p>';
        searched = "";
        const r = await api(`/api/trips/${active.id}/flight-lookup`, {
          carrier: data.carrier,
          flight_number: data.flight_number,
          day: data.day,
        }).catch((err) => {
          $("#flight-results").innerHTML = "";
          throw err;
        });
        found = r.flights;
        searched = key();
        render();
        // An empty message keeps the form open to choose a flight.
        throw Error("");
      }
      await api(`/api/trips/${active.id}/flights`, {
        flight: found[Number(data.flight_choice)],
        confirmation_number: data.confirmation_number,
      });
      await trip(active.id);
    },
    "Find flight",
  );
  const f = $("#form").elements;
  f.carrier.placeholder = "UA";
  f.flight_number.placeholder = "325";
  for (const name of ["day", "carrier", "flight_number"])
    f[name].addEventListener("input", () => {
      if (searched === key()) return;
      found = [];
      $("#flight-results").innerHTML = "";
      $('#form button[type="submit"]').textContent = "Find flight";
    });
  $("#manual-flight").onclick = () =>
    detailedEventModal({
      ...e,
      ...Object.fromEntries(new FormData($("#form"))),
      kind: "Flight",
      manual: true,
    });
}
async function flightSettings() {
  let cfg;
  try {
    cfg = await api("/api/admin/flight-data");
  } catch (err) {
    $("#notice").textContent = err.message;
    return;
  }
  modal(
    "Flight data",
    `<p class="muted">Flight lookup and live status use FlightAware AeroAPI. Create a key on FlightAware's AeroAPI page (the Personal tier includes a free monthly allowance) and paste it here. The key stays on this server.</p>
    <label>AeroAPI key<input name="flight_key" type="password" autocomplete="new-password" placeholder="${cfg.api_key_set ? "Saved · leave blank to keep" : "Not set"}"></label>
    ${cfg.api_key_set ? '<label class="checkbox-label"><input type="checkbox" name="flight_clear_key"> Remove the saved key</label>' : ""}`,
    async (data) => {
      await api("/api/admin/flight-data", {
        api_key: data.flight_key || "",
        clear_api_key: data.flight_clear_key === "on",
      });
    },
  );
}
async function flightStatus(e) {
  const box = $("#flight-live");
  box.innerHTML = '<p class="muted">Checking FlightAware…</p>';
  let r;
  try {
    r = await api(`/api/trips/${active.id}/flight-status`, { id: e.id });
  } catch (err) {
    box.innerHTML = `<p class="conflict">${esc(err.message)}</p>`;
    return;
  }
  if (!r.available) {
    box.innerHTML =
      '<p class="muted">Live status starts two days before departure.</p>';
    return;
  }
  const f = r.flight;
  if (!f) {
    box.innerHTML =
      '<p class="muted">FlightAware has no live record of this flight on this date.</p>';
    return;
  }
  const s = f.status,
    delay = (m) =>
      m > 0 ? ` (${m} min late)` : m < 0 ? ` (${-m} min early)` : "",
    spot = (terminal, gate) =>
      [terminal && `Terminal ${terminal}`, gate && `Gate ${gate}`]
        .filter(Boolean)
        .join(" · ") || "Gate not posted",
    changes = {};
  for (const k of [
    "departure_terminal",
    "departure_gate",
    "arrival_terminal",
    "arrival_gate",
  ])
    if (f[k] && f[k] !== (e[k] || "")) changes[k] = f[k];
  box.innerHTML = `<p><strong>${esc(s.cancelled ? "Cancelled" : s.summary || "Scheduled")}</strong></p><p>Departs ${esc(f.departure_airport)} ${esc(s.departure.time ? `${dayLabel(s.departure.day)} ${s.departure.time}` : "time not posted")}${esc(delay(s.departure_delay_min))} · ${esc(spot(f.departure_terminal, f.departure_gate))}</p><p>Arrives ${esc(f.arrival_airport)} ${esc(s.arrival.time ? `${dayLabel(s.arrival.day)} ${s.arrival.time}` : "time not posted")}${esc(delay(s.arrival_delay_min))} · ${esc(spot(f.arrival_terminal, f.arrival_gate))}</p>${active.can_edit !== false && Object.keys(changes).length ? '<button type="button" id="flight-live-apply">Save the new gates and terminals</button>' : ""}`;
  $("#flight-live-apply")?.addEventListener("click", async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      await api(`/api/trips/${active.id}/events`, { id: e.id, ...changes });
      await trip(active.id);
      eventDetails(e.id);
    } catch (err) {
      ev.currentTarget.disabled = false;
      $("#error").textContent = err.message;
    }
  });
}
async function saveEvent(data, before) {
  const tid = active.id;
  await requireMulti();
  await api(`/api/trips/${tid}/events`, data);
  await trip(tid);
  if (before) {
    const after = active.events.find((x) => x.id === before.id);
    if (after && !sameEvent(before, after)) {
      stackFor(tid).push({ before: snapshot(before), after: snapshot(after) });
      renderTrip();
    }
  }
}
function noteModal(e) {
  const before = e.id ? active.events.find((x) => x.id === e.id) : null;
  const sole =
    (active.destinations || []).length === 1 ? active.destinations[0].id : "";
  modal(
    before ? "Edit note" : "Add note",
    field("title", "Note", "text", e.title) +
      '<div class="compact-time-fields">' +
      field("day", "Date", "date", e.day || active.start_date) +
      field("start", "Time", "time", e.start || "09:00") +
      "</div>" +
      field("location", "Address / location (optional)", "text", e.location) +
      suggestedCityField("origin_id", e.origin_id || sole) +
      `<label class="checkbox-label"><input type="checkbox" name="needs_file" value="1" ${e.needs_file ? "checked" : ""}> Placeholder for a file (for example a facility map)</label>` +
      field("notes", "Details", "textarea", e.notes) +
      `<input type="hidden" name="status" value="${esc(e.status || "Confirmed")}">` +
      '<p class="muted">A note marks a moment on the agenda and takes no time.</p><p id="schedule-preview" role="status"></p>',
    async (data) => saveEvent(makePayload(data), before),
  );
  $("#form").elements.title.placeholder = "Change clothes";
  function makePayload(data) {
    const d = {
      ...snapshot(e),
      ...data,
      kind: "Note",
      end: data.start,
      end_day: data.day,
      destination_id: data.origin_id,
      start_zone: "",
      end_zone: "",
      needs_file: data.needs_file ? 1 : 0,
    };
    if (!e.id) delete d.id;
    return d;
  }
  bindSuggestedCity("origin_id", "day", "start");
  bindSimplePreview(makePayload);
}
function simpleEventModal(e) {
  const before = e.id ? active.events.find((x) => x.id === e.id) : null;
  const label =
    e.kind === "Restaurant" || e.kind === "Meal"
      ? "Restaurant / meal"
      : e.kind === "Car rental"
        ? "Rental company"
        : e.kind === "Tour"
          ? "Tour name"
          : e.kind === "Meeting"
            ? "Meeting title"
            : "Activity name";
  const sole =
    (active.destinations || []).length === 1 ? active.destinations[0].id : "";
  const booking = [
    "Restaurant",
    "Car rental",
    "Tour",
    "Meal",
    "Event",
  ].includes(e.kind);
  const date = e.day || active.start_date;
  modal(
    before ? `Edit ${e.kind.toLowerCase()}` : `Add ${e.kind.toLowerCase()}`,
    field("title", label, "text", e.title) +
      field(
        "day",
        e.kind === "Car rental" ? "Pickup date" : "Date",
        "date",
        date,
      ) +
      (e.kind === "Car rental"
        ? field("end_day", "Return date", "date", e.end_day || date)
        : "") +
      '<div class="compact-time-fields">' +
      field(
        "start",
        e.kind === "Car rental" ? "Pickup time" : "Start time",
        "time",
        e.start || "09:00",
      ) +
      field(
        "end",
        e.kind === "Car rental" ? "Return time" : "End time",
        "time",
        e.end || "10:00",
      ) +
      "</div>" +
      field(
        "location",
        e.kind === "Car rental" ? "Pickup address" : "Address / location",
        "text",
        e.location,
      ) +
      suggestedCityField("origin_id", e.origin_id || sole) +
      (booking
        ? field(
            "confirmation_number",
            "Confirmation number (optional)",
            "text",
            e.confirmation_number,
          )
        : "") +
      `<input type="hidden" name="status" value="${esc(e.status || "Confirmed")}">` +
      field("notes", "Notes", "textarea", e.notes) +
      "<details><summary>Advanced time settings</summary>" +
      zoneField(
        "start_zone",
        "Time zone (only for unlisted city)",
        e.start_zone,
      ) +
      foldField("start_fold", "Start repeated hour", e.start_fold) +
      foldField("end_fold", "End repeated hour", e.end_fold) +
      zoneDatalist() +
      '</details><p id="schedule-preview" role="status"></p>',
    async (data) => {
      const d = makePayload(data);
      await saveEvent(d, before);
    },
  );
  function makePayload(data) {
    const d = {
      ...snapshot(e),
      ...data,
      kind: e.kind,
      end_day: data.end_day || data.day,
      destination_id: data.origin_id,
      start_zone: data.start_zone,
      end_zone: data.start_zone,
    };
    if (!e.id) delete d.id;
    return d;
  }
  bindSuggestedCity("origin_id", "day", "start");
  bindSimplePreview(makePayload);
}
function bindSimplePreview(makePayload) {
  let seq = 0,
    timer;
  const check = () => {
    const current = ++seq;
    clearTimeout(timer);
    const el = $("#schedule-preview");
    if (!el) return;
    el.classList.remove("conflict");
    if (!$("#form").elements.title?.value.trim()) {
      el.textContent = "";
      return;
    }
    el.textContent = "Checking schedule…";
    timer = setTimeout(async () => {
      try {
        const p = makePayload(Object.fromEntries(new FormData($("#form"))));
        const r = await api(`/api/trips/${active.id}/events-preview`, p);
        if (current !== seq || !dialog.open || el !== $("#schedule-preview"))
          return;
        const candidate = { ...r.event, id: p.id };
        const warning = conflicting(candidate, active.events);
        el.textContent = warning
          ? "Schedule overlap — review before saving."
          : candidate.start_utc
            ? "No schedule overlap detected."
            : "No local-time overlap detected; time zone unspecified.";
        el.classList.toggle("conflict", warning);
      } catch (err) {
        if (current === seq && dialog.open && el === $("#schedule-preview")) {
          el.textContent = err.message;
          el.classList.add("conflict");
        }
      }
    }, 180);
  };
  $("#fields")
    .querySelectorAll("input,select,textarea")
    .forEach((x) => x.addEventListener("input", check));
  check();
}
function eventModal(e = {}) {
  if (e.reservation_id) {
    const stay = (active.hotel_stays || []).find(
      (s) => s.id === e.reservation_id,
    );
    if (stay) return hotelModal(stay);
  }
  if (!e.kind) return chooseItem(e);
  if (e.kind === "Note") return noteModal(e);
  if (e.kind === "Lodging" && !e.id) {
    if (!(active.destinations || []).length) {
      $("#notice").textContent = "Add a city first to create a hotel stay.";
      dialog.close();
      return;
    }
    return hotelModal({ checkin_day: e.day });
  }
  if (e.kind === "Flight" && !e.id && !e.manual) return flightLookupModal(e);
  if (
    ["Flight", "Transportation", "Transit"].includes(e.kind) ||
    (e.id && crosses(e))
  )
    return detailedEventModal(e);
  return simpleEventModal(e);
}
function detailedEventModal(e = {}) {
  if (e.reservation_id) {
    const stay = (active.hotel_stays || []).find(
      (s) => s.id === e.reservation_id,
    );
    if (stay) return hotelModal(stay);
  }
  const tid = active.id,
    before = e.id ? active.events.find((x) => x.id === e.id) : null;
  const labels = {
    title: "Activity",
    kind: "Type",
    day: "Start date",
    start: "Start time",
    end_day: "End date",
    end: "End time",
    origin_id: "Start city",
    destination_id: "End city",
    start_zone: "Start time zone",
    end_zone: "End time zone",
    start_fold: "Start occurrence",
    end_fold: "End occurrence",
    carrier: "Carrier",
    flight_number: "Flight number",
    departure_airport: "Departure airport",
    arrival_airport: "Arrival airport",
    departure_terminal: "Departure terminal",
    arrival_terminal: "Arrival terminal",
    departure_gate: "Departure gate",
    arrival_gate: "Arrival gate",
    location: "Location",
    confirmation_number: "Confirmation number",
    status: "Status",
    notes: "Notes",
  };
  const sole =
    !before && (active.destinations || []).length === 1
      ? active.destinations[0]
      : null;
  // New items start from where the itinerary says you are at that time.
  const here = before
    ? null
    : (active.destinations || []).find(
        (d) =>
          String(d.id) ===
          cityAt(e.day || active.start_date, e.start || "09:00"),
      );
  const startFields =
    cityField("origin_id", "Departure city", e.origin_id || here?.id) +
    field("day", "Departure date", "date", e.day || active.start_date) +
    field("start", "Departure local time", "time", e.start || "09:00") +
    "<details><summary>Advanced time settings</summary>" +
    zoneField("start_zone", "Start time zone", e.start_zone || here?.zone) +
    foldField("start_fold", "Start repeated hour", e.start_fold) +
    "</details>";
  const endFields =
    cityField("destination_id", "Arrival city", e.destination_id || sole?.id) +
    field(
      "end_day",
      "Arrival date",
      "date",
      e.end_day || e.day || active.start_date,
    ) +
    field("end", "Arrival local time", "time", e.end || "10:00") +
    "<details><summary>Advanced time settings</summary>" +
    zoneField("end_zone", "End time zone", e.end_zone || sole?.zone) +
    foldField("end_fold", "End repeated hour", e.end_fold) +
    "</details>";
  const flightFields =
    field("carrier", "Airline", "text", e.carrier) +
    field("flight_number", "Flight number", "text", e.flight_number) +
    `<div class="endpoint-fields"><fieldset><legend>Departure airport</legend>${field("departure_airport", "Airport code", "text", e.departure_airport)}${field("departure_terminal", "Terminal", "text", e.departure_terminal)}${field("departure_gate", "Gate (if known)", "text", e.departure_gate)}</fieldset><fieldset><legend>Arrival airport</legend>${field("arrival_airport", "Airport code", "text", e.arrival_airport)}${field("arrival_terminal", "Terminal", "text", e.arrival_terminal)}${field("arrival_gate", "Gate (if known)", "text", e.arrival_gate)}</fieldset></div>`;
  modal(
    e.id ? "Review agenda changes" : "Add agenda item",
    (before ? '<div id="change-preview" aria-live="polite"></div>' : "") +
      field("title", "Activity", "text", e.title) +
      field("kind", "Type", "select", e.kind || "Meeting", types) +
      `<div class="endpoint-fields"><fieldset><legend>Start / departure</legend>${startFields}</fieldset><fieldset><legend>End / arrival</legend>${endFields}</fieldset></div>` +
      zoneDatalist() +
      `<div id="flight-details">${flightFields}</div>` +
      field("location", "Location", "text", e.location) +
      field(
        "confirmation_number",
        "Confirmation number (if applicable)",
        "text",
        e.confirmation_number,
      ) +
      `<input type="hidden" name="status" value="${esc(e.status || "Confirmed")}">` +
      field("notes", "Notes", "textarea", e.notes) +
      '<p id="schedule-preview" role="status"></p>',
    async (data) => {
      await requireMulti();
      if (e.id) data.id = e.id;
      await api(`/api/trips/${tid}/events`, data);
      await trip(tid);
      if (before) {
        const after = active.events.find((x) => x.id === before.id);
        if (after && !sameEvent(before, after)) {
          stackFor(tid).push({
            before: snapshot(before),
            after: snapshot(after),
          });
          renderTrip();
        }
      }
    },
  );
  const form = $("#form"),
    controls = form.elements;
  function syncCity(city, zone) {
    const d = (active.destinations || []).find(
      (x) => String(x.id) === controls[city].value,
    );
    if (d) {
      controls[zone].value = d.zone;
      controls[zone].readOnly = true;
    } else controls[zone].readOnly = false;
  }
  controls.origin_id.onchange = () => {
    syncCity("origin_id", "start_zone");
    if (controls.kind.value !== "Flight" && !controls.destination_id.value) {
      controls.destination_id.value = controls.origin_id.value;
      syncCity("destination_id", "end_zone");
    }
    review();
  };
  controls.destination_id.onchange = () => {
    syncCity("destination_id", "end_zone");
    review();
  };
  syncCity("origin_id", "start_zone");
  syncCity("destination_id", "end_zone");
  let seq = 0,
    timer;
  function review() {
    const v = Object.fromEntries(new FormData(form));
    if (e.id) v.id = e.id;
    $("#flight-details").hidden = v.kind !== "Flight";
    const preview = $("#schedule-preview");
    const current = ++seq;
    clearTimeout(timer);
    if (before) {
      const previous = snapshot(before),
        changed = Object.keys(labels).filter(
          (k) => String(previous[k] ?? "") !== String(v[k] ?? ""),
        );
      const show = (k, value) =>
        k.endsWith("_id")
          ? (active.destinations || []).find(
              (d) => String(d.id) === String(value),
            )?.name || "Not set"
          : value === "" || value == null
            ? "Not set"
            : value;
      $("#change-preview").innerHTML = changed.length
        ? `<strong>Proposed changes</strong>${changed.map((k) => `<div class="change-row"><b>${esc(labels[k])}</b><span class="previous-value">${esc(show(k, previous[k]))}</span><span class="new-value">${esc(show(k, v[k]))}</span></div>`).join("")}`
        : '<span class="muted">No changes made yet.</span>';
      $("#fields")
        .querySelectorAll("input,select,textarea")
        .forEach((el) =>
          el
            .closest("label")
            ?.classList.toggle("changed-field", changed.includes(el.name)),
        );
    }
    preview.classList.remove("conflict");
    if (!String(v.title || "").trim()) {
      preview.textContent = "";
      return;
    }
    preview.textContent = "Checking dates and time zones…";
    timer = setTimeout(async () => {
      try {
        const r = await api(`/api/trips/${tid}/events-preview`, v);
        if (current !== seq || !dialog.open) return;
        const candidate = { ...r.event, id: e.id };
        const warning = conflicting(candidate, active.events);
        const mixed = active.events.some(
          (x) =>
            x.id !== e.id &&
            x.status !== "Cancelled" &&
            !!x.start_utc !== !!candidate.start_utc,
        );
        const duration = candidate.start_utc
          ? `Duration: ${Math.round((Date.parse(candidate.end_utc) - Date.parse(candidate.start_utc)) / 60000)} min. `
          : "";
        preview.textContent =
          duration +
          (warning
            ? "Schedule overlap — review before saving."
            : mixed
              ? "No comparable overlap found; some activities lack time zones."
              : candidate.start_utc
                ? "No schedule overlap detected."
                : "No local-time overlap detected; time zone unspecified.");
        preview.classList.toggle("conflict", warning);
      } catch (err) {
        if (current === seq && dialog.open) {
          preview.textContent = err.message;
          preview.classList.add("conflict");
        }
      }
    }, 180);
  }
  $("#fields")
    .querySelectorAll("input,select,textarea")
    .forEach((el) => el.addEventListener("input", review));
  review();
}
let agendaDay = "all",
  agendaKind = "all",
  agendaCity = "all",
  agendaView = "list",
  calendarOffset = 0;
const minutes = (time) => {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
};
const clockText = (m) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const crosses = (e) =>
  (e.end_day || e.day) !== e.day ||
  (e.start_zone || "") !== (e.end_zone || "") ||
  e.end < e.start ||
  (e.end === e.start && e.kind !== "Note");
const fixed = (e) =>
  !!e.projection ||
  !!e.reservation_id ||
  crosses(e) ||
  (e.status === "Confirmed" && ["Flight", "Lodging"].includes(e.kind));
const cityName = (id, t = active) =>
  (t?.destinations || []).find((d) => d.id === Number(id))?.name || "";
// Only a move between cities is worth showing on a tile; the day's city isn't.
function travelRoute(e) {
  const src = e._source || e,
    a = cityName(src.origin_id),
    b = cityName(src.destination_id);
  if (!a || !b || a === b) return "";
  if (src.departure_airport && src.arrival_airport)
    return `${src.departure_airport} → ${src.arrival_airport}`;
  return `${a.split(",")[0]} → ${b.split(",")[0]}`;
}
function projectedEvents(events) {
  return events
    .flatMap((e) => {
      if (!crosses(e)) return [e];
      const marker = (type, day, time, zone, id) => {
        const m = minutes(time),
          start = Math.min(m, 1438);
        return {
          ...e,
          day,
          start: clockText(start),
          end: clockText(Math.min(1439, start + 15)),
          projection: type,
          shownTime: time,
          shownZone: zone,
          shownCity: cityName(id),
          shownCityId: id,
          title: `${type}: ${e.title}`,
          _source: e,
        };
      };
      return [
        marker(
          e.kind === "Flight" ? "Departure" : "Start",
          e.day,
          e.start,
          e.start_zone,
          e.origin_id,
        ),
        marker(
          e.kind === "Flight" ? "Arrival" : "End",
          e.end_day || e.day,
          e.end,
          e.end_zone,
          e.destination_id,
        ),
      ];
    })
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.start.localeCompare(b.start) ||
        Number(a.id) - Number(b.id),
    );
}
function endpointText(e) {
  return `${e.shownTime || e.start}${e.projection || isMoment(e) ? "" : `–${e.end}`}`;
}
function durationLabel(e) {
  if (!e.start_utc || !e.end_utc) return "";
  const m = Math.round(
    (Date.parse(e.end_utc) - Date.parse(e.start_utc)) / 60000,
  );
  return `${Math.floor(m / 60)}h${m % 60 ? " " + (m % 60) + "m" : ""}`;
}
function legDetails(e) {
  const route = [e.departure_airport, e.arrival_airport]
    .filter(Boolean)
    .join(" → ");
  return `${route ? route + " · " : ""}${displayDate(e.day)}, ${e.start} → ${displayDate(e.end_day || e.day)}, ${e.end}${durationLabel(e) ? " · " + durationLabel(e) : ""}`;
}
function cityMatches(e) {
  return (
    agendaCity === "all" ||
    (e.projection
      ? String(e.shownCityId) === agendaCity
      : [e.origin_id, e.destination_id].some((id) => String(id) === agendaCity))
  );
}
function renderAgendaList(t, days, filtered) {
  const departures = new Set(
    filtered
      .filter((e) => e.kind === "Flight" && e.projection === "Departure")
      .map((e) => e.id),
  );
  const rows = filtered.filter(
    (e) =>
      !(
        e.kind === "Flight" &&
        e.projection === "Arrival" &&
        departures.has(e.id)
      ),
  );
  return (
    days
      .map((day) => {
        const items = rows.filter((e) => e.day === day);
        return items.length
          ? `<section class="day"><h3>${esc(dayLabel(day))}</h3>${items
              .map(
                (e) =>
                  `<div class="event event-${esc(e.kind.toLowerCase())} ${e.status === "Cancelled" ? "cancelled" : ""}"><time>${esc(e.shownTime || e.start)}${e.projection || isMoment(e) ? "" : `<br>${esc(e.end)}`}</time><div><div class="event-tags"><span class="kind">${esc(e.kind)}</span>${isMoment(e) || e.status === "Confirmed" ? "" : `<span class="event-status ${esc(e.status.toLowerCase())}">${esc(e.status)}</span>`}${overlapTag(e, t.events)}</div>${e.kind === "Flight" ? flightSummary(e._source || e) : `<button class="event-title-link" data-event="${e.id}">${esc(e.title)}</button>`}${e.kind === "Flight" ? "" : travelRoute(e) ? `<small>${esc(travelRoute(e))}</small>` : ""}${e.confirmation_number ? `<small class="event-notes">Confirmation: ${copyNumber(e.confirmation_number)}</small>` : ""}${e.notes ? `<small class="event-notes">${esc(e.notes)}</small>` : ""}${(
                    t.documents || []
                  )
                    .filter(
                      (d) =>
                        !d.deleted_at &&
                        d.status !== "Rejected" &&
                        d.purpose === "engagement" &&
                        d.event_id === e.id,
                    )
                    .map(
                      (d) =>
                        `<small class="event-notes">Attachment: ${esc(d.title)}</small>`,
                    )
                    .join(
                      "",
                    )}${needsFile(t, e) ? '<span class="file-needed">File needed</span>' : ""}</div></div>`,
              )
              .join("")}</section>`
          : "";
      })
      .join("") || '<p class="muted">No matching agenda items.</p>'
  );
}
// A confirmation number that copies itself when clicked. It looks like plain
// text on purpose: no underline, color or button.
function copyNumber(value) {
  return `<strong class="copy-number" data-copy="${esc(value)}" role="button" tabindex="0" title="Click to copy">${esc(value)}</strong>`;
}
async function copyText(text, near) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Browsers only offer the clipboard above on secure (https) pages.
    const box = document.createElement("textarea");
    box.value = text;
    box.readOnly = true;
    box.className = "copy-fallback";
    (near.closest("dialog") || document.body).append(box);
    box.select();
    const copied = document.execCommand("copy");
    box.remove();
    return copied;
  }
}
async function copyConfirmation(el) {
  const copied = await copyText(el.dataset.copy, el);
  if (!el.isConnected) return;
  document.querySelector(".copy-bubble")?.remove();
  const bubble = document.createElement("span");
  bubble.className = "copy-bubble";
  bubble.setAttribute("role", "status");
  // An open dialog covers the rest of the page, so the bubble goes inside it.
  (el.closest("dialog") || document.body).append(bubble);
  bubble.textContent = copied ? "Copied!" : "Couldn't copy";
  const at = el.getBoundingClientRect(),
    half = bubble.offsetWidth / 2 + 8;
  bubble.style.left = `${Math.min(Math.max(at.left + at.width / 2, half), innerWidth - half)}px`;
  bubble.style.top = `${at.top - bubble.offsetHeight - 6}px`;
  setTimeout(() => bubble.remove(), 1400);
}
document.addEventListener("click", (e) => {
  const el = e.target.closest?.(".copy-number");
  if (el) copyConfirmation(el);
});
document.addEventListener("keydown", (e) => {
  if (!["Enter", " "].includes(e.key)) return;
  if (!e.target.matches?.(".copy-number")) return;
  e.preventDefault();
  copyConfirmation(e.target);
});
function confirmationLine(value) {
  return value
    ? `<div class="reservation-confirmation"><div><small>Confirmation number</small>${copyNumber(value)}</div></div>`
    : "";
}
function eventDetails(eventId) {
  const t = active,
    e = t.events.find((x) => x.id === Number(eventId));
  if (!e) return;
  const stay = e.reservation_id
    ? (t.hotel_stays || []).find((s) => s.id === e.reservation_id)
    : null;
  const docs = (t.documents || []).filter(
    (d) =>
      !d.deleted_at &&
      d.purpose === "engagement" &&
      d.event_id === e.id &&
      d.status !== "Rejected",
  );
  const timeBlock = (label, day, time, zone) =>
    `<div><small class="muted">${esc(label)} · ${esc(dayLabel(day))}</small><strong>${esc(time)}</strong></div>`;
  const schedule = stay
    ? `<div class="detail-times">${timeBlock("Check-in", stay.checkin_day, stay.checkin_time, e.start_zone)}${timeBlock("Check-out", stay.checkout_day, stay.checkout_time, e.end_zone)}</div>`
    : e.kind === "Flight"
      ? `<div class="flight-route">${flightEndpoint(e)}<div class="flight-center"><b>${esc(e.flight_number || "Flight")}</b><div class="route-line"><span>✈</span></div><small>${esc(durationLabel(e) || "Duration unavailable")}</small></div>${flightEndpoint(e, true)}</div>`
      : isMoment(e)
        ? `<div class="detail-times">${timeBlock("At", e.day, e.start, e.start_zone)}</div>`
        : `<div class="detail-times">${timeBlock("Start", e.day, e.start, e.start_zone)}${timeBlock("End", e.end_day || e.day, e.end, e.end_zone)}</div>`;
  modal(
    stay?.title || e.title,
    `<div class="event-detail-heading"><span class="status">${esc(e.kind)}</span>${t.can_edit !== false ? `${isMoment(e) ? "" : `<button type="button" class="status event-status-toggle ${esc(e.status.toLowerCase())}" id="detail-status" title="Click to cycle status" aria-label="${esc(e.status)}; click to change status">${esc(e.status)}</button>`}<button type="button" id="detail-edit">Edit</button><button type="button" class="danger" id="detail-delete">Delete</button>` : `<span class="status event-status-toggle ${esc(e.status.toLowerCase())}">${esc(e.status)}</span>`}</div><section class="event-detail-section"><h3>Primary details</h3>${needsFile(t, e) ? '<p class="file-needed">File needed: attach it under Documents below.</p>' : ""}${schedule}${e.kind === "Flight" && e.flight_number ? '<div class="flight-live"><button type="button" id="flight-live-check">Check live status</button><div id="flight-live" role="status"></div></div>' : ""}${stay?.location || e.location ? `<p>${mapLink(stay?.location || e.location)}</p>` : ""}${confirmationLine(stay?.confirmation_number || e.confirmation_number)}${stay?.notes || e.notes ? `<h4>Notes</h4><p class="detail-notes">${esc(stay?.notes || e.notes)}</p>` : ""}</section><section class="event-detail-section"><div class="section-head"><h3>Documents</h3>${t.can_edit !== false ? '<button type="button" id="attach-event-doc" class="primary">+ Attach document</button>' : ""}</div>${docs.length ? docs.map((d) => `<div class="event-attachment"><div><strong>${esc(d.title || d.filename)}</strong><small class="muted">${esc(d.filename)}</small></div><button type="button" data-event-doc="${d.id}">Open</button>${t.can_edit !== false ? `<button type="button" class="danger" data-event-remove="${d.id}">Remove</button>` : ""}</div>`).join("") : '<p class="muted">No documents attached to this agenda item.</p>'}</section>`,
    async () => {},
  );
  $('#form button[type="submit"]').hidden = true;
  $("#detail-edit")?.addEventListener("click", () => eventModal(e));
  $("#flight-live-check")?.addEventListener("click", () => flightStatus(e));
  $("#attach-event-doc")?.addEventListener("click", () =>
    attachEventDocument(e),
  );
  if ($("#detail-status"))
    $("#detail-status").onclick = async (ev) => {
      const select = ev.currentTarget,
        cycle = ["Confirmed", "Tentative", "Cancelled"],
        status = cycle[(cycle.indexOf(e.status) + 1) % cycle.length];
      select.disabled = true;
      try {
        await api(`/api/trips/${t.id}/event-action`, {
          id: e.id,
          action: "status",
          status,
        });
        await trip(t.id);
        eventDetails(e.id);
      } catch (err) {
        select.disabled = false;
        $("#error").textContent = err.message;
      }
    };
  if ($("#detail-delete"))
    $("#detail-delete").onclick = () =>
      modal(
        "Delete agenda item",
        `<p>Permanently delete <strong>${esc(stay?.title || e.title)}</strong>? ${stay ? "Both linked check-in and check-out entries will be removed. " : ""}Existing attachments will move to trip documents. The agenda item cannot be restored.</p>`,
        async () => {
          await api(`/api/trips/${t.id}/event-action`, {
            id: e.id,
            action: "delete",
          });
          await trip(t.id);
        },
        "Delete agenda item",
      );
  $("#fields")
    .querySelectorAll("[data-event-doc]")
    .forEach(
      (b) =>
        (b.onclick = () => openEventDocument(e.id, Number(b.dataset.eventDoc))),
    );
  $("#fields")
    .querySelectorAll("[data-event-remove]")
    .forEach(
      (b) =>
        (b.onclick = () => {
          const d = docs.find((d) => d.id === Number(b.dataset.eventRemove));
          modal(
            "Remove attachment",
            `<p>Permanently delete ${esc(d.filename)}? This cannot be undone.</p>`,
            async () => {
              await docLifecycle(d.id, "remove");
              await trip(t.id);
              setTimeout(() => eventDetails(e.id), 0);
            },
            "Remove attachment",
          );
        }),
    );
}
function openOriginalDocument(did) {
  window.open(
    `/api/trips/${active.id}/documents/${did}/view`,
    "_blank",
    "noopener,noreferrer",
  );
}
function deletedAgendaItems(t) {
  const seen = new Set(),
    rows = (t.deleted_events || []).filter((e) => {
      if (!e.reservation_id) return true;
      if (seen.has(e.reservation_id)) return false;
      seen.add(e.reservation_id);
      return true;
    });
  modal(
    "Deleted agenda items",
    rows
      .map(
        (e) =>
          `<div class="event-attachment"><div><strong>${esc(e.title)}</strong><small>${esc(displayDate(e.day))}</small></div>${t.can_edit !== false ? `<button type="button" data-restore-event="${e.id}">Restore</button>` : ""}</div>`,
      )
      .join("") || "<p>No deleted items.</p>",
    async () => {},
  );
  $('#form button[type="submit"]').hidden = true;
  $("#fields")
    .querySelectorAll("[data-restore-event]")
    .forEach(
      (b) =>
        (b.onclick = async () => {
          b.disabled = true;
          try {
            await api(`/api/trips/${t.id}/event-action`, {
              id: Number(b.dataset.restoreEvent),
              action: "restore",
            });
            await trip(t.id);
            deletedAgendaItems(active);
          } catch (err) {
            $("#error").textContent = err.message;
            b.disabled = false;
          }
        }),
    );
}
function openEventDocument(eventId, did) {
  const d = (active.documents || []).find(
    (d) =>
      d.id === did &&
      d.purpose === "engagement" &&
      d.event_id === eventId &&
      !d.deleted_at,
  );
  if (d) openOriginalDocument(did);
}
function attachEventDocument(e) {
  const tid = active.id;
  let queue;
  modal(
    "Attach documents",
    `<button type="button" id="back-event-detail">Back to event</button><p>Attach to <strong>${esc(e.title)}</strong></p>${fileQueueFields()}`,
    async () => {
      await requireIntake();
      const files = queue.files();
      if (!files.length) throw Error("Choose at least one file.");
      const result = await submitFiles(tid, files, {
        purpose: "engagement",
        event_id: e.id,
      });
      await trip(tid);
      if (result.errors.length) throw Error(result.errors.join(" · "));
      setTimeout(() => eventDetails(e.id), 0);
    },
    "Attach documents",
  );
  queue = bindFileQueue();
  $("#back-event-detail").onclick = () => eventDetails(e.id);
}
function flightEndpoint(e, arrival = false) {
  const airport = arrival ? e.arrival_airport : e.departure_airport,
    city = cityName(arrival ? e.destination_id : e.origin_id),
    terminal = arrival ? e.arrival_terminal : e.departure_terminal,
    gate = arrival ? e.arrival_gate : e.departure_gate,
    day = arrival ? e.end_day || e.day : e.day,
    time = arrival ? e.end : e.start;
  return `<div class="flight-endpoint ${arrival ? "arrival" : ""}"><span class="airport-code">${esc(airport || city || "Not set")}</span>${airport && city ? `<strong>${esc(city)}</strong>` : ""}<div class="terminal-line">${terminal ? `<span>Terminal ${esc(terminal)}</span>` : ""}${gate ? `<span>Gate ${esc(gate)}</span>` : ""}</div><small class="flight-date ${arrival && day !== e.day ? "flight-date-changed" : ""}">${esc(displayDate(day))} · ${esc(time)}</small></div>`;
}
// A flight on the agenda list. The route already says what the title would, so
// the title shows only when the route is incomplete (and on paper, where the
// route is one line). Clicking the route opens the details.
function flightSummary(e) {
  const complete = e.flight_number && e.departure_airport && e.arrival_airport;
  return `${complete ? "" : `<button class="event-title-link" data-event="${e.id}">${esc(e.title)}</button>`}<div class="agenda-flight-preview flight-card">${flightRoute(e, complete)}</div><small class="flight-human agenda-flight-print">${complete ? `<strong>${esc(e.title)}</strong><br>` : ""}${esc(legDetails(e))}</small>`;
}
function flightRoute(e, opens = false) {
  return `<div class="flight-route">${flightEndpoint(e)}<div class="flight-center">${opens ? `<button type="button" class="flight-open" data-event="${e.id}" aria-label="${esc(e.title)}, open details">${esc(e.flight_number)}</button>` : `<b>${esc(e.flight_number || e.kind)}</b>`}<div class="route-line"><span>✈</span></div>${e.carrier ? `<small>${esc(e.carrier)}</small>` : ""}<small class="flight-duration">${esc(durationLabel(e) || "Duration unavailable")}</small></div>${flightEndpoint(e, true)}</div>`;
}
function tripDays(t) {
  const out = [];
  let d = new Date(t.start_date + "T12:00:00Z");
  while (d.toISOString().slice(0, 10) <= t.end_date && out.length < 366) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
// The agenda tag for an item that overlaps others, naming them in its tooltip.
function overlapTag(e, items) {
  const others = overlapping(e, items);
  return others.length
    ? `<span class="conflict" title="${esc("Overlaps " + others.map((o) => o.title).join(", "))}">Overlap</span>`
    : "";
}
function conflicting(candidate, items) {
  return overlapping(candidate, items).length > 0;
}
function overlapping(candidate, items) {
  candidate = candidate._source || candidate;
  if (candidate.status === "Cancelled" || candidate.kind === "Note") return [];
  return items
    .map((e) => e._source || e)
    .filter((e) => {
      if (
        e.id === candidate.id ||
        e.status === "Cancelled" ||
        e.kind === "Note"
      )
        return false;
      if (candidate.start_utc && e.start_utc)
        return (
          Date.parse(candidate.start_utc) < Date.parse(e.end_utc) &&
          Date.parse(candidate.end_utc) > Date.parse(e.start_utc)
        );
      if (!candidate.start_utc && !e.start_utc)
        return (
          e.day === candidate.day &&
          candidate.start < e.end &&
          candidate.end > e.start
        );
      return false;
    });
}
function proposedEvent(event, day, start, end) {
  if (
    end < start ||
    (end === start && !isMoment(event)) ||
    start < 0 ||
    end >= 1440
  ) {
    $("#notice").textContent =
      "The activity must begin and end on the same day.";
    return;
  }
  if (!event.id)
    return eventModal({
      ...event,
      day,
      end_day: day,
      start: clockText(start),
      end: clockText(end),
    });
  const original = active.events.find((e) => e.id === event.id);
  const data = {
    ...snapshot(original),
    day,
    end_day: day,
    start: clockText(start),
    end: clockText(end),
  };
  const fields = [
    ["day", "Date"],
    ["start", "Start time"],
    ["end", "End time"],
  ].filter(([k]) => original[k] !== data[k]);
  if (!fields.length) return;
  modal(
    "Review agenda changes",
    `<h3>${esc(original.title)}</h3><div id="change-preview"><strong>Proposed changes</strong>${fields.map(([k, label]) => `<div class="change-row"><b>${esc(label)}</b><span class="previous-value">${esc(original[k])}</span><span class="new-value">${esc(data[k])}</span></div>`).join("")}</div><p id="schedule-preview" role="status">Checking schedule…</p>`,
    async () => {
      await saveEvent(data, original);
    },
    "Confirm change",
  );
  const preview = $("#schedule-preview");
  api(`/api/trips/${active.id}/events-preview`, data)
    .then((r) => {
      if (!dialog.open || preview !== $("#schedule-preview")) return;
      const warning = conflicting(
        { ...r.event, id: original.id },
        active.events,
      );
      preview.textContent = warning
        ? "Schedule overlap — review before saving."
        : "No comparable schedule overlap detected.";
      preview.classList.toggle("conflict", warning);
    })
    .catch((err) => {
      if (preview === $("#schedule-preview")) {
        preview.textContent = err.message;
        preview.classList.add("conflict");
      }
    });
}
function calendar(t, days, events) {
  const week =
    agendaDay === "all"
      ? days.slice(calendarOffset, calendarOffset + 7)
      : days.filter((d) => d === agendaDay);
  // Draw the existing flight interval in the local-clock grid; do not change saved events.
  const visible = events
    .flatMap((e) => {
      if (e.kind !== "Flight" || !e.projection) return [e];
      const source = e._source || e,
        arrivalDay = source.end_day || source.day;
      if (arrivalDay < source.day) return [e];
      if (arrivalDay === source.day) {
        if (source.end <= source.start) return [e];
        const departureVisible = events.some(
          (p) => p.id === e.id && p.projection === "Departure",
        );
        return e.projection === "Arrival" && departureVisible
          ? []
          : e.projection === "Departure"
            ? [
                {
                  ...e,
                  start: source.start,
                  end: source.end,
                  title: source.title,
                  projection: null,
                },
              ]
            : [e];
      }
      if (e.projection === "Departure")
        return [{ ...e, start: source.start, end: "24:00" }];
      if (e.projection === "Arrival" && minutes(source.end) > 0)
        return [{ ...e, start: "00:00", end: source.end }];
      return [e];
    })
    .filter((e) => week.includes(e.day));
  const lo = Math.max(
    0,
    Math.min(
      480,
      ...visible.map((e) => Math.floor(minutes(e.start) / 60) * 60),
    ),
  );
  const hi = Math.min(
    1440,
    Math.max(1080, ...visible.map((e) => Math.ceil(minutes(e.end) / 60) * 60)),
  );
  const slots = Array.from({ length: (hi - lo) / 15 }, (_, i) => lo + i * 15);
  const columns = week.map((day) => {
    const laneEnds = [],
      items = visible
        .filter((e) => e.day === day)
        .sort((a, b) => a.start.localeCompare(b.start));
    const cards = items.map((e) => {
      let lane = laneEnds.findIndex(
        (end) => end <= Math.floor(minutes(e.start) / 15),
      );
      if (lane < 0) lane = laneEnds.length;
      laneEnds[lane] = Math.max(
        Math.ceil(minutes(e.end) / 15),
        Math.floor(minutes(e.start) / 15) + 1,
      );
      const movable = !fixed(e) && e.status !== "Cancelled",
        resizable = movable && !isMoment(e);
      const overlap = conflicting(e, t.events),
        status = isMoment(e) ? "" : fixed(e) ? "Fixed" : e.status,
        place = [travelRoute(e), e.location].filter(Boolean).join(" · "),
        tip = [
          e.title,
          endpointText(e),
          status,
          place,
          overlap ? "Overlaps another item" : "",
        ]
          .filter(Boolean)
          .join(" · ");
      return `<div class="calendar-event ${esc(e.kind.toLowerCase())} ${e.status === "Cancelled" ? "cancelled" : ""} ${e.status === "Tentative" && !fixed(e) ? "tentative" : ""} ${overlap ? "has-conflict" : ""} ${fixed(e) ? "fixed" : ""}" data-drag-event="${e.id}" data-start="${minutes(e.start)}" data-end="${minutes(e.end)}" data-lane="${lane + 1}" draggable="${movable}">${resizable ? `<button class="resize-edge top-edge" data-edge="start" draggable="false" aria-label="Adjust start of ${esc(e.title)}" title="Drag to change start"></button>` : ""}<button class="event-open" data-event="${e.id}" title="${esc(tip)}"><span class="calendar-event-label"><span class="calendar-event-time">${esc(endpointText(e))}</span><strong>${e.projection ? esc(e.shownTime) + " " : ""}${esc(e.title)}</strong>${place ? `<small>${esc(place)}</small>` : ""}</span></button>${resizable ? `<button class="resize-edge bottom-edge" data-edge="end" draggable="false" aria-label="Adjust end of ${esc(e.title)}" title="Drag to change end"></button>` : ""}</div>`;
    });
    return `<div class="calendar-column"><h3 class="calendar-column-heading">${esc(dayLabel(day))}</h3><div class="calendar-day-grid" data-grid-day="${day}" data-lo="${lo}" data-hi="${hi}" data-lanes="${Math.max(1, laneEnds.length)}">${slots.map((m, i) => `<button class="calendar-grid-slot ${m % 60 === 0 ? "hour" : ""}" data-row="${i + 1}" data-minute="${m}" data-slot-add="${day}|${m}" aria-label="Add activity ${day} ${clockText(m)}"><span>+</span></button>`).join("")}${cards.join("")}</div></div>`;
  });
  return `<div class="calendar-toolbar"><p class="muted">Drag a flexible activity to move it, or drag its top or bottom edge to resize. Review before saving.</p>${agendaDay === "all" && days.length > 7 ? `<div class="week-nav"><button id="prev-week" ${calendarOffset === 0 ? "disabled" : ""}>Previous</button><button id="next-week" ${calendarOffset + 7 >= days.length ? "disabled" : ""}>Next</button></div>` : ""}</div><div class="calendar-scroll"><div class="calendar-grid"><div class="calendar-time-column"><h3 class="calendar-column-heading">Time</h3>${slots.map((m) => `<div class="calendar-time-label">${m % 60 === 0 ? clockText(m) : ""}</div>`).join("")}</div>${columns.join("")}</div></div>`;
}
function bindCalendar(t) {
  let dragged = null,
    resizing = false;
  const scroll = $(".calendar-scroll"),
    slotHeight = 32;
  const clearTarget = () =>
    screen
      .querySelectorAll(".drop-target")
      .forEach((el) => el.classList.remove("drop-target"));
  function place(card, grid, start, end) {
    const lo = Number(grid.dataset.lo),
      hi = Number(grid.dataset.hi);
    const row = Math.max(1, Math.floor((start - lo) / 15) + 1);
    const last = Math.min(
      (hi - lo) / 15 + 1,
      Math.max(row + 1, Math.ceil((end - lo) / 15) + 1),
    );
    const lane = Number(card.dataset.lane),
      span = Number(card.dataset.span || 1);
    card.style.gridRow = `${row} / ${last}`;
    card.style.gridColumn = `${lane} / ${lane + span}`;
    // 15 minutes: one line; 30 minutes: time and title; longer: everything.
    card.classList.toggle("compact-event", last - row === 1);
    card.classList.toggle("short-event", last - row === 2);
  }
  function layoutLanes(
    grid,
    previewCard = null,
    previewStart = 0,
    previewEnd = 0,
  ) {
    const cards = [...grid.querySelectorAll("[data-drag-event]")]
      .map((card) => ({
        card,
        start: card === previewCard ? previewStart : Number(card.dataset.start),
        end: card === previewCard ? previewEnd : Number(card.dataset.end),
      }))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    const ends = [];
    for (const item of cards) {
      let lane = ends.findIndex((end) => end <= Math.floor(item.start / 15));
      if (lane < 0) lane = ends.length;
      ends[lane] = Math.max(
        Math.ceil(item.end / 15),
        Math.floor(item.start / 15) + 1,
      );
      item.lane = lane;
      item.card.dataset.lane = lane + 1;
    }
    // Widen each card into lanes to its right that are free for its whole time.
    const rows = (item) => [
      Math.floor(item.start / 15),
      Math.max(Math.ceil(item.end / 15), Math.floor(item.start / 15) + 1),
    ];
    for (const item of cards) {
      const [a, b] = rows(item);
      let span = 1;
      while (
        item.lane + span < ends.length &&
        !cards.some((other) => {
          const [c, d] = rows(other);
          return other.lane === item.lane + span && c < b && a < d;
        })
      )
        span++;
      item.card.dataset.span = span;
    }
    grid.dataset.lanes = Math.max(1, ends.length);
    grid.style.gridTemplateColumns = `repeat(${grid.dataset.lanes}, minmax(0,1fr))`;
    grid.closest(".calendar-column").style.minWidth =
      `${Math.max(155, Number(grid.dataset.lanes) * 125)}px`;
    for (const item of cards) place(item.card, grid, item.start, item.end);
  }
  screen.querySelectorAll("[data-grid-day]").forEach((grid) => {
    grid.style.gridTemplateRows = `repeat(${(Number(grid.dataset.hi) - Number(grid.dataset.lo)) / 15}, ${slotHeight}px)`;
    grid.style.gridTemplateColumns = `repeat(${grid.dataset.lanes}, minmax(0,1fr))`;
    grid.querySelectorAll("[data-row]").forEach((slot) => {
      slot.style.gridRow = slot.dataset.row;
      slot.style.gridColumn = "1 / -1";
    });
    layoutLanes(grid);
    const slotAt = (y) => {
      const offset = Math.floor(
        (y - grid.getBoundingClientRect().top) / slotHeight,
      );
      return Math.max(
        Number(grid.dataset.lo),
        Math.min(
          Number(grid.dataset.hi) - 15,
          Number(grid.dataset.lo) + offset * 15,
        ),
      );
    };
    grid.ondragover = (e) => {
      if (dragged === null || resizing) return;
      e.preventDefault();
      clearTarget();
      grid
        .querySelector(`[data-minute="${slotAt(e.clientY)}"]`)
        ?.classList.add("drop-target");
    };
    grid.ondrop = (e) => {
      if (dragged === null || resizing) return;
      e.preventDefault();
      clearTarget();
      const event = t.events.find((x) => x.id === dragged);
      dragged = null;
      if (!event || fixed(event)) return;
      const start = slotAt(e.clientY);
      proposedEvent(
        event,
        grid.dataset.gridDay,
        start,
        start + minutes(event.end) - minutes(event.start),
      );
    };
  });
  screen
    .querySelectorAll('[data-drag-event][draggable="true"]')
    .forEach((card) => {
      card.ondragstart = (e) => {
        if (resizing || e.target.closest("[data-edge]")) {
          e.preventDefault();
          return;
        }
        dragged = Number(card.dataset.dragEvent);
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(dragged));
      };
      card.ondragend = () => {
        dragged = null;
        clearTarget();
      };
      card.querySelectorAll("[data-edge]").forEach((handle) => {
        const event = t.events.find(
            (x) => x.id === Number(card.dataset.dragEvent),
          ),
          grid = card.closest("[data-grid-day]"),
          start = minutes(event.start),
          end = minutes(event.end),
          edge = handle.dataset.edge;
        const limits = (delta) =>
          edge === "start"
            ? [
                Math.max(
                  Number(grid.dataset.lo),
                  Math.min(end - 15, start + delta),
                ),
                end,
              ]
            : [
                start,
                Math.max(
                  start + 15,
                  Math.min(Number(grid.dataset.hi), 1439, end + delta),
                ),
              ];
        handle.onkeydown = (e) => {
          if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          const [s, en] = limits(e.key === "ArrowUp" ? -15 : 15);
          proposedEvent(event, event.day, s, en);
        };
        handle.onpointerdown = (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          resizing = true;
          handle.setPointerCapture(e.pointerId);
          const initialY = e.clientY,
            initialScroll = scroll.scrollTop;
          let candidate = [start, end];
          const label = card.querySelector(".calendar-event-time"),
            original = label.textContent;
          const move = (ev) => {
            const delta =
              Math.round(
                (ev.clientY - initialY + scroll.scrollTop - initialScroll) /
                  slotHeight,
              ) * 15;
            candidate = limits(delta);
            layoutLanes(grid, card, ...candidate);
            label.textContent = `${clockText(candidate[0])}–${clockText(candidate[1])}`;
            card.classList.toggle(
              "has-conflict",
              conflicting(
                {
                  ...event,
                  start: clockText(candidate[0]),
                  end: clockText(candidate[1]),
                },
                t.events,
              ),
            );
          };
          const finish = (ev) => {
            resizing = false;
            handle.removeEventListener("pointermove", move);
            handle.removeEventListener("pointerup", finish);
            handle.removeEventListener("pointercancel", finish);
            layoutLanes(grid);
            label.textContent = original;
            card.classList.toggle("has-conflict", conflicting(event, t.events));
            if (
              ev.type === "pointerup" &&
              (candidate[0] !== start || candidate[1] !== end)
            )
              proposedEvent(event, event.day, ...candidate);
          };
          handle.addEventListener("pointermove", move);
          handle.addEventListener("pointerup", finish);
          handle.addEventListener("pointercancel", finish);
        };
      });
    });
  screen.querySelectorAll("[data-slot-add]").forEach(
    (b) =>
      (b.onclick = () => {
        const [day, m] = b.dataset.slotAdd.split("|");
        proposedEvent({}, day, Number(m), Math.min(1439, Number(m) + 30));
      }),
  );
  if ($("#prev-week"))
    $("#prev-week").onclick = () => {
      calendarOffset = Math.max(0, calendarOffset - 7);
      renderTrip();
    };
  if ($("#next-week"))
    $("#next-week").onclick = () => {
      calendarOffset += 7;
      renderTrip();
    };
}
function dayLabel(day) {
  return displayDate(day);
}
function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 16384)
    s += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(s);
}
async function requireIntake() {
  const h = await api("/api/health");
  if (!h.features?.includes("document_intake"))
    throw Error("Restart Hoku to enable document intake.");
}
function uploadDocument(dropped) {
  const tid = active.id;
  let queue;
  modal(
    "Add documents",
    '<p class="muted">Drop in confirmations, itineraries, screenshots or background notes. Hoku reads each one with your local model, adds any dated plans to the agenda and keeps the document for the trip assistant.</p>' +
      fileQueueFields() +
      field("pasted_text", "Or paste text (an email, notes)", "textarea"),
    async (data) => {
      let files = queue.files();
      if (files.length && data.pasted_text.trim())
        throw Error("Choose files or pasted text, not both.");
      if (!files.length && !data.pasted_text.trim())
        throw Error("Add files or paste text.");
      if (!files.length)
        files = [
          new File([data.pasted_text], "Pasted-note.txt", {
            type: "text/plain",
          }),
        ];
      await addTripFiles(tid, files);
    },
    "Add",
  );
  queue = bindFileQueue(dropped ? [...dropped] : []);
}
async function addTripFiles(tid, files) {
  const result = await submitFiles(tid, files, { purpose: "trip" });
  await trip(tid);
  const message =
    (result.ids.length
      ? `Reading ${result.ids.length} document${result.ids.length === 1 ? "" : "s"}… agenda items will appear as they're found.`
      : "") + (result.errors.length ? " " + result.errors.join(" · ") : "");
  $("#notice").textContent = message;
  if ($("#document-upload-status"))
    $("#document-upload-status").textContent = message;
}
function fileQueueFields() {
  return '<div class="upload-drop" id="modal-drop"><strong>Drop files here</strong><label class="file-picker">Choose files<input id="document-file" type="file" multiple accept=".txt,.md,.eml,.pdf,.png,.jpg,.jpeg,.webp"></label><small>Up to 5 MB per file</small></div><div id="selected-files" class="selected-files"></div>';
}
function bindFileQueue(initial = []) {
  let selected = [...initial];
  const input = $("#document-file"),
    drop = $("#modal-drop"),
    list = $("#selected-files");
  const render = () => {
    list.innerHTML = selected
      .map(
        (f, i) =>
          `<div class="file-queue-row"><span>${esc(f.name)}</span><small>${Math.max(1, Math.round(f.size / 1024))} KB</small><button type="button" data-remove-file="${i}" aria-label="Remove ${esc(f.name)}">×</button></div>`,
      )
      .join("");
    list.querySelectorAll("[data-remove-file]").forEach(
      (b) =>
        (b.onclick = () => {
          selected.splice(Number(b.dataset.removeFile), 1);
          render();
        }),
    );
  };
  const add = (files) => {
    for (const f of files)
      if (
        !selected.some(
          (x) =>
            x.name === f.name &&
            x.size === f.size &&
            x.lastModified === f.lastModified,
        )
      )
        selected.push(f);
    render();
  };
  input.onchange = () => {
    add(input.files);
    input.value = "";
  };
  drop.ondragover = (e) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      drop.classList.add("drag-active");
    }
  };
  drop.ondragleave = () => drop.classList.remove("drag-active");
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove("drag-active");
    add(e.dataTransfer.files);
  };
  render();
  return { files: () => [...selected] };
}
async function submitFiles(tid, files, options) {
  if (files.some((f) => !f.size || f.size > 5 * 1024 * 1024))
    throw Error("Every file must be between 1 byte and 5 MB.");
  const ids = [],
    errors = [];
  for (const f of files) {
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const r = await api(`/api/trips/${tid}/documents`, {
        filename: f.name,
        content: toBase64(bytes),
        ...options,
      });
      if (r.duplicate) throw Error("already in this trip");
      ids.push(r.id);
    } catch (err) {
      errors.push(f.name + ": " + err.message);
    }
  }
  return { ids, errors };
}
async function docLifecycle(did, action) {
  const h = await api("/api/health");
  if (!h.features?.includes("document_lifecycle"))
    throw Error("Restart Hoku to enable file removal.");
  return api(`/api/trips/${active.id}/documents/${did}/${action}`, {});
}
function removeDocument(did) {
  const tid = active.id,
    d = (active.documents || []).find((x) => x.id === did);
  if (!d) return;
  modal(
    "Remove file",
    `<p>Permanently delete <strong>${esc(d.filename)}</strong>? Agenda items added from it stay on the agenda. This cannot be undone.</p>`,
    async () => {
      await docLifecycle(did, "remove");
      await trip(tid);
    },
    "Remove file",
  );
}
function documentsPanel(t) {
  const docs = (t.documents || []).filter(
    (d) =>
      !d.deleted_at && d.purpose !== "engagement" && d.status !== "Rejected",
  );
  const edit = t.can_edit !== false;
  // Compact card: title and type, one status line, everything else under Details.
  const card = (d) => {
    const a = d.status === "Approved" ? d.agenda : null,
      added = a?.added || [],
      missed = (a?.not_added || []).filter(
        (x) => x.reason !== "Already on the agenda",
      ),
      mentioned = a?.mentioned || [],
      elsewhere =
        a?.not_added.length && a.not_added.every((x) => x.row.outside_trip);
    const badge =
      d.status === "Processing"
        ? '<span class="status">Reading…</span>'
        : d.status === "Failed"
          ? '<span class="status danger-text">Couldn\'t read</span>'
          : `<span class="status">${esc(d.category)}</span>`;
    const meta = [
      d.title && d.title !== d.filename ? esc(d.filename) : "",
      added.length
        ? `${added.length} added to agenda${edit ? ` <button class="link-button" data-undo-doc="${d.id}">Undo</button>` : ""}`
        : "",
      missed.length ? `${missed.length} not added` : "",
    ].filter(Boolean);
    const list = (title, items) =>
      items.length ? `<h4>${title}</h4><ul>${items.join("")}</ul>` : "";
    const details = [
      d.summary ? `<p>${esc(d.summary)}</p>` : "",
      list(
        "Added to the agenda",
        added.map((x) => `<li>${esc(x.title)}</li>`),
      ),
      list(
        "Not added",
        missed.map(
          (x) =>
            `<li>${esc(x.title)}: <span class="muted">${esc(x.reason)}</span>${edit && x.row.day && !x.row.outside_trip ? ` <button class="link-button" data-add-missed="${d.id}:${a.not_added.indexOf(x)}">Add by hand</button>` : ""}</li>`,
        ),
      ),
      list(
        "Mentioned without a date",
        mentioned.map((x) => `<li>${esc(x)}</li>`),
      ),
      edit
        ? `<div class="document-actions">${d.status !== "Processing" ? `<button class="link-button" data-rescan-doc="${d.id}">Read again</button>` : ""}<button class="link-button danger-text" data-remove-doc="${d.id}">Remove</button></div>`
        : "",
    ].join("");
    return `<article class="document-card"><div class="document-card-head"><button class="document-title" data-open-original="${d.id}" title="Open ${esc(d.filename)}">${esc(d.title || d.filename)}</button>${badge}</div>${meta.length ? `<p class="document-meta">${meta.join(" · ")}</p>` : ""}${d.status === "Failed" ? `<p class="error">${esc(d.error)}</p>` : ""}${elsewhere ? '<p class="document-meta">The dates fall outside this trip. It may belong to another trip.</p>' : ""}${details ? `<details><summary>Details</summary>${details}</details>` : ""}</article>`;
  };
  return `<div class="section-head"><h3>Trip documents</h3>${edit ? '<button class="primary" id="upload-doc">+ Add document</button>' : ""}</div>${edit ? '<div class="document-drop" id="document-drop">Drop files anywhere on this trip, or click to add</div><p class="muted" id="document-upload-status" role="status"></p>' : ""}${docs.length ? docs.map(card).join("") : '<p class="muted">No documents yet.</p>'}<p class="muted" id="pdf-status"></p>`;
}
let docPoll = null;
function watchProcessing(t) {
  clearTimeout(docPoll);
  if (!(t.documents || []).some((d) => d.status === "Processing")) return;
  docPoll = setTimeout(async () => {
    if (!active || active.id !== t.id) return;
    try {
      const fresh = await api(`/api/trips/${t.id}`);
      const before = (t.documents || []).map((d) => d.id + d.status).join();
      const after = (fresh.documents || []).map((d) => d.id + d.status).join();
      if (!active || active.id !== t.id) return;
      if (before === after || dialog.open || shownNotes?.composing)
        return watchProcessing(t);
      await trip(t.id);
    } catch {
      watchProcessing(t);
    }
  }, 3000);
}
async function trip(id, requestedMode = null) {
  if (!active || String(active.id) !== String(id)) {
    agendaDay = "all";
    agendaKind = "all";
    agendaCity = "all";
    agendaView = "list";
    calendarOffset = 0;
  }
  const epoch = notesEpoch(id);
  active = await api(`/api/trips/${id}`);
  active.notesEpoch = epoch;
  if (active.deleted_at) {
    dashboardFilter = "Deleted trips";
    return dashboard("trips");
  }
  if (["list", "calendar"].includes(requestedMode)) agendaView = requestedMode;
  nav("trips");
  renderTrip();
}
// ---- Trip notes ------------------------------------------------------------
// One shared text box per trip. A save names the revision it started from; if
// someone else saved meanwhile, the server refuses it and sends their version.
// Nothing typed may be lost, so unsaved text is also kept in this browser.
const NOTES_LIMIT = 100000,
  NOTES_DRAFT = "hoku-notes-draft|";
// trip-notes merge: start (plain functions; tests/test_notes_merge.py runs them)
const lastLine = (text) => text.slice(text.lastIndexOf("\n") + 1);
// What was added at the end of `base` to make `text`, or null if it also
// changed in other ways.
const appended = (base, text) =>
  text.startsWith(base) ? text.slice(base.length) : null;
// Combine my text with another version, both starting from `base`. Returns the
// combined text, or null when only a person can decide.
function combineNotes(base, mine, theirs) {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const added = appended(base, theirs);
  if (added === null) return null;
  // I already have what they added, and more (the same draft in two tabs).
  if (
    added.length > 3 &&
    appended(base, mine) !== null &&
    mine.startsWith(theirs)
  )
    return mine;
  const separate =
    mine &&
    !mine.endsWith("\n") &&
    !added.startsWith("\n") &&
    lastLine(mine) !== lastLine(base);
  return mine + (separate ? "\n" : "") + added;
}
// Every line of both versions, with the lines they share only once.
function keepBothNotes(mine, theirs) {
  const a = mine.split("\n"),
    b = theirs.split("\n");
  const head = [],
    tail = [];
  while (a.length && b.length && a[0] === b[0]) {
    head.push(a.shift());
    b.shift();
  }
  while (a.length && b.length && a.at(-1) === b.at(-1)) {
    tail.unshift(a.pop());
    b.pop();
  }
  let middle;
  if (a.length * b.length > 1e6) middle = [...b, ...a];
  else {
    // Longest run of shared lines, from the end backwards.
    const width = b.length + 1,
      best = new Uint32Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        best[i * width + j] =
          a[i] === b[j]
            ? best[(i + 1) * width + j + 1] + 1
            : Math.max(best[(i + 1) * width + j], best[i * width + j + 1]);
    middle = [];
    let i = 0,
      j = 0;
    while (i < a.length && j < b.length)
      if (a[i] === b[j]) {
        middle.push(a[i++]);
        j++;
      } else if (best[(i + 1) * width + j] > best[i * width + j + 1])
        middle.push(a[i++]);
      else middle.push(b[j++]);
    middle.push(...b.slice(j), ...a.slice(i));
  }
  return [...head, ...middle, ...tail].join("\n");
}
// Where a cursor at `at` in `before` belongs once the text becomes `after`.
function movedCursor(before, after, at) {
  const most = Math.min(before.length, after.length);
  let start = 0,
    end = 0;
  while (start < most && before[start] === after[start]) start++;
  if (at <= start) return at;
  while (
    end < most - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  return at >= before.length - end ? at + after.length - before.length : start;
}
// trip-notes merge: end

const notesPerson = () => {
  const u = demoSession?.user;
  return u ? `${u.acting_by?.email || u.email}>${u.email}` : "";
};
const openNotes = new Map();
let shownNotes = null;

class TripNotes {
  constructor(tid, person, server, canEdit) {
    Object.assign(this, {
      tid,
      person,
      // The version my text started from.
      base: server.text,
      revision: server.revision,
      text: server.text,
      // Texts sent without hearing back; any of them may have been saved.
      unsure: [],
      // The other version, while waiting for a choice.
      conflict: null,
      // Why saving stopped (no access any more, for example).
      stopped: "",
      // Counts saves starting and ending, to spot replies that are out of date.
      epoch: 0,
      saving: null,
      timer: null,
      draftTimer: null,
      failures: 0,
      status: "",
      composing: false,
      later: null,
    });
    const draft = this.readDraft();
    if (draft && draft.text !== server.text) {
      Object.assign(this, draft);
      if (server.revision !== draft.revision || server.text !== draft.base)
        this.reconcile(server);
    } else if (draft) this.removeDraft();
    this.build(canEdit);
    if (this.dirty) this.schedule(0);
  }
  get dirty() {
    return this.text !== this.base;
  }
  get draftKey() {
    return `${NOTES_DRAFT}${this.person}|${this.tid}`;
  }
  readDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(this.draftKey));
      if (
        typeof d?.text === "string" &&
        typeof d.base === "string" &&
        Number.isInteger(d.revision)
      )
        return {
          text: d.text,
          base: d.base,
          revision: d.revision,
          unsure: Array.isArray(d.unsure) ? d.unsure : [],
        };
    } catch {}
    return null;
  }
  writeDraft() {
    clearTimeout(this.draftTimer);
    if (openNotes.get(`${this.person}|${this.tid}`) !== this) return;
    if (!this.dirty) return this.removeDraft();
    const { text, base, revision, unsure } = this;
    try {
      localStorage.setItem(
        this.draftKey,
        JSON.stringify({ text, base, revision, unsure }),
      );
    } catch {}
  }
  removeDraft() {
    try {
      localStorage.removeItem(this.draftKey);
    } catch {}
  }
  // The panel is built once and moved into each redrawn page, so typing,
  // cursor and undo history carry over.
  build(canEdit) {
    this.canEdit = canEdit;
    this.panel = document.createElement("div");
    this.panel.className = "panel trip-notes-panel";
    this.panel.id = "trip-notes";
    this.panel.innerHTML = `<div class="section-head"><h3 id="trip-notes-title">Trip notes</h3><small class="notes-status" role="status"></small></div>${canEdit ? '<textarea class="notes-box" aria-labelledby="trip-notes-title" placeholder="Shared with everyone on this trip. Jot down ideas, links, things to remember…"></textarea>' : '<div class="notes-box notes-read" role="group" tabindex="-1" aria-labelledby="trip-notes-title"></div>'}<div class="notes-message" role="alert"></div>`;
    this.box = this.panel.querySelector(".notes-box");
    this.show();
    if (!canEdit) return;
    this.box.oninput = () => {
      this.text = this.box.value;
      this.stopped = "";
      if (!this.failures) this.status = "";
      this.changed();
      this.fit();
    };
    this.box.onblur = () => {
      // Being moved into a redrawn page isn't leaving the box.
      if (this.box.isConnected) this.save();
    };
    this.box.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    this.box.addEventListener("compositionend", () => {
      this.composing = false;
      const later = this.later;
      this.later = null;
      this.text = this.box.value;
      if (later) this.receive(later, this.epoch);
      this.changed();
    });
  }
  // Put the current text on screen, keeping the cursor and scroll position.
  show() {
    if (!this.canEdit) {
      this.box.textContent =
        (this.conflict ? this.conflict.text : this.base) || "No notes yet.";
      this.renderState();
      return;
    }
    const { box, text } = this;
    if (box.value !== text) {
      const before = box.value,
        { selectionStart, selectionEnd, selectionDirection, scrollTop } = box;
      box.value = text;
      box.setSelectionRange(
        movedCursor(before, box.value, selectionStart),
        movedCursor(before, box.value, selectionEnd),
        selectionDirection,
      );
      this.fit();
      box.scrollTop = scrollTop;
    }
    this.renderState();
  }
  // Grow with the text; the stylesheet caps the height, then the box scrolls.
  fit() {
    const { box } = this;
    if (!this.canEdit || !box.isConnected) return;
    const inside = box.scrollTop,
      page = window.scrollY;
    box.style.height = "auto";
    box.style.height =
      box.scrollHeight + box.offsetHeight - box.clientHeight + "px";
    box.scrollTop = inside;
    if (window.scrollY !== page) window.scrollTo(window.scrollX, page);
  }
  renderState() {
    this.panel.querySelector(".notes-status").textContent = this.conflict
      ? "Not saved"
      : this.status;
    const message = this.panel.querySelector(".notes-message");
    if (!this.canEdit) {
      message.innerHTML = this.dirty
        ? `<p>You can only view this trip now, so this text of yours wasn't saved. Copy it if you need it.</p><div class="notes-other">${esc(this.text)}</div>`
        : "";
      return;
    }
    if (this.conflict) {
      // Leave it alone if it's already up, so an open comparison stays open.
      if (message.dataset.revision === String(this.conflict.revision)) return;
      message.dataset.revision = this.conflict.revision;
      delete message.dataset.shown;
      message.innerHTML = `<p><strong>Someone else changed these notes while you were typing.</strong> Your text is still here but isn't saved yet.</p><div class="view-actions"><button type="button" class="primary" data-notes="both">Keep both</button><button type="button" data-notes="other">Use the other version</button></div><details><summary>See the other version</summary><div class="notes-other">${esc(this.conflict.text) || "(empty)"}</div></details>`;
      message.querySelector('[data-notes="both"]').onclick = () =>
        this.settle(keepBothNotes(this.text, this.conflict.text));
      message.querySelector('[data-notes="other"]').onclick = () =>
        this.settle(this.conflict.text);
      return;
    }
    delete message.dataset.revision;
    const over = this.text.length - NOTES_LIMIT;
    const problem =
      over > 0
        ? `Not saved: the notes are ${over.toLocaleString()} characters over the ${NOTES_LIMIT.toLocaleString()} limit. Shorten them to save.`
        : this.stopped;
    const html = problem ? `<p>${esc(problem)}</p>` : "";
    // Set only when it changes, so screen readers announce it once.
    if (message.dataset.shown !== html) message.innerHTML = html;
    message.dataset.shown = html;
  }
  settle(text) {
    const other = this.conflict;
    Object.assign(this, {
      conflict: null,
      base: other.text,
      revision: other.revision,
      unsure: [],
      text,
      status: "Saved",
    });
    if (this.dirty) this.status = "";
    this.show();
    this.box.focus({ preventScroll: true });
    this.writeDraft();
    this.save();
  }
  changed() {
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => this.writeDraft(), 200);
    this.renderState();
    this.schedule(1000);
  }
  schedule(delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), delay);
  }
  get blocked() {
    return (
      !this.canEdit ||
      !this.dirty ||
      this.conflict ||
      this.stopped ||
      this.composing ||
      this.text.length > NOTES_LIMIT
    );
  }
  // Save now if there's anything to save. Resolves once this save is settled.
  save() {
    clearTimeout(this.timer);
    if (this.saving) return this.saving;
    if (this.blocked) return Promise.resolve();
    this.saving = this.send().finally(() => {
      this.saving = null;
      this.epoch++;
      this.writeDraft();
      this.show();
      if (!this.blocked)
        this.schedule(
          this.failures ? Math.min(30000, 1000 * 2 ** this.failures) : 1000,
        );
    });
    return this.saving;
  }
  async send() {
    const { text, revision } = this;
    this.epoch++;
    if (!this.unsure.includes(text))
      this.unsure = [...this.unsure, text].slice(-4);
    this.writeDraft();
    if (!this.failures) this.status = "Saving…";
    this.renderState();
    try {
      const saved = await api(
        `/api/trips/${this.tid}/notes`,
        { text, revision, person: this.person },
        AbortSignal.timeout(20000),
      );
      Object.assign(this, {
        base: text,
        revision: saved.revision,
        unsure: [],
        failures: 0,
        status: this.text === text ? "Saved" : "Saving…",
      });
    } catch (err) {
      if (err.status === 409 && err.data?.notes) {
        this.failures = 0;
        this.status = "";
        // Don't touch the box in the middle of composing a character.
        if (this.composing) this.later = err.data.notes;
        else this.reconcile(err.data.notes);
      } else if ([401, 403, 404, 409].includes(err.status)) {
        this.failures = 0;
        this.status = "Not saved";
        this.stopped = `Not saved: ${err.message.replace(/\.?$/, ".")} Your text is kept in this browser.`;
      } else {
        this.failures++;
        this.status = "Not saved yet. Trying again…";
      }
    }
  }
  // Fit my text onto a newer version, or ask when that takes a decision.
  reconcile(server) {
    // If one of my own saves got through after all, start from that.
    const mine =
      this.unsure.find((s) => s === server.text) ??
      this.unsure.findLast(
        (s) =>
          s !== this.base &&
          appended(this.base, s) !== null &&
          server.text.startsWith(s),
      );
    if (mine !== undefined) this.base = mine;
    const text = combineNotes(this.base, this.text, server.text);
    if (text === null || text.length > NOTES_LIMIT) {
      this.conflict = server;
      return;
    }
    Object.assign(this, {
      base: server.text,
      revision: server.revision,
      unsure: [],
      conflict: null,
      text,
    });
  }
  // Notes read from the server. `epoch` is this.epoch from when they were asked
  // for: a reply that a save has overtaken is ignored (the next one will do).
  receive(server, epoch) {
    if (this.saving || epoch !== this.epoch) return;
    if (server.revision <= (this.conflict || this).revision) return;
    if (this.composing) {
      this.later = server;
      return;
    }
    this.reconcile(server);
    this.writeDraft();
    this.show();
    if (!this.blocked) this.schedule(300);
  }
  // Add text at the end (from the trip assistant). Resolves to whether it's saved.
  async append(block) {
    const gap = !this.text || this.text.endsWith("\n\n") ? "" : "\n\n",
      text = this.text + (this.text.endsWith("\n") && gap ? "\n" : gap) + block;
    if (text.length > NOTES_LIMIT)
      throw Error("The trip notes are full. Shorten them first.");
    this.text = text;
    this.stopped = "";
    this.show();
    this.writeDraft();
    await this.save();
    if (this.dirty && !this.failures) await this.save();
    return !this.dirty;
  }
}
function notesFor(t) {
  const key = `${notesPerson()}|${t.id}`,
    canEdit = t.can_edit !== false;
  let notes = openNotes.get(key);
  if (!notes) {
    notes = new TripNotes(t.id, notesPerson(), t.notes, canEdit);
    openNotes.set(key, notes);
    notes.writeDraft();
  } else {
    if (notes.canEdit !== canEdit) {
      notes.build(canEdit);
      notes.stopped = "";
    }
    notes.receive(t.notes, t.notesEpoch);
  }
  return notes;
}
// Taken just before asking for a trip, so late replies can be recognized.
const notesEpoch = (id) =>
  openNotes.get(`${notesPerson()}|${id}`)?.epoch ?? null;
// Remember the cursor before the trip page is redrawn, and put the same box
// back afterwards.
function holdNotes() {
  const box = shownNotes?.box;
  if (!box?.isConnected) return null;
  return {
    box,
    focused: document.activeElement === box,
    from: box.selectionStart,
    to: box.selectionEnd,
    direction: box.selectionDirection,
    inside: box.scrollTop,
    page: window.scrollY,
  };
}
function placeNotes(t, held) {
  const spot = $("#trip-notes");
  if (!t.notes) {
    shownNotes = null;
    spot.innerHTML =
      '<h3>Trip notes</h3><p class="muted">Restart Hoku to use trip notes.</p>';
    return;
  }
  shownNotes = notesFor(t);
  spot.replaceWith(shownNotes.panel);
  shownNotes.fit();
  const { box } = shownNotes;
  if (held?.box !== box) return;
  if (held.focused) {
    box.focus({ preventScroll: true });
    if (shownNotes.canEdit)
      box.setSelectionRange(held.from, held.to, held.direction);
  }
  box.scrollTop = held.inside;
  if (window.scrollY !== held.page) window.scrollTo(window.scrollX, held.page);
}
function goToNotes() {
  if (dialog.open) dialog.close();
  const box = shownNotes?.box;
  if (!box?.isConnected) return;
  shownNotes.panel.scrollIntoView({ block: "center" });
  box.focus({ preventScroll: true });
}
async function pollNotes() {
  const notes = shownNotes;
  if (!notes?.box.isConnected || document.hidden || notes.saving) return;
  const epoch = notes.epoch;
  try {
    const fresh = await api(
      `/api/trips/${notes.tid}/notes`,
      undefined,
      AbortSignal.timeout(15000),
    );
    if (notes === shownNotes && notes.person === notesPerson())
      notes.receive(fresh, epoch);
  } catch {}
}
setInterval(pollNotes, 20000);
window.addEventListener("resize", () => shownNotes?.fit());
window.addEventListener("online", () =>
  openNotes.forEach((notes) => notes.save()),
);
window.addEventListener("pagehide", () =>
  openNotes.forEach((notes) => notes.writeDraft()),
);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return pollNotes();
  openNotes.forEach((notes) => {
    notes.writeDraft();
    notes.save();
  });
});
// Give unsaved notes a last chance before switching accounts.
async function finishNotes() {
  const saves = [...openNotes.values()].map(async (notes) => {
    notes.writeDraft();
    await notes.save();
    if (!notes.blocked) await notes.save();
  });
  await Promise.race([
    Promise.all(saves),
    new Promise((done) => setTimeout(done, 5000)),
  ]);
}
// Leave the previous account: stop saving its notes and drop its assistant
// conversation. Drafts stay unless the person signed out.
function closeAccount() {
  assistantHistory = { trip: null, turns: [] };
  for (const notes of openNotes.values()) {
    clearTimeout(notes.timer);
    clearTimeout(notes.draftTimer);
    notes.canEdit = false;
  }
  openNotes.clear();
  shownNotes = null;
}
const notesDrafts = (email) => {
  try {
    return Object.keys(localStorage).filter((k) =>
      k.startsWith(`${NOTES_DRAFT}${email}>`),
    );
  } catch {
    return [];
  }
};
// Files dragged from the desktop can be dropped anywhere on an open trip page
// (while a dialog is open, only on its own drop area). dragenter/dragleave fire
// for every child element, so a depth count keeps the highlight steady.
let fileDragDepth = 0;
const draggingFiles = (e) =>
  Array.from(e.dataTransfer?.types || []).includes("Files");
const tripAcceptsFiles = () =>
  !dialog.open && active && active.can_edit !== false && $("#trip-documents");
const endFileDrag = () => {
  fileDragDepth = 0;
  document.body.classList.remove("file-drag");
};
window.addEventListener("dragenter", (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  fileDragDepth++;
  if (tripAcceptsFiles()) document.body.classList.add("file-drag");
});
window.addEventListener("dragleave", (e) => {
  if (draggingFiles(e) && --fileDragDepth <= 0) endFileDrag();
});
window.addEventListener("dragover", (e) => {
  // Always cancel, so a stray drop never replaces the app with the file.
  e.preventDefault();
  if (!draggingFiles(e)) return;
  const ok = dialog.open
    ? e.target.closest?.("#modal-drop")
    : tripAcceptsFiles();
  e.dataTransfer.dropEffect = ok ? "copy" : "none";
});
window.addEventListener("drop", (e) => {
  e.preventDefault();
  endFileDrag();
  const files = Array.from(e.dataTransfer?.files || []);
  if (!files.length || !tripAcceptsFiles()) return;
  const status = $("#document-upload-status");
  if (status)
    status.textContent = `Uploading ${files.length === 1 ? files[0].name : `${files.length} files`}…`;
  addTripFiles(active.id, files).catch((err) => {
    $("#notice").textContent = err.message;
    if ($("#document-upload-status"))
      $("#document-upload-status").textContent = err.message;
  });
});
window.addEventListener("dragend", endFileDrag);
function bindDocumentActions(t) {
  if ($("#document-drop")) $("#document-drop").onclick = () => uploadDocument();
  screen.querySelectorAll("[data-rescan-doc]").forEach(
    (b) =>
      (b.onclick = async () => {
        b.disabled = true;
        try {
          await api(
            `/api/trips/${t.id}/documents/${b.dataset.rescanDoc}/rescan`,
            {},
          );
          await trip(t.id);
        } catch (err) {
          $("#notice").textContent = err.message;
          b.disabled = false;
        }
      }),
  );
  screen.querySelectorAll("[data-undo-doc]").forEach(
    (b) =>
      (b.onclick = async () => {
        b.disabled = true;
        try {
          const r = await api(
            `/api/trips/${t.id}/documents/${b.dataset.undoDoc}/undo-agenda`,
            {},
          );
          await trip(t.id);
          $("#notice").textContent =
            `Removed ${r.removed} agenda item${r.removed === 1 ? "" : "s"}.`;
        } catch (err) {
          $("#notice").textContent = err.message;
          b.disabled = false;
        }
      }),
  );
  screen.querySelectorAll("[data-add-missed]").forEach(
    (b) =>
      (b.onclick = () => {
        const [did, i] = b.dataset.addMissed.split(":").map(Number);
        const r = t.documents.find((d) => d.id === did).agenda.not_added[i].row;
        if (r.kind === "Lodging")
          return hotelModal({
            title: r.title,
            location: r.location,
            confirmation_number: r.confirmation_number,
            checkin_day: r.day,
            checkin_time: r.start,
            checkout_day: r.end_day,
            checkout_time: r.end,
            notes: r.notes,
          });
        eventModal({
          kind: r.kind || "Other",
          manual: true,
          title: r.title,
          day: r.day,
          start: r.start || "",
          end_day: r.end_day || r.day,
          end: r.end || "",
          location: r.location,
          notes: r.notes,
          confirmation_number: r.confirmation_number,
          carrier: r.carrier,
          flight_number: r.flight_number,
          departure_airport: r.departure_airport,
          arrival_airport: r.arrival_airport,
        });
      }),
  );
  watchProcessing(t);
}
function renderTrip() {
  const t = active,
    id = t.id,
    days = tripDays(t);
  if (agendaView === "documents") agendaView = "list";
  rememberView("trip", id, agendaView);
  const projected = projectedEvents(t.events),
    cities = t.destinations || [];
  const filtered = projected.filter(
    (e) =>
      (agendaDay === "all" || e.day === agendaDay) &&
      (agendaKind === "all" || e.kind === agendaKind) &&
      cityMatches(e),
  );
  const visibleDays = days.filter(
    (d) => agendaDay === "all" || agendaDay === d,
  );
  const heldNotes = holdNotes();
  screen.innerHTML = `<div class="hero"><div><div class="eyebrow">TRIP WORKSPACE${t.trip_reference ? ` · ${esc(t.trip_reference)}` : ""}</div><h1>${esc(t.title)}</h1><p>${esc(t.destination)} · ${dates(t.start_date, t.end_date)}</p><p>${esc(t.description)}</p></div><div class="trip-actions"><label>Trip status<select id="trip-status">${states.map((s) => `<option ${s === t.state ? "selected" : ""}>${esc(s)}</option>`).join("")}</select></label><div class="view-actions"><button id="undo" ${stackFor(id).length ? "" : "disabled"} title="Undo last saved agenda edit in this session">Undo last</button><button class="primary" id="add">+ Agenda item</button></div><button id="trip-assistant" class="trip-assistant-wide">Trip assistant</button></div></div>
    <div class="destination-bar"><div><span class="eyebrow">DESTINATIONS</span><div class="destination-chips">${cities.map((d) => `<span class="destination-chip">${esc(d.name)}</span>`).join("") || '<span class="muted">No destinations added</span>'}</div></div><button id="add-city">+ Add city</button></div>
    <div class="layout ${agendaView === "calendar" ? "calendar-layout" : ""}"><div class="panel"><div class="section-head agenda-header"><h2>Daily agenda</h2><div class="view-actions"><button id="list-view" class="${agendaView === "list" ? "selected" : ""}">List</button><button id="calendar-view" class="${agendaView === "calendar" ? "selected" : ""}">Calendar</button><button id="print">Trip book</button></div></div><div class="day-tabs" aria-label="Filter by date"><button data-day="all" class="${agendaDay === "all" ? "selected" : ""}">All days</button>${days.map((d) => `<button data-day="${esc(d)}" class="${agendaDay === d ? "selected" : ""}">${esc(dayLabel(d))}<small>${projected.filter((e) => e.day === d).length} items</small></button>`).join("")}</div><p class="muted">All times shown locally</p>
      ${agendaView === "calendar" ? calendar(t, days, filtered) : renderAgendaList(t, visibleDays, filtered)}</div>
    <aside><div class="panel trip-notes-panel" id="trip-notes"></div><div class="panel"><div class="section-head"><h3>Travel team</h3><button id="traveler" ${!t.can_manage_access ? "disabled" : ""}>+ Add</button></div>${
      travelTeamRows(t)
        .map(
          (x) =>
            `<div class="side-row">${esc(x.name)}<small>${esc(x.role)}${x.permission ? ` <span class="team-permission">· ${esc(x.permission)}</span>` : ""}</small></div>`,
        )
        .join("") || '<p class="muted">No travelers assigned.</p>'
    }</div><div class="panel trip-document-panel" id="trip-documents">${documentsPanel(t)}</div></aside></div><div class="trip-delete"><button id="change-history">Change history</button>${t.deleted_events?.length ? '<button id="deleted-events">Deleted agenda items</button>' : ""}<button class="danger" id="delete-trip">Delete trip</button><span class="muted">Recoverable for 180 days from Deleted trips.</span></div>`;
  $("#undo").onclick = undoLast;
  $("#add").onclick = () =>
    eventModal(agendaDay === "all" ? {} : { day: agendaDay });
  $("#traveler").onclick = () => manageDemoAccess(t);
  $("#add-city").onclick = addCity;
  $("#trip-status").onchange = async (e) => {
    const select = e.target;
    select.disabled = true;
    try {
      await lifecycle(id, "status", select.value);
      await trip(id);
      $("#notice").textContent = "Trip status updated.";
    } catch (err) {
      select.value = t.state;
      select.disabled = false;
      $("#notice").textContent = err.message;
    }
  };
  $("#delete-trip").onclick = () => confirmDeleteTrip(t);
  screen
    .querySelectorAll("[data-event]")
    .forEach((b) => (b.onclick = () => eventDetails(Number(b.dataset.event))));
  screen.querySelectorAll("[data-day]").forEach(
    (b) =>
      (b.onclick = () => {
        agendaDay = b.dataset.day;
        renderTrip();
      }),
  );
  if ($("#kind-filter"))
    $("#kind-filter").onchange = (e) => {
      agendaKind = e.target.value;
      renderTrip();
    };
  if ($("#city-filter"))
    $("#city-filter").onchange = (e) => {
      agendaCity = e.target.value;
      renderTrip();
    };
  $("#print").onclick = () => demoBook(t);
  $("#list-view").onclick = () => {
    agendaView = "list";
    renderTrip();
  };
  $("#calendar-view").onclick = () => {
    agendaView = "calendar";
    renderTrip();
  };
  if (agendaView === "calendar") bindCalendar(t);
  {
    api("/api/health")
      .then((h) => {
        const p = $("#pdf-status");
        if (p)
          p.textContent = h.pdf_text_extraction
            ? ""
            : "PDF text extraction unavailable. Restart Hoku after installing its PDF reader.";
      })
      .catch(() => {});
    screen
      .querySelectorAll("[data-remove-doc]")
      .forEach(
        (b) => (b.onclick = () => removeDocument(Number(b.dataset.removeDoc))),
      );
    screen.querySelectorAll("[data-restore-doc]").forEach(
      (b) =>
        (b.onclick = async () => {
          b.disabled = true;
          try {
            await docLifecycle(Number(b.dataset.restoreDoc), "restore");
            await trip(id);
            $("#notice").textContent = "File restored.";
          } catch (err) {
            $("#notice").textContent = err.message;
            b.disabled = false;
          }
        }),
    );
    if ($("#upload-doc")) $("#upload-doc").onclick = () => uploadDocument();
  }
  bindDocumentActions(t);
  screen
    .querySelectorAll("[data-open-original]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          openOriginalDocument(Number(b.dataset.openOriginal))),
    );
  if ($("#deleted-events"))
    $("#deleted-events").onclick = () => deletedAgendaItems(t);
  $("#change-history").onclick = () => reviewTripChanges(t);
  const controls = document.createElement("div");
  controls.className = "view-actions demo-access-controls";
  controls.innerHTML = `${t.can_edit === false ? '<span class="muted">Read only</span>' : ""}${t.unread_changes ? `<button id="ack-demo" class="new-change-banner">New changes (${t.unread_changes})</button>` : "&nbsp;"}`;
  if (t.unread_changes || t.can_edit === false) screen.prepend(controls);
  placeNotes(t, heldNotes);
  $("#trip-assistant").onclick = () => tripAssistant(t);
  if ($("#ack-demo")) $("#ack-demo").onclick = () => reviewTripChanges(t);
  if (t.can_edit === false) {
    screen
      .querySelectorAll(
        "#trip-status,#undo,#add,#add-city,#traveler,#upload-doc,[data-remove-doc],[data-slot-add],[data-edge]",
      )
      .forEach((el) => (el.disabled = true));
    if (!t.can_delete) $("#delete-trip").disabled = true;
    screen
      .querySelectorAll("[draggable=true]")
      .forEach((el) => (el.draggable = false));
  }
}
async function reviewTripChanges(t) {
  try {
    const fresh = await api(`/api/trips/${t.id}`),
      count = fresh.unread_changes || 0,
      rows = count ? fresh.changes.filter((x) => x.unreviewed) : fresh.changes;
    const fields = `<p class="muted">${count ? `${count} unreviewed change${count === 1 ? "" : "s"}. Review the list before acknowledging.` : "All changes acknowledged. Earlier history is shown below."}</p>${rows.map((x) => `<div class="side-row ${count ? "unread-change" : ""}">${esc(x.detail)}<small>${x.actor_email ? `${esc(x.actor_delegate ? `${personName(x.actor_delegate)} for ${personName(x.actor_email)}` : personName(x.actor_email))} · ` : ""}${esc(x.created)} UTC</small></div>`).join("") || '<p class="muted">No changes recorded.</p>'}`;
    modal(
      count ? "Review changes" : "Change history",
      fields,
      async () => {
        await api(`/api/trips/${t.id}/acknowledge`, {
          through: fresh.changes[0].id,
        });
        await trip(t.id);
      },
      "Acknowledge reviewed changes",
    );
    if (!count) $('#form button[type="submit"]').hidden = true;
  } catch (err) {
    $("#notice").textContent = err.message;
  }
}
$("#home").onclick = () => dashboard();
$("#identity-label").onclick = accountSettingsPreview;
// Carry over settings saved before the rename from Waypoint to Hoku.
for (const key of ["theme", "demo-names"])
  try {
    const old = localStorage.getItem("waypoint-" + key);
    if (old !== null && localStorage.getItem("hoku-" + key) === null)
      localStorage.setItem("hoku-" + key, old);
    localStorage.removeItem("waypoint-" + key);
  } catch {}
if (localStorage.getItem("hoku-theme") === "light")
  document.body.classList.add("light");
// Reopen the screen that was showing before a reload, if there is one.
(async () => {
  let route = history.state?.hoku ? history.state : null;
  try {
    route ||= JSON.parse(localStorage.getItem("hoku-last-view") || "null");
  } catch {}
  if (route?.hoku && ["trip", "book"].includes(route.view)) {
    demoSession = await api("/api/session");
    if (demoSession.user) {
      showIdentity();
      return restoreView(route);
    }
  }
  return dashboard();
})().catch((e) => ($("#notice").textContent = e.message));
