// Dashboard for the portfolio. No dependencies.
// Save writes to the selected local workspace or GitHub catalog.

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
      statement: site.statement, bio: site.bio, features: site.features, contact: site.contact,
      featured: site.featured, hero: site.hero.work, journal: site.journal,
    },
  };
}
const dirty = () => JSON.stringify(content()) !== saved || Object.keys(files).length > 0;

function refresh() {
  const changed = dirty();
  saveBtn.disabled = busy || !changed;
  statusEl.classList.toggle("is-bad", noteBad);
  if (note) statusEl.textContent = note;
  else if (busy) statusEl.textContent = "Saving…";
  else if (changed) statusEl.textContent = "Unsaved";
  else if (S.local) statusEl.textContent = "Saved locally";
  else if (S.live && S.live === S.sha) statusEl.textContent = "Live";
  else statusEl.textContent = "Publishing…";
}
function say(message, bad = false) { note = message; noteBad = bad; refresh(); }
function touched() { note = ""; noteBad = false; refresh(); }

async function load() {
  const github = location.search === "?github=1";
  const state = await api(github ? "/api/state?github=1" : "/api/state");
  if (location.origin === "http://127.0.0.1:8000" && !github && !state.local) {
    throw new Error("Restart the local admin server to load your workspace.");
  }
  S = state;
  if ((S.local || S.canEditLocal) && !$("#mode")) {
    saveBtn.textContent = S.local ? "Save locally" : "Save to GitHub";
    $("#logout").before(h("a", { id: "mode", href: S.local ? "/?github=1" : "/" },
      S.local ? "Edit GitHub" : "Edit locally"));
  }
  catalog = S.catalog;
  catalog.covers ??= {};
  site = S.site;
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
  busy = true;
  say("");
  try {
    const result = await api("/api/save", { base: S.sha, local: !!S.local, ...content(), files });
    S.sha = result.sha;
    S.live = result.live;
    files = {};
    saved = JSON.stringify(content());
    busy = false;
    refresh();
  } catch (error) {
    busy = false;
    if (error.status === 409) {
      reloadBtn.hidden = false;
      say("Changed elsewhere", true);
    } else {
      say(error.message, true);
    }
  }
}

// while a save is on its way to the live site, keep checking
setInterval(async () => {
  if (!S || busy || document.hidden || (S.live && S.live === S.sha)) return;
  try {
    const now = await api("/api/live");
    S.live = now.live;
    if (now.sha !== S.sha && !dirty()) return load();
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
const titleCase = (id) => id.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

async function workImage(file, name) {
  const large = await shrink(file, 1800, 0.88);
  const thumb = await shrink(file, 800, 0.82);
  await stage(WORKS + name, large.blob);
  await stage(WORKS + small(name), thumb.blob);
  return { image: name, width: large.width, height: large.height };
}

async function addWorks(list) {
  const added = [];
  for (const file of list) {
    if (!file.type.startsWith("image/")) continue;
    try {
      const id = unique(slug(file.name), new Set(catalog.works.map((w) => w.id)));
      const picture = await workImage(file, `${id}.jpg`);
      const like = catalog.works.find((w) => w.series === seriesFilter) || catalog.works[0] || {};
      const work = {
        id, title: titleCase(id), series: seriesFilter || catalog.series[0], year: new Date().getFullYear(),
        medium: like.medium || "", size: "", forSale: false, sold: false, price: null, ...picture,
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
  if (editor.open) return;
  const list = [...event.dataTransfer.files];
  if (tab === "works") addWorks(list);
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

function reorder(work, target) {
  if (!target || work === target || work.series !== target.series) return;
  const group = catalog.works.filter(w => w.series === work.series);
  const index = group.indexOf(target);
  group.splice(group.indexOf(work), 1);
  group.splice(index, 0, work);
  let i = 0;
  catalog.works = catalog.works.map(w => w.series === work.series ? group[i++] : w);
  touched();
  renderWorks();
}

function startDrag(event, work) {
  if (!event.isPrimary || event.button !== 0 || busy) return;
  if (event.pointerType !== "mouse" && !event.target.closest(".grip")) return;
  const card = event.currentTarget;
  card.setPointerCapture(event.pointerId);
  let active = false, target, frame, x, y;
  function track() {
    const top = $(".bar").getBoundingClientRect().bottom;
    const speed = y < top + 45 ? -14 : y > innerHeight - 45 ? 14 : 0;
    if (speed) window.scrollBy(0, speed);
    const next = document.elementFromPoint(x, y)?.closest("[data-painting]");
    if (next !== target) {
      target?.classList.remove("drop-target");
      target = next;
      if (target && target !== card && target.dataset.series === work.series)
        target.classList.add("drop-target");
    }
    frame = requestAnimationFrame(track);
  }
  card.onpointermove = e => {
    x = e.clientX;
    y = e.clientY;
    if (active || Math.hypot(x - event.clientX, y - event.clientY) < 6) return;
    active = true;
    card.classList.add("dragging");
    track();
  };
  card.onlostpointercapture = card.onpointercancel = card.onpointerup = e => {
    card.onlostpointercapture = card.onpointercancel = card.onpointerup = card.onpointermove = null;
    if (!active) return;
    cancelAnimationFrame(frame);
    card.classList.remove("dragging");
    target?.classList.remove("drop-target");
    const block = click => click.stopImmediatePropagation();
    card.addEventListener("click", block, {capture: true, once: true});
    setTimeout(() => card.removeEventListener("click", block, true), 0);
    if (e.type === "pointerup") {
      const id = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-painting]")?.dataset.painting;
      reorder(work, catalog.works.find(w => w.id === id));
    }
  };
}

function renderWorks() {
  const shown = catalog.works.filter((w) => !seriesFilter || w.series === seriesFilter);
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
    h("p", { class: "sort-tip" }, "Drag within a series to reorder. On touch screens, drag the grip. Open a painting to set the series cover."),
    h("div", { class: "grid" },
      h("button", { class: "card add", "aria-label": "Add paintings", onclick: () => pick(addWorks, true) }, "+"),
      shown.map((work) => h("button", { class: "card", "data-painting": work.id, "data-series": work.series,
        onpointerdown: e => startDrag(e, work), onclick: () => editWork(work) },
        h("span", { class: "grip", "aria-hidden": "true" }, "⠿"),
        h("img", { src: src(WORKS + small(work.image)), alt: "", loading: "lazy", ondragstart: e => e.preventDefault() }),
        h("span", { class: "name" }, work.title),
        h("span", { class: "marks" }, marks(work)),
      )),
    ),
  );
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

function editWork(work) {
  const isSplash = site.hero.work === work.id;
  const again = () => editWork(work);
  const price = h("input", {
    type: "number", min: "0", step: "1", inputMode: "numeric", value: work.price ?? "",
    oninput: (event) => {
      const n = parseInt(event.target.value, 10);
      work.price = Number.isFinite(n) && n >= 0 ? n : null;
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
    h("img", { src: src(WORKS + small(work.image)), alt: "" }),
    h("div", { class: "fields" },
      field("Title", textInput(work, "title", { maxLength: 120 }), true),
      field("Series", series),
      field("Year", year),
      field("Medium", textInput(work, "medium", { maxLength: 80 })),
      field("Size", textInput(work, "size", { maxLength: 40 })),
      field("Price", price),
    ),
    h("div", { class: "checks" },
      check("For sale", work.forSale, (on) => { work.forSale = on; touched(); }),
      check("Print", !!work.isPrint, (on) => { work.isPrint = on; touched(); }),
      check("Sold", work.sold, (on) => { work.sold = on; touched(); }),
      check("Featured", site.featured.includes(work.id), (on) => {
        site.featured = site.featured.filter((id) => id !== work.id);
        if (on) site.featured.push(work.id);
        touched();
      }),
      check("Splash", isSplash, (on) => {
        if (on) site.hero = { ...site.hero, work: work.id };
        touched();
        again();
      }),
    ),
    h("div", { class: "row" },
      h("button", { onclick: () => {
        if (isCover) delete catalog.covers[work.series];
        else catalog.covers[work.series] = work.id;
        touched();
        again();
      } }, isCover ? "Use first painting as cover" : "Set as series cover"),
      h("button", { onclick: () => {
        reorder(work, catalog.works.find(inSeries));
        editor.close();
      } }, "Move to top"),
      h("button", { "aria-label": "Move earlier", onclick: () => move(catalog.works, work, -1, inSeries) }, "←"),
      h("button", { "aria-label": "Move later", onclick: () => move(catalog.works, work, 1, inSeries) }, "→"),
      h("button", { onclick: () => pick(async ([file]) => {
        try {
          Object.assign(work, await workImage(file, `${work.id}-${Date.now().toString(36)}0.jpg`));
          touched();
        } catch { say("Couldn't read that image", true); }
        again();
      }, false) }, "Replace image"),
      h("button", { class: "danger", disabled: isSplash, onclick: () => {
        if (isCover) delete catalog.covers[work.series];
        catalog.works = catalog.works.filter((w) => w !== work);
        site.featured = site.featured.filter((id) => id !== work.id);
        touched();
        editor.close();
      } }, "Delete"),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", onclick: () => editor.close() }, "Done"),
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
  const statement = h("textarea", { rows: 5, value: site.statement, oninput: (e) => { site.statement = e.target.value; touched(); } });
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
    h("h2", {}, "Statement"), statement,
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
