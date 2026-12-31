// Dashboard for the portfolio. No dependencies.
// Local Save updates the workspace and publishes through GitHub.

const $ = (sel, root = document) => root.querySelector(sel);

// h("div", {class: "x", onclick: fn}, child, "text") — text is always set as text, never as HTML
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value == null) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key in el && key !== "list") el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child != null && child !== false) el.append(child);
  }
  return el;
}

const view = $("#view");
const editor = $("#editor");
const picker = $("#picker");
const statusEl = $("#status");
const saveBtn = $("#save");
const reloadBtn = $("#reload");

let S = null;            // what the server sent: user, repo, sha, live
let catalog = null;      // { series, works }
let site = null;         // content/site.json
let saved = "";          // snapshot of the content as last saved
let loadedSha = "";      // commit the existing thumbnails are read from
let files = {};          // repo path -> base64 JPEG, waiting to be saved
const previews = {};     // repo path -> blob: URL for images added in this session
let tab = "works";
let seriesFilter = "";
let shopFilter = "all";
let printFilter = "all";
let busy = false;
let note = "";
let noteBad = false;
let pickTarget = null;

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "dashboard" },
    body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  if (response.status === 401) { location.href = "/"; throw new Error("signed out"); }
  const data = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error((data && data.error) || "Something went wrong");
    error.status = response.status;
    throw error;
  }
  return data;
}

/* ---------- state ---------- */

// Keep independent sale state in the editor. Preserve the existing print-only
// file format when there is no original price or status to retain.
function storedWork(work) {
  if (!work.printListing || work.forSale || work.sold || work.price != null) return work;
  const { printListing, ...painting } = work;
  return { ...painting, ...printListing, forSale: true, isPrint: true };
}

function content() {
  return {
    catalog: { series: catalog.series, covers: catalog.covers, works: catalog.works.map(storedWork),
      shopOrder: catalog.shopOrder },
    site: {
      homeStatement: site.homeStatement, statement: site.statement,
      bio: site.bio, features: site.features, contact: site.contact, shop: site.shop,
      featured: site.featured, hero: site.hero.work, journal: site.journal,
      portrait: site.portrait, homePortrait: site.homePortrait,
    },
  };
}
const dirty = () => JSON.stringify(content()) !== saved || Object.keys(files).length > 0;

function refresh() {
  const changed = dirty();
  saveBtn.disabled = busy || (!changed && !S.pending);
  saveBtn.textContent = S.pending ? "Retry publish" : "Save";
  statusEl.classList.toggle("is-bad", noteBad);
  if (note) statusEl.textContent = note;
  else if (busy) statusEl.textContent = "Saving…";
  else if (changed) statusEl.textContent = "Unsaved";
  else if (S.pending) statusEl.textContent = "Saved locally · Publish pending";
  else if (S.live && S.live === (S.revision || S.sha)) statusEl.textContent = "Live";
  else statusEl.textContent = S.live ? "Publishing…" : "Checking live site…";
}
function say(message, bad = false) { note = message; noteBad = bad; refresh(); }
function touched() { note = ""; noteBad = false; refresh(); }

async function load() {
  const state = await api("/api/state");
  if (location.origin === "http://127.0.0.1:8000" && !state.publish) {
    throw new Error("Restart the local admin server to load your workspace.");
  }
  S = state;
  saveBtn.title = S.local ? "Save locally and publish to jakemerioles.com" : "Publish to jakemerioles.com";
  catalog = S.catalog;
  catalog.covers ??= {};
  for (const work of catalog.works) {
    if (!work.isPrint) continue;
    if (work.forSale) work.printListing = { price: work.price, sold: work.sold };
    delete work.isPrint;
    Object.assign(work, { forSale: false, price: null, sold: false });
  }
  site = S.site;
  site.homePortrait ??= { ...site.portrait };
  site.homeStatement ??= site.statement;
  loadedSha = S.sha;
  files = {};
  saved = JSON.stringify(content());
  if (!catalog.series.includes(seriesFilter)) seriesFilter = "";
  reloadBtn.hidden = true;
  note = "";
  noteBad = false;
  refresh();
  render();
}

async function save() {
  if (busy) return;
  busy = true;
  view.inert = true;
  $("#tabs").inert = true;
  reloadBtn.disabled = $("#logout").disabled = true;
  say("");
  try {
    const result = await api("/api/save", { base: S.sha, publish: !!S.local, ...content(), files });
    Object.assign(S, result);
    files = {};
    saved = JSON.stringify(content());
    if (result.warning) say(result.warning, true);
  } catch (error) {
    if (error.status === 409) {
      reloadBtn.hidden = false;
      say("Changed elsewhere", true);
    } else {
      say(error.message, true);
    }
  } finally {
    busy = false;
    view.inert = false;
    $("#tabs").inert = false;
    reloadBtn.disabled = $("#logout").disabled = false;
    refresh();
  }
}

// while a save is on its way to the live site, keep checking
setInterval(async () => {
  if (!S || busy || S.pending || document.hidden || S.live === (S.revision || S.sha)) return;
  try {
    const now = await api("/api/live");
    S.live = now.live;
    if (!S.local && now.sha !== S.sha && !dirty()) return load();
    refresh();
  } catch { /* try again next time */ }
}, 20000);

/* ---------- images ---------- */

const WORKS = "src/assets/img/works/";
const JOURNAL = "src/assets/img/journal/";
const PORTRAIT = "src/assets/img/";
const small = (name) => name.replace(".jpg", "-sm.jpg");
const src = (path) => previews[path] || (S.local ? "/api/image/" + path :
  `https://raw.githubusercontent.com/${S.repo}/${loadedSha}/${path}`);

async function shrink(file, longest, quality) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, longest / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", quality));
  return { blob, width: canvas.width, height: canvas.height };
}

function base64(blob) {
  return new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(reader.result.split(",")[1]);
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function stage(path, blob) {
  files[path] = await base64(blob);
  previews[path] = URL.createObjectURL(blob);
}

function slug(name) {
  return name.toLowerCase().replace(/\.[^.]+$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "untitled";
}
function unique(base, taken) {
  let name = base.endsWith("-sm") ? base + "-1" : base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

async function workImage(file, name) {
  const large = await shrink(file, 1800, 0.88);
  const thumb = await shrink(file, 800, 0.82);
  await stage(WORKS + name, large.blob);
  await stage(WORKS + small(name), thumb.blob);
  return { image: name, width: large.width, height: large.height };
}

async function addImages(list, prepare, insert) {
  const added = [], failed = [];
  for (const file of list) {
    if (!file.type.startsWith("image/")) continue;
    try {
      const item = await prepare(file);
      insert(item);
      added.push(item);
    } catch {
      failed.push(file.name);
    }
  }
  if (added.length) touched();
  if (failed.length) say("Couldn’t read " + failed.join(", "), true);
  render();
  return added;
}

async function addWorks(list) {
  const series = seriesFilter || catalog.series[0];
  const medium = catalog.works.find(w => w.series === series)?.medium || "";
  const ids = new Set(catalog.works.map(w => w.id));
  const added = await addImages(list, async file => {
    const id = unique(slug(file.name), ids);
    ids.add(id);
    const picture = await workImage(file, `${id}-${Date.now().toString(36)}.jpg`);
    return { id, title: "", series, year: new Date().getFullYear(), medium,
      size: "", forSale: false, sold: false, price: null, ...picture };
  }, work => catalog.works.unshift(work));
  if (added.length === 1 && tab === "works") editWork(added[0]);
}

function addJournal(list) {
  const names = new Set(site.journal.map(j => j.image.replace(".jpg", "")));
  return addImages(list, async file => {
    const { blob, width, height } = await shrink(file, 1300, 0.86);
    const name = unique(slug(file.name), names);
    names.add(name);
    const image = name + ".jpg";
    await stage(JOURNAL + image, blob);
    return { image, caption: "", width, height };
  }, item => site.journal.unshift(item));
}

function pick(target, multiple) {
  pickTarget = target;
  picker.multiple = multiple;
  picker.value = "";
  picker.click();
}
picker.addEventListener("change", () => {
  const list = [...picker.files];
  if (list.length && pickTarget) pickTarget(list);
});

// drop pictures anywhere on the Works or Photodump tab
let dragDepth = 0;
const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes("Files");
addEventListener("dragenter", (event) => { if (hasFiles(event)) { dragDepth++; document.body.classList.add("is-dropping"); } });
addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("is-dropping"); } });
addEventListener("dragover", (event) => { if (hasFiles(event)) event.preventDefault(); });
addEventListener("drop", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("is-dropping");
  if (editor.open || busy) return;
  const list = [...event.dataTransfer.files];
  if (tab === "works") addWorks(list);
  if (tab === "shop") say("Upload paintings in Works first, then choose them from the gallery.", true);
  if (tab === "photodump") addJournal(list);
});

/* ---------- form pieces ---------- */

function filters(options, current, select) {
  return options.map(([key, label]) => h("button", {
    class: key === current ? "is-active" : "",
    "aria-pressed": String(key === current),
    onclick: () => select(key),
  }, label));
}

function field(label, input, wide) {
  return h("label", { class: "field" + (wide ? " wide" : "") }, label, input);
}
function textInput(object, key, props = {}) {
  const multiline = props.rows != null;
  return h(multiline ? "textarea" : "input", {
    type: multiline ? null : "text", value: object[key] ?? "", ...props,
    oninput: (event) => { object[key] = event.target.value; touched(); },
  });
}
function check(label, checked, onchange) {
  return h("label", {}, h("input", { type: "checkbox", checked, onchange: (event) => onchange(event.target.checked) }), label);
}
function move(list, item, step, sameGroup) {
  const from = list.indexOf(item);
  let to = from + step;
  while (to >= 0 && to < list.length && !sameGroup(list[to])) to += step;
  if (to < 0 || to >= list.length) return;
  [list[from], list[to]] = [list[to], list[from]];
  touched();
}
function show(...children) {
  editor.replaceChildren(...children);
  editor.returnValue = "";
  if (!editor.open) editor.showModal();
}
editor.addEventListener("close", () => {
  if (editor.returnValue !== "keep-selection") render();
});
editor.addEventListener("click", (event) => { if (event.target === editor) editor.close(); });

/* ---------- works ---------- */

function marks(work, firstInSeries) {
  const bits = [];
  const cover = catalog.covers[work.series];
  if (cover === work.id) bits.push("Cover");
  else if (!cover && firstInSeries) bits.push("Auto cover");
  if (site.hero.work === work.id) bits.push("Splash");
  if (site.featured.includes(work.id)) bits.push("Featured");
  if (work.sold) bits.push("Sold");
  else if (work.forSale) {
    bits.push("Original");
    if (work.price) bits.push(`$${work.price.toLocaleString()}`);
  }
  if (work.printListing) bits.push(work.printListing.sold ? "Print sold" : "Print");
  return bits.join(" · ");
}

function reorder(moving, target, after = false) {
  if (!target || moving.has(target) || !moving.size) return;
  const group = catalog.works.filter(w => w.series === target.series);
  const batch = group.filter(w => moving.has(w));
  if (batch.length !== moving.size) return;
  const rest = group.filter(w => !moving.has(w));
  rest.splice(rest.indexOf(target) + Number(after), 0, ...batch);
  let i = 0;
  catalog.works = catalog.works.map(w => w.series === target.series ? rest[i++] : w);
  touched();
  renderWorks();
}

function startDrag(event, work, selection, drop = reorder) {
  if (!event.isPrimary || event.button !== 0 || busy) return;
  if (selection.size && !selection.has(work)) return;
  if ([...selection].some(item => item.series !== work.series)) return;
  if (event.pointerType !== "mouse" && !event.target.closest(".grip")) return;
  const card = event.currentTarget;
  const moving = selection.has(work) ? new Set(selection) : new Set([work]);
  const sources = moving.size === 1 ? [card] :
    [...view.querySelectorAll(".work-item:has(input:checked) .card")];
  card.setPointerCapture(event.pointerId);
  let active = false, target, frame, x, y, after;
  function markDrop(x, y) {
    const next = document.elementFromPoint(x, y)?.closest(".work-item")?.querySelector(".card");
    if (target !== next) target?.classList.remove("drop-before", "drop-after");
    target = next;
    if (!target || sources.includes(target) || target.dataset.series !== card.dataset.series) return;
    const bounds = target.getBoundingClientRect();
    after = x > bounds.left + bounds.width / 2;
    target.classList.toggle("drop-before", !after);
    target.classList.toggle("drop-after", after);
    return target.dataset.painting;
  }
  function track() {
    const top = $(".bar").getBoundingClientRect().bottom;
    const speed = y < top + 45 ? -14 : y > innerHeight - 45 ? 14 : 0;
    if (speed) window.scrollBy(0, speed);
    markDrop(x, y);
    frame = requestAnimationFrame(track);
  }
  card.onpointermove = e => {
    x = e.clientX;
    y = e.clientY;
    if (active || Math.hypot(x - event.clientX, y - event.clientY) < 6) return;
    active = true;
    sources.forEach(source => source.classList.add("dragging"));
    track();
  };
  card.onlostpointercapture = card.onpointercancel = card.onpointerup = e => {
    card.onlostpointercapture = card.onpointercancel = card.onpointerup = card.onpointermove = null;
    if (!active) return;
    cancelAnimationFrame(frame);
    const destination = e.type === "pointerup" && markDrop(e.clientX, e.clientY);
    sources.forEach(source => source.classList.remove("dragging"));
    target?.classList.remove("drop-before", "drop-after");
    const block = click => click.stopImmediatePropagation();
    card.addEventListener("click", block, {capture: true, once: true});
    setTimeout(() => card.removeEventListener("click", block, true), 0);
    if (destination) drop(moving, catalog.works.find(w => w.id === destination), after);
  };
}

function renderWorks() {
  const shown = catalog.works.filter(w => w.series && (!seriesFilter || w.series === seriesFilter));
  const selected = new Set();
  const boxes = new Map();
  let anchor;
  const hint = h("span", { "aria-live": "polite" });
  const sell = h("button", { class: "primary", onclick: () => chooseShopImages(selected) }, "List for sale");
  const clear = h("button", { onclick: () => {
    selected.clear();
    anchor = null;
    syncSelection();
  } }, "Clear selection");
  const actions = h("div", { class: "selection-bar row" }, hint, clear, sell);
  function syncSelection() {
    const first = selected.values().next().value;
    actions.hidden = !first;
    const mixed = [...selected].some(work => work.series !== first.series);
    hint.textContent = selected.size + " selected" + (mixed ? " across series" : "");
    for (const [work, box] of boxes) {
      box.checked = selected.has(work);
    }
  }
  function toggle(work, range) {
    if (range && anchor) {
      const a = shown.indexOf(anchor), b = shown.indexOf(work);
      for (const w of shown.slice(Math.min(a, b), Math.max(a, b) + 1)) selected.add(w);
    } else {
      if (selected.has(work)) selected.delete(work);
      else selected.add(work);
      anchor = selected.size ? work : null;
    }
    syncSelection();
  }
  const seen = new Set();
  function workCard(work, index) {
    const firstInSeries = !seen.has(work.series);
    seen.add(work.series);
    const label = work.title || work.series + " painting " + (index + 1);
    const box = h("input", { type: "checkbox", "aria-label": "Select " + label,
      onclick: e => toggle(work, e.shiftKey) });
    boxes.set(work, box);
    return h("div", { class: "work-item" }, box,
      h("button", { class: "card", "data-painting": work.id, "data-series": work.series,
        "aria-label": label, onpointerdown: e => startDrag(e, work, selected),
        onclick: e => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || selected.size) toggle(work, e.shiftKey);
          else editWork(work);
        } },
        h("span", { class: "grip", "aria-hidden": "true" }, "⠿"),
        h("img", { src: src(WORKS + small(work.image)), alt: "", loading: "lazy", ondragstart: e => e.preventDefault() }),
        h("span", { class: "name" }, work.title),
        h("span", { class: "marks" }, marks(work, firstInSeries))));
  }
  const series = [["", "All"], ...catalog.series.map(name => [name, name])];
  const empty = seriesFilter && !shown.length;
  view.replaceChildren(
    h("div", { class: "chips" },
      filters(series, seriesFilter, value => { seriesFilter = value; renderWorks(); }),
      h("button", { onclick: addSeries }, "+ Add series"),
      empty && catalog.series.length > 1 && h("button", { class: "danger", onclick: removeSeries }, "Remove series"),
    ),
    h("p", { class: "sort-tip" }, "Select paintings to list for sale or drag them within one series. Use All to select across series."),
    h("div", { class: "grid" },
      h("button", { class: "card add", "aria-label": "Add paintings", onclick: () => pick(addWorks, true) }, "+"),
      shown.map(workCard),
    ),
    actions,
  );
  syncSelection();
}

function addSeries() {
  const name = (prompt("Series name") || "").trim();
  if (!name) return;
  if (!/^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$/.test(name)) return say("Use letters, numbers, spaces and hyphens", true);
  if (catalog.series.some((s) => s.toLowerCase() === name.toLowerCase())) return;
  catalog.series.push(name);
  seriesFilter = name;
  touched();
  render();
}
function removeSeries() {
  catalog.series = catalog.series.filter((s) => s !== seriesFilter);
  seriesFilter = "";
  touched();
  render();
}

function chooseShopImages(batch) {
  const selected = new Set(batch);
  const choices = catalog.works.filter(w => catalog.series.includes(w.series) && (!batch || batch.has(w)));
  const grid = h("div", { class: "grid" });
  const search = h("input", { type: "text", placeholder: "Search by title or series",
    "aria-label": "Search gallery", oninput: filter });
  const price = h("input", { type: "number", min: 1, max: 10000000, step: 1,
    placeholder: "Keep existing prices", inputMode: "numeric" });
  const type = h("select", { onchange: () => { if (!batch) { selected.clear(); filter(); } update(); } },
    h("option", { value: "originals" }, "Originals"),
    h("option", { value: "prints", selected: batch
      ? [...batch].every(w => w.printListing && !w.forSale) : shopFilter === "prints" }, "Prints"));
  const notice = h("div", { class: "sort-tip", "aria-live": "polite" });
  const add = h("button", { class: "primary", onclick: () => {
    if (!selected.size || !price.reportValidity()) return;
    const prints = type.value === "prints";
    const sold = [...selected].filter(w => (prints ? w.printListing : w)?.sold).length;
    if (sold && !confirm(`Mark ${sold} sold painting(s) available again and list the selection?`)) return;
    for (const work of selected) {
      if (!prints) work.forSale = true;
      const listing = prints ? (work.printListing ??= { price: null }) : work;
      listing.sold = false;
      if (price.value) listing.price = price.valueAsNumber;
    }
    if (shopFilter !== "all") shopFilter = type.value;
    printFilter = "all";
    touched();
    editor.close("listed");
  } });
  function update() {
    const prints = type.value === "prints";
    const both = [...selected].some(w => prints ? w.forSale : w.printListing);
    const paused = site.shop?.[type.value]?.enabled === false;
    add.disabled = !selected.size;
    add.textContent = "List as " + (prints ? "Prints" : "Originals") + " (" + selected.size + ")";
    notice.textContent = [
      both ? "Listings in the other section will stay available at their own prices." : "",
      paused ? "This section is paused. Listings will appear when you reopen it." : "",
      "Use Save to publish.",
    ].filter(Boolean).join(" ");
  }
  function filter() {
    const query = search.value.trim().toLowerCase();
    const matches = choices.filter(w => (w.title + " " + w.series).toLowerCase().includes(query));
    grid.replaceChildren(...matches.map(work => {
      const listed = !batch && (type.value === "prints" ? !!work.printListing : work.forSale);
      const box = h("input", { type: "checkbox", checked: listed || selected.has(work),
        disabled: listed, onchange: () => {
          if (box.checked) selected.add(work);
          else selected.delete(work);
          update();
        } });
      const status = [work.forSale && "Original", work.printListing && "Print"].filter(Boolean).join(" + ") || work.series;
      return h("label", { class: "card shop-choice" }, box,
        h("img", { src: src(WORKS + small(work.image)), alt: "", loading: "lazy" }),
        h("span", { class: "name" }, work.title), h("span", { class: "marks" }, status));
    }));
    if (!matches.length) grid.append("No matching works.");
    grid.scrollTop = 0;
  }
  filter();
  update();
  show(h("div", { class: "shop-picker" },
    h("strong", {}, batch ? "List selected paintings" : "Choose paintings from the gallery"), !batch && search,
    h("div", { class: "fields" }, field("List as", type), field("Price each (USD, optional)", price)),
    grid, notice, h("div", { class: "row" },
      h("button", { onclick: () => editor.close() }, "Cancel"),
      h("span", { class: "spacer" }), add)));
  if (batch) {
    editor.returnValue = "keep-selection";
    type.focus();
  } else search.focus();
}

let shopPanel = "listings";
const shopPanels = {
  listings: "Listings", originals: "Originals", prints: "Prints", commissions: "Commissions",
  shared: "Payment & shipping", terms: "Terms", labels: "Headings & buttons",
};

function shopSettings() {
  const menu = h("select", { onchange: () => {
    shopPanel = menu.value;
    renderShop();
  } }, Object.entries(shopPanels)
    .filter(([key]) => key === "listings" || site.shop[key])
    .map(([key, label]) => h("option", { value: key, selected: key === shopPanel }, label)));
  return h("div", { class: "shop-settings" },
    h("label", {}, "Edit shop", menu),
    h("div", { class: "checks" }, "Accepting orders",
      ["originals", "prints", "commissions"].map(key =>
        check(shopPanels[key], site.shop[key].enabled, enabled => {
          site.shop[key].enabled = enabled;
          touched();
          if (shopPanel === "listings") renderShop();
        }))));
}

function slotEditor(section, availability) {
  const list = h("div", { class: "slot-list" });
  const slots = section.Slots.split("\n").filter(Boolean);
  function update() {
    section.Slots = slots.join("\n");
    const count = slots.filter(line => /:\s*open$/i.test(line)).length;
    // Keep custom availability messages intact.
    section.Availability = section.Availability.replace(/^\d+ slots? open\b/i,
      count + (count === 1 ? " slot open" : " slots open"));
    availability.value = section.Availability;
    touched();
  }
  function draw() {
    list.replaceChildren(...slots.map((line, index) => {
      const name = h("input", { type: "text", value: line, "aria-label": "Slot " + (index + 1),
        oninput: () => { slots[index] = name.value; update(); sync(); } });
      const state = h("select", { "aria-label": "Status for slot " + (index + 1), onchange: () => {
        const label = name.value.replace(/:\s*(open|taken)$/i, "").trim() || "Slot " + (index + 1);
        slots[index] = name.value = label + ": " + state.value;
        update();
      } }, h("option", {}, "Open"), h("option", {}, "Taken"),
        h("option", { disabled: true }, "Custom"));
      function sync() {
        state.value = /:\s*open$/i.test(name.value) ? "Open" : /:\s*taken$/i.test(name.value) ? "Taken" : "Custom";
      }
      sync();
      return h("div", { class: "slot-row" }, name, state,
        h("button", { onclick: () => { slots.splice(index, 1); update(); draw(); } }, "Remove"));
    }));
  }
  draw();
  return h("div", { class: "wide" }, "Commission slots", list,
    h("button", { onclick: () => {
      let n = 1;
      while (slots.some(line => line.startsWith("Slot " + n + ":"))) n++;
      slots.push("Slot " + n + ": Open");
      update();
      draw();
    } }, "+ Add slot"));
}

function shopInfo(key) {
  const section = site.shop[key];
  const hints = {
    originals: "Edit individual prices, sizes and sold status under Listings.",
    prints: "Enter one size and price per line. Clear the deal to hide it. Individual artwork prices are under Listings.",
    commissions: "Change each slot to Open or Taken. A message starting with “2 slots open” updates its count automatically.",
    shared: "Payment and delivery information appears in all three sections. Enter one item per line.",
    terms: "Edit the policies here. Change their titles under Headings & buttons.",
    labels: "These labels appear on the website. Changing a tab name keeps its existing link.",
  };
  const names = {
    "How to buy an original": "Instructions", "How to order prints": "Instructions",
    "How to commission a painting": "Instructions", Timing: "Before I Begin",
    Subjects: "What I Paint", Discount: "Deal (bold)", Prices: "Pricing",
  };
  const fields = [];
  for (const [name, value] of Object.entries(section)) {
    if (name === "enabled" || name === "Slots" || name === "Paused message") continue;
    if (key === "labels") {
      fields.push(field(name, textInput(section, name, { maxLength: 160 })));
      continue;
    }
    const label = names[name] || name;
    const lines = value.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 54)), 0);
    const input = textInput(section, name, { maxLength: 3000, rows: Math.min(12, Math.max(3, lines)) });
    if (label === "Instructions") fields.unshift(field(label, input, true));
    else fields.push(field(label, input, name === "Subjects"));
    if (name === "Availability") fields.push(slotEditor(section, input));
  }
  if ("Paused message" in section) {
    fields.push(field("Paused message", textInput(section, "Paused message", { rows: 3, maxLength: 3000 }), true));
  }
  return h("section", { class: "shop-info" }, h("h2", {}, shopPanels[key]),
    h("p", { class: "sort-tip" }, hints[key]), h("div", { class: "fields" }, fields));
}

function shopListings() {
  const rank = new Map(catalog.shopOrder?.map((id, i) => [id, i]));
  const position = work => rank.get(work.id) ?? rank.size;
  return catalog.works.filter(w => (w.forSale || w.printListing) && catalog.series.includes(w.series))
    .sort((a, b) => position(a) - position(b));
}

function reorderShop(moving, target, after) {
  if (!target || moving.has(target)) return;
  const items = shopListings();
  const rest = items.filter(w => !moving.has(w));
  const index = rest.indexOf(target);
  if (index < 0) return;
  rest.splice(index + Number(after), 0, ...items.filter(w => moving.has(w)));
  if (rest.every((item, i) => item === items[i])) return;
  catalog.shopOrder = rest.map(w => w.id);
  touched();
  renderShop();
}

function renderShop() {
  if (site.shop && shopPanel !== "listings" && site.shop[shopPanel]) {
    view.replaceChildren(shopSettings(), shopInfo(shopPanel));
    return;
  }
  const items = shopListings();
  const shown = items.filter(w => {
    if (shopFilter === "all") return true;
    if (shopFilter === "originals") return w.forSale;
    const digital = w.series === "Digital Paintings" || /digital/i.test(w.medium);
    return w.printListing && (printFilter === "all" || digital === (printFilter === "digital"));
  });
  const labels = site.shop?.labels || {};
  const categories = [["all", "All prints"], ["oil", labels["Oil Paintings"] || "Oil Paintings"],
    ["digital", labels["Digital Work"] || "Digital Work"]];
  const types = [["all", "All"], ["originals", "Originals"], ["prints", "Prints"]];
  view.replaceChildren(
    site.shop ? shopSettings() : "",
    h("div", { class: "chips shop-tools" },
      filters(types, shopFilter, key => { shopFilter = key; renderShop(); }),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", onclick: () => chooseShopImages() }, "Choose from gallery")),
    shopFilter === "prints" ? h("div", { class: "chips" },
      filters(categories, printFilter, key => { printFilter = key; renderShop(); })) : "",
    shown.length > 1 ? h("p", { class: "sort-tip" },
      "Drag paintings to reorder the shop, then Save. On touchscreens, drag the grip. Gallery order stays the same.") : "",
    shown.length ? h("div", { class: "grid" }, shown.map((work, index) => {
      const listings = [];
      function line(label, key, listing) {
        const paused = site.shop?.[key]?.enabled === false;
        const status = listing.sold ? "Sold" : paused ? "Paused" : "Available";
        const amount = listing.price ? " · $" + listing.price.toLocaleString("en-US") : "";
        listings.push(h("span", { class: "marks" }, label + " · " + status + amount));
      }
      if (work.forSale && shopFilter !== "prints") line("Original", "originals", work);
      if (work.printListing && shopFilter !== "originals") line("Print", "prints", work.printListing);
      return h("div", { class: "work-item" }, h("button", {
        class: "card", "data-painting": work.id,
        onpointerdown: event => startDrag(event, work, new Set(), reorderShop),
        onclick: () => editWork(work, true),
        "aria-keyshortcuts": "Alt+ArrowLeft Alt+ArrowRight",
        onkeydown: event => {
          if (!event.altKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          const later = event.key === "ArrowRight";
          reorderShop(new Set([work]), shown[index + (later ? 1 : -1)], later);
          view.querySelector(`[data-painting="${CSS.escape(work.id)}"]`)?.focus();
        },
      },
        h("span", { class: "grip", "aria-hidden": "true" }, "⠿"),
        h("img", { src: src(WORKS + small(work.image)), alt: "", loading: "lazy", ondragstart: e => e.preventDefault() }),
        h("span", { class: "name" }, work.title),
        listings));
    })) : h("p", { class: "empty" }, "No listings here yet. Choose paintings from the gallery."),
  );
}

const paintingSizes = ['8" x 10"', '11" x 14"', '12" x 16"', '16" x 20"'];

function sizeField(work) {
  const isCustom = !!work.size && !paintingSizes.includes(work.size);
  const custom = textInput(work, "size", {
    value: isCustom ? work.size : "", maxLength: 40, hidden: !isCustom,
    "aria-label": "Custom size", placeholder: "Enter dimensions",
  });
  const menu = h("select", { onchange: () => {
    custom.hidden = menu.value !== "custom";
    work.size = (custom.hidden ? menu.value : custom.value) || null;
    if (!custom.hidden) custom.focus();
    touched();
  } },
    h("option", { value: "" }, "No size"),
    paintingSizes.map(size => h("option", { value: size }, size)),
    h("option", { value: "custom" }, "Custom size…"));
  menu.value = isCustom ? "custom" : work.size || "";
  return h("div", {}, field("Size", menu), custom);
}

function editWork(work, shop = false) {
  const isSplash = site.hero.work === work.id;
  const again = () => editWork(work, shop);
  editor.scrollTop = 0;
  function priceInput(listing) {
    return h("input", {
      type: "number", min: 0, max: 10000000, step: 1, inputMode: "numeric", value: listing.price ?? "",
      oninput: e => {
        if (!e.target.validity.valid) return;
        listing.price = e.target.value === "" ? null : e.target.valueAsNumber;
        touched();
      },
    });
  }
  const price = priceInput(work);
  const printPrice = work.printListing && priceInput(work.printListing);
  const year = h("input", {
    type: "number", min: "1900", max: "2100", step: "1", inputMode: "numeric", value: work.year ?? "",
    oninput: (event) => {
      if (!event.target.value) { work.year = null; touched(); return; }
      const n = parseInt(event.target.value, 10);
      if (n >= 1900 && n <= 2100) { work.year = n; touched(); }
    },
  });
  const isCover = catalog.covers[work.series] === work.id;
  const series = h("select", { onchange: (event) => {
    if (isCover) delete catalog.covers[work.series];
    work.series = event.target.value;
    touched();
    again();
  } },
    catalog.series.map((name) => h("option", { value: name, selected: name === work.series }, name)));
  const inSeries = (other) => other.series === work.series;

  show(
    shop && h("div", { class: "listing-heading" }, "Gallery · " + work.series + " · Edits apply to both"),
    h("img", { src: src(WORKS + small(work.image)), alt: "" }),
    h("div", { class: "fields" },
      field("Title", textInput(work, "title", { maxLength: 120, placeholder: "Add a title" }), true),
      !shop && field("Series", series),
      field("Year", year),
      field("Medium", textInput(work, "medium", { maxLength: 80 })),
      sizeField(work),
      field("Original price (USD)", price),
      printPrice && field("Print price (optional)", printPrice),
    ),
    h("div", { class: "checks" },
      check("List original", work.forSale, on => { work.forSale = on; touched(); }),
      check("Original sold", work.sold, on => { work.sold = on; touched(); }),
      check("List print", !!work.printListing, on => {
        if (on) work.printListing = { price: null, sold: false };
        else delete work.printListing;
        touched();
        again();
      }),
      work.printListing && check("Print sold", work.printListing.sold, on => {
        work.printListing.sold = on;
        touched();
      }),
      !shop && check("Featured", site.featured.includes(work.id), (on) => {
        site.featured = site.featured.filter((id) => id !== work.id);
        if (on) site.featured.push(work.id);
        touched();
      }),
      !shop && check("Splash", isSplash, (on) => {
        if (on) site.hero = { ...site.hero, work: work.id };
        touched();
        again();
      }),
    ),
    h("div", { class: "row" },
      !shop && h("button", { onclick: () => {
        if (isCover) delete catalog.covers[work.series];
        else catalog.covers[work.series] = work.id;
        touched();
        again();
      } }, isCover ? "Use first painting as cover" : "Set as series cover"),
      !shop && h("button", { onclick: () => {
        reorder(new Set([work]), catalog.works.find(inSeries));
        editor.close();
      } }, "Move to top"),
      !shop && h("button", { "aria-label": "Move earlier", onclick: () => move(catalog.works, work, -1, inSeries) }, "←"),
      !shop && h("button", { "aria-label": "Move later", onclick: () => move(catalog.works, work, 1, inSeries) }, "→"),
      !shop && h("button", { onclick: () => pick(async ([file]) => {
        try {
          Object.assign(work, await workImage(file, `${work.id}-${Date.now().toString(36)}0.jpg`));
          touched();
        } catch { say("Couldn't read that image", true); }
        again();
      }, false) }, "Replace image"),
      h("button", { class: "danger", disabled: !shop && isSplash, onclick: () => {
        if (shop) {
          if (shopFilter !== "prints") work.forSale = false;
          if (shopFilter !== "originals") delete work.printListing;
          touched();
          editor.close();
          return;
        }
        if (isCover) delete catalog.covers[work.series];
        catalog.works = catalog.works.filter((w) => w !== work);
        if (catalog.shopOrder) catalog.shopOrder = catalog.shopOrder.filter(id => id !== work.id);
        site.featured = site.featured.filter((id) => id !== work.id);
        touched();
        editor.close();
      } }, shop ? (shopFilter === "all" ? "Remove from shop" : shopFilter === "prints" ? "Remove print" : "Remove original") : "Delete"),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", onclick: () => {
        if (price.reportValidity() && (!printPrice || printPrice.reportValidity())) editor.close();
      } }, "Done"),
    ),
  );
}

/* ---------- photodump ---------- */

function renderPhotodump() {
  view.replaceChildren(h("div", { class: "grid" },
    h("button", { class: "card add", "aria-label": "Add photos", onclick: () => pick(addJournal, true) }, "+"),
    site.journal.map((item, i) => h("button", { class: "card", "aria-label": item.caption || "Photo " + (i + 1), onclick: () => editPhoto(item) },
      h("img", { src: src(JOURNAL + item.image), alt: "", loading: "lazy" }),
      h("span", { class: "name" }, item.caption),
    )),
  ));
}

function editPhoto(item) {
  show(
    h("img", { src: src(JOURNAL + item.image), alt: "" }),
    field("Caption", textInput(item, "caption", { maxLength: 300 })),
    h("div", { class: "row top" },
      h("button", { "aria-label": "Move earlier", onclick: () => move(site.journal, item, -1, () => true) }, "←"),
      h("button", { "aria-label": "Move later", onclick: () => move(site.journal, item, 1, () => true) }, "→"),
      h("button", { class: "danger", onclick: () => {
        site.journal = site.journal.filter((j) => j !== item);
        touched();
        editor.close();
      } }, "Delete"),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", onclick: () => editor.close() }, "Done"),
    ),
  );
}

/* ---------- site text ---------- */

let sitePanel = "home";

async function replacePortrait(key, [file]) {
  const old = PORTRAIT + site[key].image;
  await addImages([file], async photo => {
    const { blob } = await shrink(photo, 1600, 0.9);
    const image = "artist-profile-" + key[0] + Date.now().toString(36) + ".jpg";
    await stage(PORTRAIT + image, blob);
    return { image, position: "50% 50%", alt: site.name };
  }, portrait => {
    if (previews[old]) URL.revokeObjectURL(previews[old]);
    delete previews[old];
    delete files[old];
    site[key] = portrait;
  });
}

function portraitEditor() {
  const home = sitePanel === "home";
  const key = home ? "homePortrait" : "portrait";
  const photo = site[key];
  const preview = h("img", { src: src(PORTRAIT + photo.image), alt: photo.alt });
  preview.style.objectPosition = photo.position;
  const position = photo.position.split(" ");
  const slider = (label, axis) => field(label, h("input", {
    type: "range", min: 0, max: 100, value: parseInt(position[axis], 10),
    oninput: event => {
      position[axis] = event.target.value + "%";
      preview.style.objectPosition = photo.position = position.join(" ");
      touched();
    },
  }));
  return h("section", { class: "portrait-editor " + sitePanel }, preview,
    h("div", { class: "portrait-controls" },
      h("strong", {}, home ? "Homepage photo" : "About photo"),
      h("button", { onclick: () => pick(files => replacePortrait(key, files), false) }, "Change photo"),
      h("div", { class: "fields" }, slider("Horizontal position", 0), slider("Vertical position", 1)),
      field("Image description", textInput(photo, "alt", { maxLength: 250 }))));
}

function renderSite() {
  const sections = [["home", "Homepage"], ["about", "About"], ["features", "Features"], ["contact", "Contact"]];
  const nav = h("nav", { class: "chips", "aria-label": "Site content" },
    filters(sections, sitePanel, key => { sitePanel = key; renderSite(); }));
  const c = site.contact;
  const feature = (f) => h("div", { class: "feature" },
    textInput(f, "title", { placeholder: "Title", "aria-label": "Title" }),
    textInput(f, "where", { placeholder: "Where", "aria-label": "Where" }),
    textInput(f, "year", { placeholder: "Year", "aria-label": "Year" }),
    h("button", { class: "danger", "aria-label": "Remove", onclick: () => {
      site.features = site.features.filter((x) => x !== f);
      touched();
      render();
    } }, "×"),
    textInput(f, "url", { class: "url", type: "url", placeholder: "Link", "aria-label": "Link" }),
  );
  const panels = {
    home: () => field("Homepage statement", textInput(site, "homeStatement", { rows: 5, maxLength: 3000 })),
    about: () => [
      field("About statement", textInput(site, "statement", { rows: 9, maxLength: 3000 })),
      field("Greeting and bio", h("textarea", {
        rows: 4, value: site.bio.join("\n\n"),
        oninput: e => {
          site.bio = e.target.value.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
          touched();
        },
      })),
    ],
    features: () => [...site.features.map(feature),
      h("div", {}, h("button", { onclick: () => {
        site.features.push({ title: "", where: "", year: "", url: "" });
        touched();
        renderSite();
      } }, "+ Add feature"))],
    contact: () => h("div", { class: "fields" },
      field("Email", textInput(c, "email", { type: "email" })),
      field("Phone", textInput(c, "phone")),
      field("Instagram", textInput(c.instagram, "handle")),
      field("Instagram link", textInput(c.instagram, "url", { type: "url" })),
      field("LinkedIn", textInput(c.linkedin, "label")),
      field("LinkedIn link", textInput(c.linkedin, "url", { type: "url" })),
    ),
  };
  const showPortrait = sitePanel === "home" || sitePanel === "about";
  view.replaceChildren(h("div", { class: "form" }, nav, showPortrait && portraitEditor(), panels[sitePanel]()));
}

/* ---------- visitors ---------- */

let range = 30;
const SVG = "http://www.w3.org/2000/svg";
const svg = (tag, attrs) => {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
};
// the server sends each day as a UTC-midnight stamp for the viewer's own calendar day
const dayLabel = (seconds) => new Date(seconds * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

function chart(days) {
  const width = 900, height = 150, base = height - 1;
  const top = Math.max(1, ...days.map((d) => d.views));
  const slot = width / days.length;
  const bar = Math.max(2, Math.min(24, slot - 2));
  const readout = h("div", { class: "readout" });
  const root = svg("svg", { class: "chart", viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none", role: "img",
    "aria-label": `Views per day, last ${days.length} days` });
  root.append(svg("line", { x1: 0, x2: width, y1: base + 0.5, y2: base + 0.5 }));
  const bars = [];
  const select = (index) => {
    bars.forEach((b, i) => b.classList.toggle("is-on", i === index));
    const d = days[index];
    readout.replaceChildren(h("span", {}, dayLabel(d.day)), h("span", {}, `${plural(d.views, "view")} · ${plural(d.people, "visitor")}`));
  };
  days.forEach((d, i) => {
    const tall = d.views ? Math.max(2, (d.views / top) * (base - 6)) : 0;
    const x = i * slot + (slot - bar) / 2;
    const mark = svg("rect", { class: "bar", x, y: base - tall, width: bar, height: tall, rx: Math.min(3, bar / 2) });
    const hit = svg("rect", { class: "hit", x: i * slot, y: 0, width: slot, height });
    hit.addEventListener("pointerenter", () => select(i));
    hit.addEventListener("click", () => select(i));
    bars.push(mark);
    root.append(mark, hit);
  });
  select(days.length - 1);
  return [root, readout];
}

async function renderVisitors() {
  view.replaceChildren();
  let data;
  try {
    data = await api(`/api/visitors?days=${range}&tz=${-new Date().getTimezoneOffset()}`);
  } catch (error) {
    if (tab === "visitors") view.replaceChildren(h("p", { class: "empty" }, error.message));
    return;
  }
  if (tab !== "visitors") return;
  const when = (seconds) => new Date(seconds * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
  view.replaceChildren(...[
    h("div", { class: "chips" }, filters([7, 30, 90].map(n => [n, n + " days"]), range,
      n => { range = n; renderVisitors(); })),
    h("div", { class: "tiles" },
      h("div", { class: "tile" }, h("div", { class: "n" }, data.people.toLocaleString()), h("div", { class: "l" }, "Visitors")),
      h("div", { class: "tile" }, h("div", { class: "n" }, data.views.toLocaleString()), h("div", { class: "l" }, "Views")),
    ),
    chart(data.days),
    data.pages.length ? h("div", { class: "tablewrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Page"), h("th", { class: "num" }, "Views"), h("th", { class: "num" }, "Visitors"))),
      h("tbody", {}, data.pages.map((p) => h("tr", {},
        h("td", {}, p.path), h("td", { class: "num" }, p.views.toLocaleString()), h("td", { class: "num" }, p.people.toLocaleString())))),
    )) : null,
    data.recent.length ? h("div", { class: "tablewrap" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Time"), h("th", {}, "IP"), h("th", {}, "Country"), h("th", {}, "Page"), h("th", {}, "From"), h("th", {}, "Browser"))),
      h("tbody", {}, data.recent.map((r) => h("tr", {},
        h("td", {}, when(r.ts)), h("td", {}, r.ip), h("td", {}, r.country), h("td", {}, r.path),
        h("td", { class: "clip", title: r.ref }, host(r.ref)), h("td", { class: "clip", title: r.ua }, r.ua)))),
    )) : h("p", { class: "empty" }, "No visits yet"),
  ].flat().filter(Boolean));
}

/* ---------- shell ---------- */

const views = {
  works: renderWorks, shop: renderShop, photodump: renderPhotodump,
  site: renderSite, visitors: renderVisitors,
};

function render() {
  if (S) views[tab]();
}

$("#tabs").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-tab]");
  if (!button) return;
  tab = button.dataset.tab;
  for (const b of $("#tabs").children) b.setAttribute("aria-pressed", String(b === button));
  render();
});
saveBtn.addEventListener("click", save);
reloadBtn.addEventListener("click", () => load().catch((error) => say(error.message, true)));
$("#logout").addEventListener("click", async () => {
  if (dirty() && !confirm("Discard unsaved changes?")) return;
  saved = JSON.stringify(content());
  files = {};
  await api("/logout", {}).catch(() => {});
  location.href = "/";
});
addEventListener("beforeunload", (event) => { if (S && dirty()) event.preventDefault(); });

load().catch((error) => { statusEl.textContent = error.message; statusEl.classList.add("is-bad"); });
