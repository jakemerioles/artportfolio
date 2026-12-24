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
        return "Sold"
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
        f'loading="lazy" alt="{e(alt)}">'
    )
    if shop and (w.get("sold") or (not w.get("isPrint") and price(w))):
        label = "sold-label" if w.get("sold") else "original-price"
        photo = f'<span class="shop-photo">{photo}<span class="{label}">{e(price(w))}</span></span>'
    return (
        f'<a class="work" href="assets/img/works/{w["image"]}" data-work="{w["id"]}" '
        f'style="--wide:{wide:.9f};--narrow:{narrow:.9f}">{photo}'
        f'{caption}</a>'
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
    p = site["portrait"]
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


def page_shop():
    def listing(prints):
        group = [w for w in works if w["series"] in series_names
                 and w.get("forSale") and w.get("isPrint", False) == prints]
        if not group:
            kind = "prints" if prints else "originals"
            return f'<p class="empty">No {kind} are available right now.</p>'
        return painting_grid(group, shop=True)

    return dict(originals=listing(False), prints=listing(True))


def page_artist():
    p = site["portrait"]
    bio = site["bio"]
    feats = []
    for f in site["features"]:
        row = (f'<span class="feat-title">{e(f["title"])}</span>'
               f'<span class="feat-where">{e(f["where"])}</span>'
               f'<span class="feat-year">{e(f["year"])}</span>')
        if f.get("url"):
            row = (f'<a href="{e(f["url"])}" target="_blank" rel="noopener">{row}'
                   '<span class="feat-arrow" aria-hidden="true">↗</span></a>')
        else:
            row = f'<div>{row}</div>'
        feats.append(f'<li>{row}</li>')
    return dict(
        portrait=p["image"], portrait_position=p["position"], portrait_alt=e(p["alt"]),
        greeting=e(bio[0] if bio else site["name"]), statement=e(site["statement"]),
        bio="".join(f"<p>{e(x)}</p>" for x in bio[1:]),
        features=('<section class="features" id="features"><h2>Features</h2><ul class="feature-list">'
                  + "".join(feats) + "</ul></section>") if feats else "",
    )


def page_photodump():
    items = "".join(
        f'<figure class="dump"><img src="assets/img/journal/{j["image"]}" width="{j["width"]}" height="{j["height"]}" '
        f'loading="lazy" alt="{e(j["caption"])}"></figure>'
        for j in site["journal"]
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
    shutil.copytree(SRC / "assets", DIST / "assets")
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


def _render_pages(preview):
    base = (SRC / "templates/base.html").read_text(encoding="utf-8")
    # stamp the stylesheet and script with their content hash so browsers never show a stale copy
    for asset in (() if preview else ("assets/css/site.css", "assets/js/site.js")):
        stamp = hashlib.sha1((SRC / asset).read_bytes()).hexdigest()[:10]
        base = base.replace(f'"{asset}"', f'"{asset}?v={stamp}"')
    common = dict(name=e(site["name"]), tagline=e(site["tagline"]), year=date.today().year, **contact_bits())
    lightbox_data = json.dumps(
        {w["id"]: {k: w[k] for k in ("title", "series", "image", "width", "height", "forSale", "sold")}
         | {"meta": meta_line(w), "details": viewer_details(w), "price": price(w),
            "isPrint": w.get("isPrint", False)} for w in works if w["series"] in series_names},
        ensure_ascii=False,
    ).replace("</", "<\\/")
    for filename, (title, build, body_class) in PAGES.items():
        body = render((SRC / "templates" / filename).read_text(encoding="utf-8"), **build(), **common)
        current = ' aria-current="page"'
        nav = "".join(
            f'<a href="{href}"{current if href == filename else ""}>{label}</a>'
            for href, label in NAV
        )
        html = render(
            base, body=body, nav=nav,
            # the 404 page can be served for any path, so its links must be root-relative
            base='<base href="/">\n' if filename == "404.html" else "", body_class=body_class, works_json=lightbox_data,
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
