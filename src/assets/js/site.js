// Small, dependency-free behaviour. Every page works without it;
// this adds the hero fade, gallery tabs, the lightbox and the contact form.

document.documentElement.classList.add("js");

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Delegate to cover lightbox images inserted after page load.
function guardImage(event) {
  if (event.target.closest("img, .work, .series-card")) event.preventDefault();
}
document.addEventListener("contextmenu", guardImage);
document.addEventListener("dragstart", guardImage);
document.addEventListener("copy", event => {
  if (!event.clipboardData || event.target.closest("input, textarea, [contenteditable]")) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  // A selection spanning a page can include images in the HTML clipboard flavor.
  if ($$("img").some(img => selection.containsNode(img, true))) {
    event.clipboardData.setData("text/plain", selection.toString());
    event.preventDefault();
  }
});

/* ---- mobile menu ---- */
const toggle = $(".nav-toggle");
const nav = $(".site-nav");
if (toggle && nav) {
  toggle.addEventListener("click", () => {
    const open = nav.classList.toggle("is-open");
    toggle.setAttribute("aria-expanded", String(open));
    $(".site-header").classList.toggle("is-solid", open || window.scrollY > window.innerHeight * 0.8);
  });
}

/* ---- home: the painting fades out as you scroll away from it ---- */
const hero = $(".hero");
if (hero) {
  const header = $(".site-header");
  const nativeFade = CSS.supports("animation-timeline: scroll(root)") &&
    CSS.supports("animation-range: 0px 85vh");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const update = () => {
    const h = window.innerHeight;
    if (!nativeFade) {
      hero.style.opacity = reduced.matches ? "" : String(Math.max(0, 1 - window.scrollY / (h * 0.85)));
    }
    const menuOpen = nav && nav.classList.contains("is-open");
    header.classList.toggle("is-solid", menuOpen || window.scrollY > h * 0.8);
  };
  reduced.addEventListener("change", update);
  window.addEventListener("scroll", update, { passive: true });
  window.addEventListener("resize", update);
  update();
}

/* Warm up images only, so following a link still uses native navigation. */
const connection = navigator.connection;
const canPreload = !connection?.saveData && !/2g|3g/.test(connection?.effectiveType);
const narrow = matchMedia("(max-width: 900px)");
const pages = JSON.parse($("#page-images")?.textContent || "{}");
const warmed = new Set();
function preload(src) {
  if (warmed.has(src)) return;
  warmed.add(src);
  const image = new Image();
  image.fetchPriority = "low";
  image.onerror = () => warmed.delete(src);
  image.src = src;
}

function loadRow(section, priority) {
  if (section.id === "prints") section = $(".print-group:not([hidden], .leaving)", section) || section;
  const count = narrow.matches ? 2 : $(".grid-shop", section) ? 4 : 3;
  const row = $$(".work img", section).slice(0, count);
  for (const img of row) {
    if (img.loading !== "eager" || priority === "high") img.fetchPriority = priority;
    img.loading = "eager";
  }
  return Promise.allSettled(row.map(img => img.decode?.()));
}

if (canPreload) {
  function prepare(link) {
    if (link.dataset.series) {
      const section = document.getElementById(link.dataset.series);
      if (section?.hidden) loadRow(section, "auto");
      return;
    }
    const urls = pages[link.getAttribute("href")];
    if (urls) urls.slice(0, narrow.matches ? 2 : 4).forEach(path => preload("assets/img/" + path));
  }
  for (const link of $$("a[href]")) {
    if (!link.dataset.series && !pages[link.getAttribute("href")]) continue;
    let timer;
    link.addEventListener("pointerenter", () => { timer = setTimeout(() => prepare(link), 75); });
    link.addEventListener("pointerleave", () => clearTimeout(timer));
    link.addEventListener("focus", () => prepare(link));
    link.addEventListener("pointerdown", () => prepare(link));
  }
}

/* Each group owns its animation so nested print tabs leave the guide in place. */
function panelSwitcher(sections) {
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  let activeSection;
  let finishFade;
  return next => {
    if (next === activeSection) return;
    finishFade?.();
    const previous = activeSection;
    activeSection = next;
    if (!next.classList.contains("print-group") || previous) loadRow(next, "high");
    // Fade only the panels. Navigation stays live even during rapid clicks.
    if (!previous || !motion.matches || !next.animate) {
      sections.forEach(section => { section.hidden = section !== next; });
      return;
    }
    previous.classList.add("leaving");
    previous.inert = true;
    next.hidden = false;
    const timing = { duration: 260, easing: "ease-in-out" };
    const outgoing = previous.animate({ opacity: [1, 0] }, { ...timing, fill: "forwards" });
    const incoming = next.animate({ opacity: [0, 1] }, timing);
    finishFade = () => {
      previous.hidden = true;
      previous.inert = false;
      previous.classList.remove("leaving");
      outgoing.onfinish = null;
      outgoing.cancel();
      incoming.cancel();
      finishFade = null;
    };
    outgoing.onfinish = finishFade;
  };
}

const printTabs = $$(".print-tabs button");
if (printTabs.length) {
  const groups = $$(".print-group");
  const showGroup = panelSwitcher(groups);
  function choose(button) {
    for (const tab of printTabs) tab.setAttribute("aria-pressed", String(tab === button));
    showGroup(document.getElementById(button.getAttribute("aria-controls")));
  }
  function toggleCategory() {
    const next = printTabs.find(tab => tab.getAttribute("aria-pressed") === "false");
    if (next) choose(next);
  }
  for (const button of printTabs) button.addEventListener("click", toggleCategory);
  choose(printTabs[0]);
}

/* ---- gallery and shop: one section at a time ---- */
const tabs = $$(".tabs a");
if (tabs.length) {
  const sections = $$(".series");
  const showSection = panelSwitcher(sections);
  const pick = () => {
    const hash = decodeURIComponent(location.hash.slice(1));
    const aliases = { digital: "digital-paintings", "digital-portraits": "digital-paintings", mural: "murals" };
    const wanted = aliases[hash] || hash;
    const name = sections.some((s) => s.id === wanted) ? wanted : sections[0].id;
    showSection(document.getElementById(name));
    tabs.forEach((a) => {
      const active = a.dataset.series === name;
      a.classList.toggle("is-active", active);
      a.setAttribute("aria-current", active ? "location" : "false");
    });
  };
  tabs.forEach((a) => a.addEventListener("click", (event) => {
    event.preventDefault();
    history.replaceState(null, "", a.getAttribute("href"));
    pick();
  }));
  window.addEventListener("hashchange", pick);
  pick();

  // After the visible row, warm one hidden series at a time, never the full catalog.
  if (canPreload) window.addEventListener("load", async () => {
    for (const section of [...sections, ...$$(".print-group")]) {
      if (!section.hidden || document.hidden) continue;
      await loadRow(section, "low");
    }
  }, { once: true });
}

/* ---- lightbox: click a painting, see it large with its details ---- */
const dialog = $(".lightbox");
const dataEl = $("#works-data");
if (dialog && dataEl && $(".work") && typeof dialog.showModal === "function") {
  const works = JSON.parse(dataEl.textContent);
  const stage = $(".lb-image", dialog);
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const inquire = $(".lb-inquire", dialog);
  const inShop = Boolean($(".grid-shop"));
  let order = [];
  let index = 0;

  let revision = 0;
  let neighborTimer;
  dialog.addEventListener("close", () => {
    ++revision;
    clearTimeout(neighborTimer);
    stage.replaceChildren();
  });
  const draw = async () => {
    clearTimeout(neighborTimer);
    const request = ++revision;
    const id = order[index];
    const w = works[id];
    const img = new Image();
    img.fetchPriority = "high";
    img.decoding = "async";
    img.src = `assets/img/works/${w.image}`;
    img.width = w.width;
    img.height = w.height;
    img.alt = w.title || w.series;
    if (dialog.open) {
      // Leave the current painting in place while the next image loads.
      try {
        await img.decode();
      } catch {
        if (request !== revision || !dialog.open) return;
        img.src = img.src.replace(/\.jpg$/, "-sm.jpg");
        try { await img.decode(); } catch { return; }
      }
      if (request !== revision || !dialog.open) return;
    }
    dialog.style.setProperty("--natural-width", w.width + "px");
    dialog.style.setProperty("--painting-ratio", w.width / w.height);
    const layer = document.createElement("div");
    layer.className = "lb-layer";
    if (dialog.open || img.complete && img.naturalWidth) {
      layer.append(img);
    } else {
      // Show the cached grid image immediately while the full painting decodes.
      const preview = new Image();
      preview.alt = img.alt;
      preview.src = img.src.replace(/\.jpg$/, "-sm.jpg");
      layer.append(preview);
      img.decode().then(() => layer.replaceChildren(img)).catch(() => {});
    }
    if (dialog.open && !reducedMotion.matches && layer.animate) {
      // Fade both images so the edges of a wider painting disappear gradually.
      const previous = stage.lastElementChild;
      previous.setAttribute("aria-hidden", "true");
      stage.append(layer);
      const timing = { duration: 360, easing: "ease-in-out" };
      const fade = previous.animate({ opacity: [getComputedStyle(previous).opacity, 0] },
        { ...timing, fill: "forwards" });
      fade.onfinish = () => previous.remove();
      layer.animate({ opacity: [0, 1] }, timing);
    } else {
      stage.replaceChildren(layer);
    }
    $(".lb-title", dialog).textContent = w.title;
    $(".lb-title", dialog).hidden = !w.title;
    $(".lb-meta", dialog).textContent = w.details;
    $(".lb-series", dialog).textContent = w.series;
    const available = inShop && w.forSale && !w.sold;
    $(".lb-price", dialog).textContent = inShop ? w.price : "";
    inquire.hidden = !available;
    if (available) {
      inquire.textContent = w.isPrint ? inquire.dataset.print : inquire.dataset.original;
      inquire.href = `contact.html?work=${encodeURIComponent(id)}`;
    } else {
      inquire.removeAttribute("href");
    }
    const many = order.length > 1;
    $(".lb-prev", dialog).hidden = !many;
    $(".lb-next", dialog).hidden = !many;
    if (many && canPreload) {
      neighborTimer = setTimeout(() => {
        for (const step of [1, -1]) {
          const next = order[(index + step + order.length) % order.length];
          preload("assets/img/works/" + works[next].image);
        }
      }, 300);
    }
  };
  const step = (n) => { index = (index + n + order.length) % order.length; draw(); };

  document.addEventListener("click", (event) => {
    const tile = event.target.closest(".work[data-work]");
    if (!tile || !works[tile.dataset.work]) return;
    event.preventDefault();
    // step through the paintings visible alongside the one that was clicked
    const group = tile.closest(".grid");
    order = $$(".work[data-work]", group).map((a) => a.dataset.work);
    index = order.indexOf(tile.dataset.work);
    draw();
    dialog.showModal();
    // Focus the artwork on tap or click. Keyboard users start on Close.
    if (event.detail > 0 || event.pointerType === "touch") {
      $(".lb-figure", dialog).focus({ preventScroll: true });
    }
  });

  $(".lb-close", dialog).addEventListener("click", () => dialog.close());
  $(".lb-prev", dialog).addEventListener("click", () => step(-1));
  $(".lb-next", dialog).addEventListener("click", () => step(1));
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") step(-1);
    if (event.key === "ArrowRight") step(1);
  });
  // a click on the empty paper around the painting closes it
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog || event.target.matches(".lb-figure, .lb-image, .lb-layer")) {
      dialog.close();
    }
  });
}

/* ---- contact: there is no server yet, so the form writes an email ---- */
const form = $(".contact-form");
if (form) {
  const subject = form.elements.subject;
  const asked = new URLSearchParams(location.search).get("work");
  if (asked && dataEl) {
    const w = JSON.parse(dataEl.textContent)[asked];
    if (w?.forSale && !w.sold) {
      subject.value = w.title ? `Inquiry: ${w.title}` : `Artwork inquiry · ${w.series}`;
      const artwork = w.title ? `“${w.title}”` : (w.isPrint ? "this print" : "this painting");
      const details = w.meta ? ` (${w.meta})` : "";
      const reference = w.title ? "" : "\n" + new URL("assets/img/works/" + w.image, location.href).href;
      form.elements.message.value = `Hello, I am interested in ${artwork}${details}.${reference}\n\n`;
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = `${form.elements.message.value}\n\n${form.elements.name.value}\n${form.elements.email.value}`;
    const query = `subject=${encodeURIComponent(subject.value || "Hello from your website")}&body=${encodeURIComponent(body)}`;
    location.href = `mailto:${form.dataset.email}?${query}`;
  });
}
