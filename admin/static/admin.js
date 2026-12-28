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

function content() {
  return {
    catalog: { series: catalog.series, covers: catalog.covers, works: catalog.works },
    site: {
      homeStatement: site.homeStatement, statement: site.statement,
      bio: site.bio, features: site.features, contact: site.contact, shop: site.shop,
      featured: site.featured, hero: site.hero.work, journal: site.journal,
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
  site = S.site;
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

async function addWorks(list) {
  const added = [];
  const series = seriesFilter || catalog.series[0];
  for (const file of list) {
    if (!file.type.startsWith("image/")) continue;
    try {
      const base = slug(file.name);
      const id = unique(base, new Set(catalog.works.map(w => w.id)));
      const picture = await workImage(file, `${id}-${Date.now().toString(36)}.jpg`);
      const like = catalog.works.find(w => w.series === series);
      const work = {
        id, title: "", series, year: new Date().getFullYear(),
        medium: like?.medium || "", size: "", forSale: false, sold: false, price: null, ...picture,
      };
      catalog.works.unshift(work);
      added.push(work);
    } catch {
      say(`Couldn't read ${file.name}`, true);
    }
  }
  if (added.length) touched();
  render();
  if (added.length === 1) editWork(added[0]);
}

async function addJournal(list) {
  let any = false;
  for (const file of list) {
    if (!file.type.startsWith("image/")) continue;
    try {
      const picture = await shrink(file, 1300, 0.86);
      const name = unique(slug(file.name), new Set(site.journal.map((j) => j.image.replace(".jpg", "")))) + ".jpg";
      await stage(JOURNAL + name, picture.blob);
      site.journal.unshift({ image: name, caption: "", width: picture.width, height: picture.height });
      any = true;
    } catch {
      say(`Couldn't read ${file.name}`, true);
    }
  }
  if (any) touched();
  render();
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

function field(label, input, wide) {
  return h("label", { class: "field" + (wide ? " wide" : "") }, label, input);
}
function textInput(object, key, props = {}) {
  return h("input", {
    type: "text", value: object[key] ?? "", ...props,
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
  if (!editor.open) editor.showModal();
}
editor.addEventListener("close", render);
editor.addEventListener("click", (event) => { if (event.target === editor) editor.close(); });

/* ---------- works ---------- */

function marks(work) {
  const bits = [];
  const cover = catalog.covers[work.series];
  if (cover === work.id) bits.push("Cover");
  else if (!cover && catalog.works.find(w => w.series === work.series) === work) bits.push("Auto cover");
  if (site.hero.work === work.id) bits.push("Splash");
  if (site.featured.includes(work.id)) bits.push("Featured");
  if (work.sold) bits.push("Sold");
  else if (work.forSale) bits.push(work.price ? `$${work.price.toLocaleString()}` : "For sale");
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

function startDrag(event, work, selection) {
  if (!event.isPrimary || event.button !== 0 || busy) return;
  if (selection.size && !selection.has(work)) return;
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
    if (!target || sources.includes(target) || target.dataset.series !== work.series) return;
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
    if (destination) reorder(moving, catalog.works.find(w => w.id === destination), after);
  };
}

function renderWorks() {
  const shown = catalog.works.filter(w => w.series && (!seriesFilter || w.series === seriesFilter));
  const selected = new Set();
  const boxes = new Map();
  let anchor;
  const hint = h("span", { "aria-live": "polite" });
  const clear = h("button", { onclick: () => {
    selected.clear();
    anchor = null;
    syncSelection();
  } }, "Clear selection");
  function syncSelection() {
    const first = selected.values().next().value;
    clear.hidden = !first;
    hint.textContent = first
      ? selected.size + " selected in " + first.series + ". Drag a selected painting to the insertion line."
      : "Check paintings in one series to move them together. On touch screens, drag the grip.";
    for (const [work, box] of boxes) {
      box.checked = selected.has(work);
      box.disabled = !!first && work.series !== first.series;
    }
  }
  function toggle(work, range) {
    if (boxes.get(work).disabled) return;
    if (range && anchor && anchor.series === work.series) {
      const a = shown.indexOf(anchor), b = shown.indexOf(work);
      for (const w of shown.slice(Math.min(a, b), Math.max(a, b) + 1))
        if (w.series === work.series) selected.add(w);
    } else {
      if (selected.has(work)) selected.delete(work);
      else selected.add(work);
      anchor = selected.size ? work : null;
    }
    syncSelection();
  }
  function workCard(work, index) {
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
        h("span", { class: "marks" }, marks(work))));
  }
  const chip = (label, value) => h("button", {
    class: seriesFilter === value ? "is-active" : "", onclick: () => { seriesFilter = value; render(); },
  }, label);
  const empty = seriesFilter && !shown.length;
  view.replaceChildren(
    h("div", { class: "chips" },
      chip("All", ""),
      catalog.series.map((name) => chip(name, name)),
      h("button", { "aria-label": "Add series", onclick: addSeries }, "+"),
      empty && catalog.series.length > 1 && h("button", { class: "danger", onclick: removeSeries }, "Remove series"),
    ),
    h("div", { class: "sort-tip row" }, hint, clear),
    h("div", { class: "grid" },
      h("button", { class: "card add", "aria-label": "Add paintings", onclick: () => pick(addWorks, true) }, "+"),
      shown.map(workCard),
    ),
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

function chooseShopImages() {
  const selected = new Set();
  const grid = h("div", { class: "grid" });
  const search = h("input", { type: "text", placeholder: "Search by title or series",
    "aria-label": "Search gallery", oninput: filter });
  const price = h("input", { type: "number", min: 1, max: 10000000, step: 1,
    placeholder: "Keep existing prices", inputMode: "numeric" });
  const type = h("select", {},
    h("option", { value: "original" }, "Originals"),
    h("option", { value: "print", selected: shopFilter === "prints" }, "Prints"));
  const add = h("button", { class: "primary", disabled: true, onclick: () => {
    if (!price.reportValidity()) return;
    for (const work of selected) {
      work.forSale = true;
      work.isPrint = type.value === "print";
      if (price.value) work.price = price.valueAsNumber;
    }
    if (shopFilter !== "all") shopFilter = type.value === "print" ? "prints" : "originals";
    touched();
    editor.close();
  } }, "Add to shop (0)");
  function filter() {
    const query = search.value.trim().toLowerCase();
    const matches = catalog.works.filter(w => catalog.series.includes(w.series) &&
      (w.title + " " + w.series).toLowerCase().includes(query));
    grid.replaceChildren(...matches.map(work => {
      const box = h("input", { type: "checkbox", checked: work.forSale || selected.has(work),
        disabled: work.forSale, onchange: () => {
          if (box.checked) selected.add(work);
          else selected.delete(work);
          add.disabled = !selected.size;
          add.textContent = "Add to shop (" + selected.size + ")";
        } });
      const status = work.forSale ? "Already in shop" : work.sold ? "Sold" : work.series;
      return h("label", { class: "card shop-choice" }, box,
        h("img", { src: src(WORKS + small(work.image)), alt: "", loading: "lazy" }),
        h("span", { class: "name" }, work.title), h("span", { class: "marks" }, status));
    }));
    if (!matches.length) grid.append("No matching works.");
    grid.scrollTop = 0;
  }
  filter();
  show(h("div", { class: "shop-picker" },
    h("strong", {}, "Choose paintings from the gallery"), search,
    h("div", { class: "fields" }, field("List as", type), field("Price each (USD, optional)", price)),
    grid, h("div", { class: "row" },
      h("button", { onclick: () => editor.close() }, "Cancel"),
      h("span", { class: "spacer" }), add)));
  search.focus();
}

let shopPanel = "listings";
const shopPanels = {
  listings: "Listings", originals: "Originals", prints: "Prints", commissions: "Commissions",
  shared: "Payment & shipping", terms: "Terms", labels: "Headings & buttons",
};

function shopSettings() {
  return h("div", { class: "shop-settings" },
    h("nav", { class: "chips shop-tools", "aria-label": "Shop settings" },
      Object.entries(shopPanels).filter(([key]) => key === "listings" || site.shop[key]).map(([key, label]) =>
        h("button", { class: key === shopPanel ? "primary" : "",
          "aria-pressed": String(key === shopPanel),
          onclick: () => { shopPanel = key; renderShop(); } }, label))),
    h("div", { class: "checks" }, "Accepting orders for",
      ["originals", "prints", "commissions"].map(key =>
        check(shopPanels[key], site.shop[key].enabled, enabled => {
          site.shop[key].enabled = enabled;
          touched();
          if (shopPanel === "listings") renderShop();
        }))),
    h("p", { class: "sort-tip" }, "Uncheck a section and save to show only its paused message. Your listings and text will be kept."));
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
  const inputs = {};
  for (const [name, value] of Object.entries(section)) {
    if (name === "enabled" || name === "Slots") continue;
    inputs[name] = key === "labels" ? textInput(section, name, { maxLength: 160 }) :
      h("textarea", { value, maxLength: 3000, rows: Math.min(12, Math.max(3,
        value.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 54)), 0))),
        oninput: event => { section[name] = event.target.value; touched(); } });
  }
  const fields = Object.keys(inputs).sort((a,b) => {
    const rank = name => names[name] === "Instructions" ? -1 : name === "Paused message" ? 1 : 0;
    return rank(a) - rank(b);
  }).map(name => field(key === "labels" ? name : names[name] || name, inputs[name],
    name === "Subjects" || names[name] === "Instructions"));
  if (key === "commissions") fields.splice(2, 0, slotEditor(section, inputs.Availability));
  return h("section", { class: "shop-info" }, h("h2", {}, shopPanels[key]),
    h("p", { class: "sort-tip" }, hints[key]), h("div", { class: "fields" }, fields));
}

function renderShop() {
  if (site.shop && shopPanel !== "listings" && site.shop[shopPanel]) {
    view.replaceChildren(shopSettings(), shopInfo(shopPanel));
    return;
  }
  const items = catalog.works.filter(w => w.forSale && catalog.series.includes(w.series));
  const shown = items.filter(w => shopFilter === "all" || !!w.isPrint === (shopFilter === "prints"));
  const filter = (label, key) => h("button", {
    class: shopFilter === key ? "is-active" : "",
    "aria-pressed": String(shopFilter === key),
    onclick: () => { shopFilter = key; renderShop(); },
  }, label);
  view.replaceChildren(
    site.shop ? shopSettings() : "",
    h("div", { class: "chips shop-tools" },
      filter("All", "all"), filter("Originals", "originals"), filter("Prints", "prints"),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", onclick: chooseShopImages }, "Choose from gallery")),
    h("p", { class: "sort-tip" }, "Click a painting to edit its price, size, title or sold status. Removing a listing keeps the painting in your gallery."),
    shown.length ? h("div", { class: "grid" }, shown.map(work => {
      const paused = site.shop?.[work.isPrint ? "prints" : "originals"]?.enabled === false;
      const status = work.sold ? "Sold" : paused ? "Paused" : "Available";
      return h("button", { class: "card", onclick: () => editWork(work, true) },
        h("img", { src: src(WORKS + small(work.image)), alt: "", loading: "lazy" }),
        h("span", { class: "name" }, work.title),
        h("span", { class: "marks" }, work.isPrint ? "Print" : "Original", " · ", status),
        h("span", { class: "listing-price" }, work.price ? "$" + work.price.toLocaleString("en-US") : "No price set"));
    })) : h("button", { class: "shop-empty", onclick: chooseShopImages },
      "+ Select paintings from the gallery"),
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
  const price = h("input", {
    type: "number", min: "0", max: "10000000", step: "1", inputMode: "numeric", value: work.price ?? "",
    oninput: (event) => {
      if (!event.target.validity.valid) return;
      work.price = event.target.value === "" ? null : event.target.valueAsNumber;
      touched();
    },
  });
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
      shop ? field("Listing type", h("select", { onchange: e => {
        work.isPrint = e.target.value === "print";
        if (shopFilter !== "all") shopFilter = work.isPrint ? "prints" : "originals";
        touched();
      } }, h("option", { value: "original", selected: !work.isPrint }, "Original"),
      h("option", { value: "print", selected: !!work.isPrint }, "Print"))) : field("Series", series),
      field("Year", year),
      field("Medium", textInput(work, "medium", { maxLength: 80 })),
      sizeField(work),
      field("Price (USD)", price),
    ),
    h("div", { class: "checks" },
      check(shop ? "Show in shop" : "For sale", work.forSale, (on) => { work.forSale = on; touched(); }),
      !shop && check("Print", !!work.isPrint, (on) => { work.isPrint = on; touched(); }),
      check("Sold", work.sold, (on) => { work.sold = on; touched(); }),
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
          work.forSale = false;
          touched();
          editor.close();
          return;
        }
        if (isCover) delete catalog.covers[work.series];
        catalog.works = catalog.works.filter((w) => w !== work);
        site.featured = site.featured.filter((id) => id !== work.id);
        touched();
        editor.close();
      } }, shop ? "Remove from shop" : "Delete"),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", onclick: () => {
        if (price.reportValidity()) editor.close();
      } }, "Done"),
    ),
  );
}

/* ---------- photodump ---------- */

function renderPhotodump() {
  view.replaceChildren(h("div", { class: "grid" },
    h("button", { class: "card add", "aria-label": "Add photos", onclick: () => pick(addJournal, true) }, "+"),
    site.journal.map((item) => h("button", { class: "card", onclick: () => editPhoto(item) },
      h("img", { src: src(JOURNAL + item.image), alt: "", loading: "lazy" }),
      h("span", { class: "name" }, item.caption || "\u00a0"),
      h("span", { class: "marks" }),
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

function renderSite() {
  const c = site.contact;
  const statement = (label, key, rows) => [
    h("h2", {}, h("label", { htmlFor: key }, label)),
    h("textarea", { id: key, rows, maxLength: 3000, value: site[key],
      oninput: e => { site[key] = e.target.value; touched(); } }),
  ];
  const bio = h("textarea", {
    rows: 8, value: site.bio.join("\n\n"),
    oninput: (e) => { site.bio = e.target.value.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean); touched(); },
  });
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
  view.replaceChildren(h("div", { class: "form" },
    statement("Homepage statement", "homeStatement", 4),
    statement("About statement", "statement", 8),
    h("h2", {}, "Bio"), bio,
    h("h2", {}, "Features"),
    site.features.map(feature),
    h("div", {}, h("button", { "aria-label": "Add feature", onclick: () => {
      site.features.push({ title: "", where: "", year: "", url: "" });
      touched();
      render();
    } }, "+")),
    h("h2", {}, "Contact"),
    h("div", { class: "fields" },
      field("Email", textInput(c, "email", { type: "email" })),
      field("Phone", textInput(c, "phone")),
      field("Instagram", textInput(c.instagram, "handle")),
      field("Instagram link", textInput(c.instagram, "url", { type: "url" })),
      field("LinkedIn", textInput(c.linkedin, "label")),
      field("LinkedIn link", textInput(c.linkedin, "url", { type: "url" })),
    ),
  ));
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
    return view.replaceChildren(h("p", { class: "empty" }, error.message));
  }
  if (tab !== "visitors") return;
  const when = (seconds) => new Date(seconds * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
  view.replaceChildren(...[
    h("div", { class: "chips" }, [7, 30, 90].map((n) => h("button", {
      class: range === n ? "is-active" : "", onclick: () => { range = n; renderVisitors(); },
    }, `${n} days`))),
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

function render() {
  if (!S) return;
  if (tab === "works") renderWorks();
  if (tab === "shop") renderShop();
  if (tab === "photodump") renderPhotodump();
  if (tab === "site") renderSite();
  if (tab === "visitors") renderVisitors();
}

$("#tabs").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-tab]");
  if (!button) return;
  tab = button.dataset.tab;
  for (const b of $("#tabs").children) b.classList.toggle("is-active", b === button);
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
