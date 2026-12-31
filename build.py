#!/usr/bin/env python3
"""Builds the static site into dist/. Standard library only.

    python3 build.py

Content lives in content/site.json and content/works.json.
"""
import hashlib
import json
import re
import shutil
from datetime import date
from html import escape as e
from pathlib import Path

ROOT = Path(__file__).parent
SRC = ROOT / "src"
DIST = ROOT / "dist"

site = json.loads((ROOT / "content/site.json").read_text(encoding="utf-8"))
catalog = json.loads((ROOT / "content/works.json").read_text(encoding="utf-8"))
works = catalog["works"]
series_names = catalog["series"]
by_id = {w["id"]: w for w in works}

NAV = [
    ("artist.html", "About"),
    ("gallery.html", "Gallery"),
    ("shop.html", "Shop"),
    ("photodump.html", "Photo Dump"),
    ("contact.html", "Contact"),
]


def slug(text):
    return text.lower().replace(" ", "-")


def price(w):
    if w.get("sold"):
        return site["shop"]["labels"]["Sold"]
    if w.get("price"):
        return f"${w['price']:,}"
    return ""


def meta_line(w):
    return " · ".join(str(x) for x in (w.get("medium"), w.get("size"), w.get("year")) if x)


def viewer_details(w):
    size = (w.get("size") or "").strip()
    inches = re.fullmatch(r'(\d+(?:\.\d+)?)\s*["″]?\s*[x×]\s*(\d+(?:\.\d+)?)\s*(?:in\.?|inches|["″])?', size, re.I)
    if inches:
        size = f'{inches[1]}" x {inches[2]}"'
    return "\n".join(str(value) for value in (w.get("medium"), size, w.get("year")) if value)


def painting_grid(group, shop=False):
    """Share row width in proportion to image widths at the same height."""
    def shares(columns):
        for start in range(0, len(group), columns):
            row = group[start:start + columns]
            ratios = [w["width"] / w["height"] for w in row]
            # Leave the unused slots of a short last row empty.
            total = sum(ratios) * columns / len(row)
            yield from (ratio / total for ratio in ratios)

    tiles = "".join(tile(w, shop, wide, narrow)
                    for w, wide, narrow in zip(group, shares(4 if shop else 3), shares(2)))
    return f'<div class="grid{" grid-shop" if shop else ""}">{tiles}</div>'


def tile(w, shop, wide, narrow):
    """One painting in a grid. Links to the full image, so it works without JS."""
    small = w["image"].replace(".jpg", "-sm.jpg")
    lines = []
    if w["title"]:
        lines.append(f'<span class="cap-title">{e(w["title"])}</span>')
    if shop:
        if meta_line(w):
            lines.append(f'<span class="cap-meta">{e(meta_line(w))}</span>')
        if w.get("isPrint") and not w.get("sold") and price(w):
            lines.append(f'<span class="cap-price">{e(price(w))}</span>')
    elif w.get("year"):
        lines.append(f'<span class="cap-meta">{e(str(w["year"]))}</span>')
    alt = ", ".join(filter(None, (w["title"] or w["series"], w["medium"].lower())))
    caption = f'<span class="cap">{"".join(lines)}</span>' if lines else ""
    photo = (
        f'<img src="assets/img/works/{small}" width="{w["width"]}" height="{w["height"]}" '
        f'loading="lazy" decoding="async" alt="{e(alt)}">'
    )
    if shop and (w.get("sold") or (not w.get("isPrint") and price(w))):
        label = "sold-label" if w.get("sold") else "original-price"
        photo = f'<span class="shop-photo">{photo}<span class="{label}">{e(price(w))}</span></span>'
    return (
        f'<button type="button" class="work" aria-haspopup="dialog" data-work="{w["id"]}" '
        f'style="--wide:{wide:.9f};--narrow:{narrow:.9f}">{photo}'
        f'{caption}</button>'
    )


def render(text, **ctx):
    for key, value in ctx.items():
        text = text.replace("{{" + key + "}}", str(value))
    return text


def contact_bits():
    c = site["contact"]
    return {
        "email": e(c["email"]),
        "phone": e(c["phone"]),
        "phone_href": "".join(ch for ch in c["phone"] if ch.isdigit() or ch == "+"),
        "instagram": e(c["instagram"]["handle"]),
        "instagram_url": e(c["instagram"]["url"]),
        "linkedin": e(c["linkedin"]["label"]),
        "linkedin_url": e(c["linkedin"]["url"]),
    }


def page_home():
    hero = site["hero"]
    tiles = []
    for s in series_names:
        group = [w for w in works if w["series"] == s]
        if group:
            chosen = catalog.get("covers", {}).get(s)
            cover = next((w for w in group if w["id"] == chosen), group[0])
            picture = (f'<img src="assets/img/works/{cover["image"].replace(".jpg", "-sm.jpg")}" '
                       f'loading="lazy" alt="{e(cover["title"])}">')
            count = "View series"
        else:
            picture, count = "", "Coming soon"
        tiles.append(
            f'<a class="series-card{"" if group else " is-empty"}" href="gallery.html#{slug(s)}">{picture}'
            f'<span class="series-card-text"><span class="series-card-name">{e(s)}</span>'
            f'<span class="series-card-count">{count}</span></span></a>'
        )
    p = site.get("homePortrait", site["portrait"])
    return dict(
        hero_image=hero["image"], hero_position=hero["position"],
        hero_title=e(by_id[hero["work"]]["title"] or "Featured artwork"),
        statement=e(site.get("homeStatement", site["statement"])),
        series_cards="".join(tiles),
        portrait=p["image"], portrait_position=p["position"], portrait_alt=e(p["alt"]),
    )


def page_gallery():
    tabs, sections = [], []
    for s in series_names:
        group = [w for w in works if w["series"] == s]
        tabs.append(f'<a href="#{slug(s)}" data-series="{slug(s)}">{e(s)}</a>')
        body = (
            painting_grid(group) if group
            else '<p class="empty">Work in this series is on its way.</p>'
        )
        sections.append(
            f'<section class="series" id="{slug(s)}" data-series="{slug(s)}">'
            f'<h2 class="series-heading">{e(s)}</h2>{body}</section>'
        )
    return dict(tabs="".join(tabs), sections="".join(sections))


def shop_copy(value):
    """Link only recognized contact details in escaped plain text."""
    def link(match):
        label = match.group()
        if label.startswith("@"):
            url = "https://www.instagram.com/" + label[1:] + "/"
        elif "@" in label:
            url = "mailto:" + label
        else:
            url = "sms:+1" + re.sub(r"\D", "", label)
        return f'<a href="{url}">{label}</a>'

    contacts = r"[\w.+-]+@[\w.-]+\.[a-zA-Z]+|@[\w.]*\w|\(\d{3}\) \d{3}-\d{4}"
    return re.sub(contacts, link, e(value))


def shop_label(key):
    return e(site["shop"]["labels"][key])


def shop_items(value, format_line=e):
    lines = (re.sub(r"^(?:•|\d+[.)]|[a-z]\))\s+", "", line.strip())
             for line in value.splitlines())
    return "".join(f"<li>{format_line(line)}</li>" for line in lines if line)


def purchase_instructions(kind, info):
    prints = kind == "prints"
    order = "How to order prints" if prints else "How to buy an original"
    instructions = []
    for paragraph in re.split(r"\n\s*\n", info[order]):
        if re.match(r"(?:[a-z]\)|\d+[.)])\s+", paragraph):
            methods = re.sub(r",(?: OR)?$", "", paragraph, flags=re.MULTILINE)
            instructions.append(f"<ol>{shop_items(methods, shop_copy)}</ol>")
        else:
            instructions.append(f"<p>{shop_copy(paragraph)}</p>")
    pricing = ""
    if prints:
        pricing = (
            '<div><h3>' + shop_label("Pricing") + '</h3><p>' +
            "\n\n".join(filter(None, [e(info["Prices"]),
                "<strong>" + e(info["Discount"]) + "</strong>" if info["Discount"] else "",
                e(info["Paper"])])) + '</p></div>'
        )
    return '<div><h3>' + shop_label("Instructions") + '</h3>' + "".join(instructions) + '</div>' + pricing


def payment_and_shipping(shared, prints):
    if prints:
        cost = shop_label('Shipping Cost').replace(' ', '&nbsp;') + '&nbsp;' + e(shared["Print shipping"])
    else:
        cost = shop_label('Shipping Cost') + '<ul>' + shop_items(shared["Original and commission shipping"]) + '</ul>'
    return (
        '<div><h3>' + shop_label("Payment Methods") + '</h3><ol>' + shop_items(shared["Payment"]) + '</ol></div>'
        '<div><h3>' + shop_label("Shipping") + '</h3><ul>' + shop_items(shared["Shipping"]) +
        '<li>' + cost + '</li></ul></div>'
    )


def commission_subjects(value):
    # A bullet in the editor places a subject under the previous line.
    result = []
    for paragraph in re.split(r"\n\s*\n", value):
        lines = [line.strip() for line in paragraph.splitlines() if line.strip()]
        if lines and lines[0].endswith(":"):
            result.append('<p>' + e(lines.pop(0)) + '</p>')
        groups = []
        for line in lines:
            if line.startswith("•") and groups:
                groups[-1][1].append(line)
            else:
                groups.append((line, []))
        result.append("<ul>")
        for subject, children in groups:
            nested = "<ul>" + shop_items("\n".join(children)) + "</ul>" if children else ""
            result.append("<li>" + e(subject) + nested + "</li>")
        result.append("</ul>")
    return "".join(result)


def shop_guide(kind, info):
    shared = site["shop"]["shared"]
    def block(title, body):
        return f'<div><h3>{shop_label(title)}</h3><p>{body}</p></div>'

    def guide(body):
        return f'<div class="shop-guide">{body}</div>'

    if kind == "terms":
        return guide("".join(block(title, e(value)) for title, value in info.items()))
    if not info["enabled"]:
        return guide(f'<p>{e(info["Paused message"])}</p>')
    payment = payment_and_shipping(shared, kind == "prints")
    if kind in ("originals", "prints"):
        return guide(purchase_instructions(kind, info) + payment)

    slots = []
    for line in info["Slots"].splitlines():
        if line.strip():
            state = "open" if re.search(r":\s*open$", line.strip(), re.I) else "taken"
            slots.append(f'<li class="slot-{state}">{e(line)}</li>')
    details = block("Instructions", shop_copy(info["How to commission a painting"]))
    details += ('<div><h3>' + shop_label("Availability") + '</h3><p>' + e(info["Availability"]) +
                '</p><ul class="commission-slots">' + "".join(slots) + '</ul></div>')
    details += '<div><h3>' + shop_label("Before I Begin") + '</h3><ul>' + shop_items(info["Timing"]) + '</ul></div>'
    details += block("Pricing", e(info["Prices"]) + "\n\n<em>" + e(info["Materials and pricing"]) + "</em>")
    details += '<div><h3>' + shop_label("What I Paint") + '</h3>' + commission_subjects(info["Subjects"]) + '</div>'
    return guide(details + payment)


def print_categories(group):
    categories = {"oil": [], "digital": []}
    for work in group:
        digital = work["series"] == "Digital Paintings" or "digital" in work["medium"].lower()
        categories["digital" if digital else "oil"].append(work)

    buttons, panels = [], []
    for key, title in (("oil", "Oil Paintings"), ("digital", "Digital Work")):
        if not categories[key]:
            continue
        label = shop_label(title)
        buttons.append(f'<button type="button" aria-controls="prints-{key}">{label}</button>')
        panels.append(f'<section class="print-group" id="prints-{key}">'
                      f'<h3>{label}</h3>{painting_grid(categories[key], shop=True)}</section>')
    controls = '<div class="print-tabs" role="group" aria-label="Print categories">' + "".join(buttons) + '</div>'
    return controls + '<div class="print-groups">' + "".join(panels) + '</div>'


def shop_order(items):
    """Unranked listings follow the manually arranged ones in gallery order."""
    rank = {wid: index for index, wid in enumerate(catalog.get("shopOrder", []))}
    return sorted(items, key=lambda w: rank.get(w["id"], len(rank)))


def shop_listings(gallery):
    """A painting can have an original and a separately priced print."""
    for w in gallery:
        if w["forSale"]:
            yield w
        if "printListing" in w:
            yield {**w, **w["printListing"], "isPrint": True, "forSale": True,
                   "id": "print:" + w["id"]}


def page_shop():
    def section(kind):
        info = site["shop"][kind]
        guide = shop_guide(kind, info)
        if kind not in ("originals", "prints") or not info["enabled"]:
            return guide
        prints = kind == "prints"
        group = [w for w in shop_listings(shop_order(works)) if w["series"] in series_names
                 and w.get("isPrint", False) == prints]
        if not group:
            if prints:
                return guide
            return guide + '<p class="empty">' + shop_label("No originals") + '</p>'
        return guide + (print_categories(group) if prints else painting_grid(group, shop=True))

    kinds = ("originals", "prints", "commissions", "terms")
    labels = {kind + "_label": shop_label(kind.title()) for kind in ("shop", *kinds)}
    return {**labels, **{kind: section(kind) for kind in kinds}}


def page_artist():
    arrow = ('<svg width=".85em" height=".85em" viewBox="0 0 16 16" aria-hidden="true" '
             'fill="none" stroke="currentColor" stroke-width="1.3">'
             '<path d="M2 14 14 2M4 2h10v10"/></svg>')
    p = site["portrait"]
    bio = site["bio"]
    feats = []
    for f in site["features"]:
        row = (f'<span class="feat-title">{e(f["title"])}</span>'
               f'<span class="feat-where">{e(f["where"])}</span>'
               f'<span class="feat-year">{e(f["year"])}</span>')
        if f.get("url"):
            row = (f'<a href="{e(f["url"])}" target="_blank" rel="noopener">{row}'
                   f'<span class="feat-arrow">{arrow}</span></a>')
        else:
            row = f'<div>{row}</div>'
        feats.append(f'<li>{row}</li>')
    return dict(
        arrow=arrow, portrait=p["image"], portrait_position=p["position"], portrait_alt=e(p["alt"]),
        greeting=e(bio[0] if bio else site["name"]), statement=e(site["statement"]),
        bio="".join(f"<p>{e(x)}</p>" for x in bio[1:]),
        features=('<section class="features" id="features"><h2>Features</h2><ul class="feature-list">'
                  + "".join(feats) + "</ul></section>") if feats else "",
    )


def page_photodump():
    items = "".join(
        f'<figure class="dump"><img src="assets/img/journal/{j["image"]}" width="{j["width"]}" height="{j["height"]}" '
        f'loading="{"eager" if i < 2 else "lazy"}" decoding="async" alt="{e(j["caption"])}"></figure>'
        for i, j in enumerate(site["journal"])
    )
    return dict(items=items)


PAGES = {
    "index.html": ("", page_home, "home"),
    "gallery.html": ("Gallery", page_gallery, ""),
    "shop.html": ("Shop", page_shop, ""),
    "artist.html": ("About", page_artist, ""),
    "photodump.html": ("Photo Dump", page_photodump, ""),
    "contact.html": ("Contact", lambda: {}, ""),
    "404.html": ("Page not found", lambda: {}, ""),
}


def main():
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir()
    # Keep retired uploads out of the public web root.
    assets = SRC / "assets"
    images = assets / "img"
    public = {images / site["portrait"]["image"], images / "works" / site["hero"]["image"]}
    if "homePortrait" in site:
        public.add(images / site["homePortrait"]["image"])
    public.update(images / "journal" / j["image"] for j in site["journal"])
    for work in works:
        if work["series"] in series_names:
            public.add(images / "works" / work["image"])
            public.add(images / "works" / work["image"].replace(".jpg", "-sm.jpg"))

    def unused(folder, names):
        path = Path(folder)
        if not path.is_relative_to(images):
            return []
        return [name for name in names if path / name not in public and not (path / name).is_dir()]

    shutil.copytree(assets, DIST / "assets", ignore=unused)
    render_pages()


def render_pages(preview=False):
    # Optional local examples for Live Server only. Keep real inventory intact.
    examples = ROOT / "content/sold-preview.json"
    if not preview or not examples.exists():
        return _render_pages(preview)
    ids = set(json.loads(examples.read_text(encoding="utf-8")))
    samples = [w for w in works if w["id"] in ids and not w["sold"]]
    try:
        for work in samples:
            work["sold"] = True
        _render_pages(preview)
    finally:
        for work in samples:
            work["sold"] = False


def inline_json(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def listed(w):
    section = "prints" if w.get("isPrint") else "originals"
    return w["forSale"] and site["shop"][section]["enabled"]


def page_work_data(filename, gallery):
    """Only ship fields used by this page's viewer or inquiry form."""
    if filename not in ("gallery.html", "shop.html", "contact.html"):
        return ""
    data = {}
    for w in (gallery if filename == "gallery.html" else shop_listings(gallery)):
        if filename != "gallery.html" and not listed(w):
            continue
        item = {k: w[k] for k in ("title", "series", "image")}
        if filename != "contact.html":
            item.update(width=w["width"], height=w["height"], details=viewer_details(w))
        if filename != "gallery.html":
            item.update(forSale=True, sold=w["sold"], isPrint=w.get("isPrint", False))
            if filename == "shop.html":
                item["price"] = price(w)
            else:
                item["meta"] = meta_line(w)
        data[w["id"]] = item
    return f'<script type="application/json" id="works-data">{inline_json(data)}</script>'


def page_images(gallery):
    """Small image hints for links, without fetching pages or recording visits."""
    def row(group, count):
        return ["works/" + w["image"].replace(".jpg", "-sm.jpg") for w in group[:count]]

    hints = {
        "index.html": ["works/" + site["hero"]["image"]],
        "artist.html": [site["portrait"]["image"]],
        "photodump.html": ["journal/" + j["image"] for j in site["journal"][:2]],
        "shop.html": row(shop_order(w for w in gallery if listed(w) and not w.get("isPrint")), 4),
    }
    for series in series_names:
        key = "gallery.html#" + slug(series)
        hints[key] = row([w for w in gallery if w["series"] == series], 3)
        hints.setdefault("gallery.html", hints[key])
    return inline_json(hints)


def _render_pages(preview):
    base = (SRC / "templates/base.html").read_text(encoding="utf-8")
    # stamp the stylesheet and script with their content hash so browsers never show a stale copy
    for asset in (() if preview else ("assets/css/site.css", "assets/js/site.js")):
        stamp = hashlib.sha1((SRC / asset).read_bytes()).hexdigest()[:10]
        base = base.replace(f'"{asset}"', f'"{asset}?v={stamp}"')
    common = dict(original_inquiry=shop_label("Original inquiry button"),
                  print_inquiry=shop_label("Print inquiry button"), name=e(site["name"]), tagline=e(site["tagline"]), year=date.today().year, **contact_bits())
    gallery = [w for w in works if w["series"] in series_names]
    common["page_images"] = page_images(gallery)
    for filename, (title, build, body_class) in PAGES.items():
        body = render((SRC / "templates" / filename).read_text(encoding="utf-8"), **build(), **common)
        if filename == "shop.html":
            title = shop_label("Shop")
        current = ' aria-current="page"'
        nav = "".join(
            f'<a href="{href}"{current if href == filename else ""}>{shop_label("Shop") if href == "shop.html" else label}</a>'
            for href, label in NAV
        )
        html = render(
            base, body=body, nav=nav,
            # the 404 page can be served for any path, so its links must be root-relative
            base='<base href="/">\n' if filename == "404.html" else "", body_class=body_class, works_json=page_work_data(filename, gallery),
            title=f"{title} · {site['name']}" if title else f"{site['name']} · {site['tagline']}",
            description=e(site["description"]), **common,
        )
        target = DIST / filename
        if not preview or not target.exists() or target.read_text(encoding="utf-8") != html:
            target.write_text(html, encoding="utf-8")
    # Keep bookmarks to individual series working on both Live Server and nginx.
    legacy = DIST / "portfolio.html"
    redirect = """<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Gallery</title>
<script>location.replace("gallery.html" + location.search + location.hash)</script>
<a href="gallery.html">View gallery</a></html>"""
    if not legacy.exists() or legacy.read_text(encoding="utf-8") != redirect:
        legacy.write_text(redirect, encoding="utf-8")
    print(f"Built {len(PAGES)} pages, {len(works)} works -> {DIST}")


if __name__ == "__main__":
    main()
