#!/usr/bin/env python3
"""Management backend for the portfolio. Standard library only.

Two listeners:
  :8000  the dashboard. Sign-in is GitHub; only people who can push to the repo
         get in. Edits are saved as commits made with the signed-in person's own
         GitHub token, and the normal publish pipeline takes it from there.
  :8001  visit recorder. Only nginx (on the private container network) calls it.

Visits are kept in SQLite under DATA_DIR and never leave the NAS.
"""
import base64
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"

REPO = os.environ.get("REPO", "jakemerioles/artportfolio")
BRANCH = os.environ.get("BRANCH", "main")
CLIENT_ID = os.environ.get("GITHUB_CLIENT_ID", "")
CLIENT_SECRET = os.environ.get("GITHUB_CLIENT_SECRET", "")
SCOPE = os.environ.get("GITHUB_SCOPE", "")  # "public_repo" for an OAuth App, empty for a GitHub App
PUBLIC_URL = os.environ.get("PUBLIC_URL", "https://admin.jakemerioles.com").rstrip("/")
SITE_INTERNAL = os.environ.get("SITE_INTERNAL", "http://web:8080").rstrip("/")
GITHUB_API = os.environ.get("GITHUB_API", "https://api.github.com").rstrip("/")
GITHUB_WEB = os.environ.get("GITHUB_WEB", "https://github.com").rstrip("/")
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
KEEP_DAYS = int(os.environ.get("KEEP_DAYS", "90"))

SECURE = "; Secure" if PUBLIC_URL.startswith("https://") else ""
SESSION_HOURS = 8
RECHECK_SECONDS = 300
MAX_BODY = 48 * 1024 * 1024
MAX_IMAGE = 4 * 1024 * 1024

WORKS_DIR = "src/assets/img/works/"
JOURNAL_DIR = "src/assets/img/journal/"
PORTRAIT_DIR = "src/assets/img/"


# ---------------------------------------------------------------- GitHub

class GitHubError(Exception):
    def __init__(self, status, message):
        super().__init__(f"GitHub {status}: {message}")
        self.status = status


def http_json(method, url, token=None, body=None, timeout=30, form=None):
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "artportfolio-admin"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        headers["Accept"] = "application/json"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as err:
        try:
            message = json.loads(err.read()).get("message", "")
        except Exception:
            message = ""
        raise GitHubError(err.code, message) from None
    except (urllib.error.URLError, TimeoutError, ValueError) as err:
        raise GitHubError(502, str(err)) from None


def gh(method, path, token, body=None):
    return http_json(method, f"{GITHUB_API}{path}", token, body)


def can_push(token):
    """True only if GitHub says this person may push to the repo."""
    repo = gh("GET", f"/repos/{REPO}", token)
    return bool((repo.get("permissions") or {}).get("push"))


def head_sha(token):
    return gh("GET", f"/repos/{REPO}/git/ref/heads/{BRANCH}", token)["object"]["sha"]


def read_json(token, path, sha):
    item = gh("GET", f"/repos/{REPO}/contents/{path}?ref={sha}", token)
    return json.loads(base64.b64decode(item["content"]).decode("utf-8"))


def dump(data):
    return json.dumps(data, indent=2, ensure_ascii=False)


# ---------------------------------------------------------------- sessions

sessions = {}
pending_states = {}
lock = threading.Lock()


def new_session(login, token):
    sid = secrets.token_urlsafe(32)
    now = time.time()
    with lock:
        for key in [k for k, s in sessions.items() if s["expires"] < now]:
            del sessions[key]
        sessions[sid] = {"login": login, "token": token, "expires": now + SESSION_HOURS * 3600, "checked": now}
    return sid


def get_session(sid):
    """Return the session if it is alive and the person can still push."""
    with lock:
        session = sessions.get(sid or "")
    if not session or session["expires"] < time.time():
        return None
    if time.time() - session["checked"] > RECHECK_SECONDS:
        try:
            allowed = can_push(session["token"])
        except GitHubError as err:
            if err.status in (401, 403, 404):
                allowed = False
            else:
                return session  # GitHub is unreachable; try again on the next request
        if not allowed:
            drop_session(sid)
            return None
        session["checked"] = time.time()
    return session


def drop_session(sid):
    with lock:
        sessions.pop(sid or "", None)


# ---------------------------------------------------------------- content rules

class Invalid(Exception):
    pass


ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")
IMAGE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,99}\.jpg$")
PORTRAIT_RE = re.compile(r"artist-profile(?:-[a-z0-9]{1,32})?\.jpg")


def valid_image_path(path):
    folder, _, name = path.rpartition("/")
    if folder + "/" == PORTRAIT_DIR:
        return bool(PORTRAIT_RE.fullmatch(name))
    return folder + "/" in (WORKS_DIR, JOURNAL_DIR) and bool(IMAGE_RE.fullmatch(name))


SERIES_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$")
URL_RE = re.compile(r"^https?://[^\s\"'<>]{1,300}$")


def text(value, limit, what, required=False):
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise Invalid(what)
    return value.strip()


def whole(value, low, high, what):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise Invalid(what)
    return value


def link(value, what):
    value = text(value, 300, what)
    if value and not URL_RE.match(value):
        raise Invalid(what)
    return value


def clean_catalog(catalog, note):
    if not isinstance(catalog, dict):
        raise Invalid("works")
    series = catalog.get("series")
    if not isinstance(series, list) or not 1 <= len(series) <= 30:
        raise Invalid("series")
    for name in series:
        if not isinstance(name, str) or not SERIES_RE.match(name):
            raise Invalid("series name")
    if len({s.lower() for s in series}) != len(series):
        raise Invalid("duplicate series")
    works = catalog.get("works")
    if not isinstance(works, list) or len(works) > 2000:
        raise Invalid("works")
    out, seen = [], set()
    for w in works:
        if not isinstance(w, dict):
            raise Invalid("work")
        wid = w.get("id")
        if not isinstance(wid, str) or not ID_RE.match(wid) or wid in seen:
            raise Invalid("work id")
        seen.add(wid)
        image = w.get("image")
        if not isinstance(image, str) or not IMAGE_RE.match(image) or image.endswith("-sm.jpg"):
            raise Invalid("work image")
        if w.get("series") not in series:
            raise Invalid("work series")
        price = w.get("price")
        if price is not None:
            price = whole(price, 0, 10_000_000, "price")
        if not all(isinstance(flag, bool) for flag in (w.get("forSale"), w.get("sold"), w.get("isPrint", False))):
            raise Invalid("work flags")
        out.append({
            "id": wid,
            "title": text(w.get("title", ""), 120, "title"),
            "series": w["series"],
            "year": None if w.get("year") is None else whole(w["year"], 1900, 2100, "year"),
            "medium": text(w.get("medium"), 80, "medium"),
            "size": None if w.get("size") is None else text(w["size"], 40, "size"),
            "forSale": w["forSale"],
            **({"isPrint": True} if w.get("isPrint") else {}),
            "sold": w["sold"],
            "price": price,
            "image": image,
            "width": whole(w.get("width"), 1, 20000, "width"),
            "height": whole(w.get("height"), 1, 20000, "height"),
        })
        if "printListing" in w:
            listing = w["printListing"]
            if (w.get("isPrint") or not isinstance(listing, dict)
                    or not isinstance(listing.get("sold"), bool)):
                raise Invalid("print listing")
            amount = listing.get("price")
            out[-1]["printListing"] = {
                "price": None if amount is None else whole(amount, 0, 10_000_000, "print price"),
                "sold": listing["sold"],
            }
    result = {}
    if note is not None:
        result["_note"] = note
    result["series"] = series
    covers = catalog.get("covers", {})
    membership = {w["id"]: w["series"] for w in out}
    if not isinstance(covers, dict) or any(
        name not in series or not isinstance(wid, str) or membership.get(wid) != name
        for name, wid in covers.items()
    ):
        raise Invalid("series cover")
    result["covers"] = covers
    if "shopOrder" in catalog:
        order = catalog["shopOrder"]
        if (not isinstance(order, list) or len(order) > len(out)
                or any(not isinstance(wid, str) or wid not in membership for wid in order)
                or len(set(order)) != len(order)):
            raise Invalid("shop order")
        result["shopOrder"] = order
    result["works"] = out
    return result


def clean_site(incoming, current, catalog):
    """Apply the editable parts of the site settings onto the current file."""
    if not isinstance(incoming, dict):
        raise Invalid("site")
    site = dict(current)
    for key in ("portrait", "homePortrait"):
        if key not in incoming:
            continue
        portrait = incoming[key]
        if not isinstance(portrait, dict):
            raise Invalid("portrait")
        image = text(portrait.get("image"), 100, "portrait image")
        position = text(portrait.get("position"), 12, "portrait position")
        if not PORTRAIT_RE.fullmatch(image) or not re.fullmatch(r"(100|[0-9]{1,2})% (100|[0-9]{1,2})%", position):
            raise Invalid("portrait image or position")
        site[key] = dict(image=image, position=position,
                         alt=text(portrait.get("alt"), 250, "portrait description"))
    if "shop" in incoming:
        shop = incoming["shop"]
        if not isinstance(shop, dict) or "shop" not in current:
            raise Invalid("shop")
        site["shop"] = {}
        for section, fields in current["shop"].items():
            changes = shop.get(section, {})
            if not isinstance(changes, dict):
                raise Invalid(section)
            cleaned = {}
            for key, previous in fields.items():
                value = changes.get(key, previous)
                if key == "enabled":
                    if not isinstance(value, bool):
                        raise Invalid(section + " availability")
                    cleaned[key] = value
                else:
                    optional = key in {"Discount", "Paper", "Slots", "Materials and pricing"}
                    limit = 160 if section == "labels" else 3000
                    cleaned[key] = text(value, limit, section + " " + key, required=not optional)
            site["shop"][section] = cleaned
    by_id = {w["id"]: w for w in catalog["works"]}

    site["homeStatement"] = text(incoming.get("homeStatement", current.get("homeStatement", current["statement"])),
                                 3000, "homepage statement")
    site["statement"] = text(incoming.get("statement"), 3000, "about statement")
    bio = incoming.get("bio")
    if not isinstance(bio, list) or len(bio) > 20:
        raise Invalid("bio")
    site["bio"] = [text(p, 3000, "bio") for p in bio if isinstance(p, str) and p.strip()]

    features = incoming.get("features")
    if not isinstance(features, list) or len(features) > 100:
        raise Invalid("features")
    site["features"] = [{
        "title": text(f.get("title"), 200, "feature", required=True),
        "where": text(f.get("where"), 200, "feature"),
        "year": text(str(f.get("year", "")), 20, "feature"),
        "url": link(f.get("url", ""), "feature link"),
    } for f in features if isinstance(f, dict)]

    c = incoming.get("contact")
    if not isinstance(c, dict):
        raise Invalid("contact")
    instagram, linkedin = c.get("instagram") or {}, c.get("linkedin") or {}
    site["contact"] = {
        "email": text(c.get("email"), 200, "email"),
        "phone": text(c.get("phone"), 40, "phone"),
        "instagram": {"handle": text(instagram.get("handle"), 80, "instagram"),
                      "url": link(instagram.get("url"), "instagram link")},
        "linkedin": {"label": text(linkedin.get("label"), 80, "linkedin"),
                     "url": link(linkedin.get("url"), "linkedin link")},
    }

    featured = incoming.get("featured")
    if not isinstance(featured, list) or len(featured) > 60:
        raise Invalid("featured")
    site["featured"] = [i for i in dict.fromkeys(featured) if i in by_id]

    hero = incoming.get("hero")
    if hero not in by_id:
        raise Invalid("splash painting")
    if hero != (current.get("hero") or {}).get("work"):
        site["hero"] = {"image": by_id[hero]["image"], "work": hero, "position": "50% 50%"}

    journal = incoming.get("journal")
    if not isinstance(journal, list) or len(journal) > 500:
        raise Invalid("photodump")
    out, seen = [], set()
    for j in journal:
        if not isinstance(j, dict) or not isinstance(j.get("image"), str) or not IMAGE_RE.match(j["image"]):
            raise Invalid("photodump image")
        if j["image"] in seen:
            raise Invalid("photodump image")
        seen.add(j["image"])
        out.append({
            "image": j["image"],
            "caption": text(j.get("caption"), 300, "caption"),
            "width": whole(j.get("width"), 1, 20000, "width"),
            "height": whole(j.get("height"), 1, 20000, "height"),
        })
    site["journal"] = out
    return site


def images_used(catalog, site):
    """Every image path the built site will ask for."""
    used = set()
    for w in catalog["works"]:
        used.add(WORKS_DIR + w["image"])
        used.add(WORKS_DIR + w["image"].replace(".jpg", "-sm.jpg"))
    for j in site.get("journal", []):
        used.add(JOURNAL_DIR + j["image"])
    hero = (site.get("hero") or {}).get("image")
    if hero:
        used.add(WORKS_DIR + hero)
    for key in ("portrait", "homePortrait"):
        portrait = (site.get(key) or {}).get("image")
        if portrait:
            used.add(PORTRAIT_DIR + portrait)
    for card in site.get("cards", []):
        if card.get("image"):
            used.add("src/assets/img/" + card["image"])
    return used


def save(token, login, payload):
    base = payload.get("base")
    if not isinstance(base, str) or not re.fullmatch(r"[0-9a-f]{40}", base):
        raise Invalid("base")
    if head_sha(token) != base:
        return None

    old_catalog = read_json(token, "content/works.json", base)
    old_site = read_json(token, "content/site.json", base)
    catalog = clean_catalog(payload.get("catalog"), old_catalog.get("_note"))
    site = clean_site(payload.get("site"), old_site, catalog)
    uploads = clean_uploads(payload)

    commit = gh("GET", f"/repos/{REPO}/git/commits/{base}", token)
    tree = gh("GET", f"/repos/{REPO}/git/trees/{commit['tree']['sha']}?recursive=1", token)
    existing = {item["path"] for item in tree["tree"] if item["type"] == "blob"}

    used = images_used(catalog, site)
    missing = sorted(used - existing - set(uploads))
    if missing:
        raise Invalid("missing image " + missing[0].rsplit("/", 1)[-1])

    entries = []
    new_works, new_site = dump(catalog), dump(site)
    if catalog != old_catalog:
        entries.append({"path": "content/works.json", "mode": "100644", "type": "blob", "content": new_works})
    if site != old_site:
        entries.append({"path": "content/site.json", "mode": "100644", "type": "blob", "content": new_site})
    for path, encoded in uploads.items():
        if path not in used:
            continue
        blob = gh("POST", f"/repos/{REPO}/git/blobs", token, {"content": encoded, "encoding": "base64"})
        entries.append({"path": path, "mode": "100644", "type": "blob", "sha": blob["sha"]})
    # images that only the removed entries used are deleted with them
    for path in sorted(images_used(old_catalog, old_site) - used):
        if path in existing and path.startswith((WORKS_DIR, JOURNAL_DIR)):
            entries.append({"path": path, "mode": "100644", "type": "blob", "sha": None})
    if not entries:
        return base

    message = text(payload.get("message") or "Update site content", 200, "message") or "Update site content"
    new_tree = gh("POST", f"/repos/{REPO}/git/trees", token, {"base_tree": commit["tree"]["sha"], "tree": entries})
    new_commit = gh("POST", f"/repos/{REPO}/git/commits", token,
                    {"message": f"{message}\n\nSaved from the site dashboard by {login}.",
                     "tree": new_tree["sha"], "parents": [base]})
    try:
        gh("PATCH", f"/repos/{REPO}/git/refs/heads/{BRANCH}", token, {"sha": new_commit["sha"], "force": False})
    except GitHubError as err:
        if err.status == 422:
            return None
        raise
    return new_commit["sha"]


# ---------------------------------------------------------------- live revision

live_cache = {"at": 0.0, "value": ""}


def clean_uploads(payload):
    files = payload.get("files") or {}
    if not isinstance(files, dict) or len(files) > 200:
        raise Invalid("files")
    for path, encoded in files.items():
        if not valid_image_path(path):
            raise Invalid("file name")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except Exception:
            raise Invalid("file") from None
        if raw[:3] != b"\xff\xd8\xff" or len(raw) > MAX_IMAGE:
            raise Invalid("file must be a JPEG under 4 MB")
    return files


def live_revision():
    if time.time() - live_cache["at"] > 10:
        try:
            request = urllib.request.Request(f"{SITE_INTERNAL}/version.txt",
                                             headers={"User-Agent": "artportfolio-admin/1.0"})
            with urllib.request.urlopen(request, timeout=3) as response:
                value = response.read(64).decode("ascii", "replace").strip()
        except Exception:
            value = ""
        live_cache.update(at=time.time(), value=value if re.fullmatch(r"[0-9a-f]{40}", value) else "")
    return live_cache["value"]


# ---------------------------------------------------------------- visits

PAGE_RE = re.compile(r"^/(?:[a-z0-9-]{1,40}(?:\.html)?)?$")
BOT_RE = re.compile(r"bot|crawl|spider|slurp|preview|monitor|scan|curl|wget|python|httpclient|headless|"
                    r"lighthouse|facebookexternalhit|go-http|okhttp|java/|libwww|feed", re.I)

db_lock = threading.Lock()
db = None
last_hit = {}


def open_db():
    global db
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DATA_DIR / "visits.db", check_same_thread=False)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("CREATE TABLE IF NOT EXISTS hits (ts INTEGER, ip TEXT, country TEXT, path TEXT, ref TEXT, ua TEXT, bot INTEGER)")
    db.execute("CREATE INDEX IF NOT EXISTS hits_ts ON hits (ts)")
    db.commit()


def prune():
    with db_lock:
        db.execute("DELETE FROM hits WHERE ts < ?", (int(time.time()) - KEEP_DAYS * 86400,))
        db.commit()


def record_hit(headers):
    path = (headers.get("X-Hit-Path") or "").split("?", 1)[0][:200]
    if not PAGE_RE.match(path):
        return
    ip = (headers.get("X-Hit-IP") or "")[:45]
    if not ip:
        return  # not a visitor: the container health check, or something that did not come through Cloudflare
    ua = (headers.get("X-Hit-UA") or "")[:300]
    ref = (headers.get("X-Hit-Referer") or "")[:300]
    if ref.startswith(("https://jakemerioles.com", "https://www.jakemerioles.com")):
        ref = ""
    now = time.time()
    with db_lock:
        # "/" is served by an internal hop to /index.html, which nginx copies here twice
        if last_hit.get("key") == (ip, path, ua) and now - last_hit.get("at", 0) < 2:
            return
        last_hit.update(key=(ip, path, ua), at=now)
    row = (int(now), ip, (headers.get("X-Hit-Country") or "")[:2],
           path, ref, ua, 1 if (not ua or BOT_RE.search(ua)) else 0)
    with db_lock:
        db.execute("INSERT INTO hits VALUES (?,?,?,?,?,?,?)", row)
        db.commit()


def visitors(days, offset_minutes):
    days = max(1, min(days, KEEP_DAYS))
    shift = max(-840, min(offset_minutes, 840)) * 60  # seconds to add to UTC for the viewer's clock
    now = int(time.time())
    today = (now + shift) // 86400
    since = (today - days + 1) * 86400 - shift
    with db_lock:
        daily = db.execute(
            "SELECT (ts + ?) / 86400 AS day, COUNT(*), COUNT(DISTINCT ip) FROM hits "
            "WHERE ts >= ? AND bot = 0 GROUP BY day", (shift, since)).fetchall()
        pages = db.execute(
            "SELECT path, COUNT(*) AS n, COUNT(DISTINCT ip) FROM hits WHERE ts >= ? AND bot = 0 "
            "GROUP BY path ORDER BY n DESC LIMIT 12", (since,)).fetchall()
        total = db.execute(
            "SELECT COUNT(*), COUNT(DISTINCT ip) FROM hits WHERE ts >= ? AND bot = 0", (since,)).fetchone()
        recent = db.execute(
            "SELECT ts, ip, country, path, ref, ua FROM hits WHERE bot = 0 ORDER BY ts DESC LIMIT 300").fetchall()
    counts = {day: (views, people) for day, views, people in daily}
    return {
        "days": [{"day": (today - i) * 86400, "views": counts.get(today - i, (0, 0))[0],
                  "people": counts.get(today - i, (0, 0))[1]} for i in range(days - 1, -1, -1)],
        "views": total[0], "people": total[1],
        "pages": [{"path": p, "views": n, "people": u} for p, n, u in pages],
        "recent": [{"ts": ts, "ip": ip, "country": country, "path": path, "ref": ref, "ua": ua}
                   for ts, ip, country, path, ref, ua in recent],
    }


# ---------------------------------------------------------------- HTTP

CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
       "img-src 'self' blob: https://raw.githubusercontent.com; form-action 'self'; "
       "frame-ancestors 'none'; base-uri 'none'")
STATIC_TYPES = {".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                ".svg": "image/svg+xml", ".html": "text/html; charset=utf-8"}


class Base(BaseHTTPRequestHandler):
    server_version = "admin"
    sys_version = ""
    timeout = 60

    def log_message(self, *args):
        pass

    def send(self, status, body=b"", content_type="text/plain; charset=utf-8", headers=()):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Robots-Tag", "noindex")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, status, data):
        self.send(status, json.dumps(data, ensure_ascii=False), "application/json; charset=utf-8")


class Hits(Base):
    """Private listener: nginx copies each page request here."""

    def do_GET(self):
        try:
            record_hit(self.headers)
        except Exception as err:  # never let a bad row disturb the site
            print("hit error:", err, flush=True)
        self.send(204)

    do_POST = do_GET


class Admin(Base):
    workspace = None

    def cookie(self, name):
        for part in (self.headers.get("Cookie") or "").split(";"):
            key, _, value = part.strip().partition("=")
            if key == name:
                return value
        return ""

    def redirect(self, where, cookies=()):
        self.send(302, headers=[("Location", where)] + [("Set-Cookie", c) for c in cookies])

    def page(self, name):
        self.send(200, (STATIC / name).read_bytes(), STATIC_TYPES[".html"])

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        path, query = url.path, urllib.parse.parse_qs(url.query)
        if path == "/healthz":
            return self.send(200, "ok")
        if path.startswith("/static/"):
            file = STATIC / path[len("/static/"):]
            if file.parent == STATIC and file.suffix in STATIC_TYPES and file.is_file():
                return self.send(200, file.read_bytes(), STATIC_TYPES[file.suffix])
            return self.send(404)
        if path == "/login":
            return self.login()
        if path == "/callback":
            return self.callback(query)

        sid = self.cookie("sid")
        session = get_session(sid)
        if path == "/":
            return self.page("index.html" if session else "login.html")
        if not path.startswith("/api/"):
            return self.send(404)
        if not session:
            return self.json(401, {"error": "signed out"})
        try:
            if self.workspace:
                if path == "/api/state":
                    return self.json(200, self.workspace.dashboard_state())
                if path == "/api/live":
                    return self.json(200, {"live": live_revision()})
                if path.startswith("/api/image/"):
                    image = self.workspace.image(path.removeprefix("/api/image/"))
                    return self.send(404) if image is None else self.send(200, image, "image/jpeg")
            if path == "/api/state":
                sha = head_sha(session["token"])
                return self.json(200, {
                    "user": session["login"], "repo": REPO, "sha": sha, "live": live_revision(),
                    "catalog": read_json(session["token"], "content/works.json", sha),
                    "site": read_json(session["token"], "content/site.json", sha),
                })
            if path == "/api/live":
                return self.json(200, {"sha": head_sha(session["token"]), "live": live_revision()})
            if path == "/api/visitors":
                days = int(query.get("days", ["30"])[0])
                offset = int(query.get("tz", ["0"])[0])
                return self.json(200, visitors(days, offset))
        except Invalid as err:
            return self.json(400, {"error": str(err)})
        except GitHubError as err:
            return self.json(502, {"error": str(err)})
        except ValueError:
            return self.json(400, {"error": "bad request"})
        self.send(404)

    do_HEAD = do_GET

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        # browsers attach Origin to every cross-site POST; the custom header cannot be sent by a plain form
        if self.headers.get("Origin") != PUBLIC_URL or self.headers.get("X-Requested-With") != "dashboard":
            return self.json(403, {"error": "forbidden"})
        sid = self.cookie("sid")
        if path == "/logout":
            drop_session(sid)
            return self.send(204, headers=[("Set-Cookie", f"sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax{SECURE}")])
        session = get_session(sid)
        if not session:
            return self.json(401, {"error": "signed out"})
        if path != "/api/save":
            return self.send(404)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if not 0 < length <= MAX_BODY:
            return self.json(413, {"error": "too large"})
        try:
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise Invalid("request")
            if self.workspace:
                if payload.get("publish") is not True:
                    raise Invalid("Refresh the dashboard to use Save and publish.")
                result = self.workspace.publish(payload)
                if result is None:
                    return self.json(409, {"error": "changed elsewhere"})
                return self.json(200, result)
            sha = save(session["token"], session["login"], payload)
        except Invalid as err:
            return self.json(400, {"error": str(err)})
        except (ValueError, AttributeError, TypeError, KeyError):
            return self.json(400, {"error": "bad request"})
        except GitHubError as err:
            return self.json(502, {"error": str(err)})
        if sha is None:
            return self.json(409, {"error": "changed elsewhere"})
        self.json(200, {"sha": sha, "live": live_revision()})

    # ---- sign-in

    def login(self):
        if not CLIENT_ID or not CLIENT_SECRET:
            return self.send(503, "Sign-in is not set up yet.")
        state = secrets.token_urlsafe(24)
        now = time.time()
        with lock:
            for key in [k for k, t in pending_states.items() if t < now]:
                del pending_states[key]
            pending_states[state] = now + 600
        params = {"client_id": CLIENT_ID, "redirect_uri": f"{PUBLIC_URL}/callback", "state": state}
        if SCOPE:
            params["scope"] = SCOPE
        self.redirect(f"{GITHUB_WEB}/login/oauth/authorize?{urllib.parse.urlencode(params)}",
                      [f"st={state}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax{SECURE}"])

    def callback(self, query):
        state = query.get("state", [""])[0]
        code = query.get("code", [""])[0]
        with lock:
            known = pending_states.pop(state, 0) > time.time()
        clear = f"st=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax{SECURE}"
        if not known or not code or not secrets.compare_digest(state, self.cookie("st")):
            return self.redirect("/?e=1", [clear])
        try:
            answer = http_json("POST", f"{GITHUB_WEB}/login/oauth/access_token", form={
                "client_id": CLIENT_ID, "client_secret": CLIENT_SECRET, "code": code,
                "redirect_uri": f"{PUBLIC_URL}/callback"})
            token = (answer or {}).get("access_token")
            if not token:
                return self.redirect("/?e=1", [clear])
            login = gh("GET", "/user", token)["login"]
            allowed = can_push(token)
        except (GitHubError, KeyError, TypeError) as err:
            print("sign-in failed:", err, flush=True)
            return self.redirect("/?e=1", [clear])
        if not allowed:
            print(f"refused: {login} cannot push", flush=True)
            return self.redirect("/?e=2", [clear])
        sid = new_session(login, token)
        print(f"signed in: {login}", flush=True)
        self.redirect("/", [clear, f"sid={sid}; Path=/; Max-Age={SESSION_HOURS * 3600}; HttpOnly; SameSite=Lax{SECURE}"])


def housekeeping():
    while True:
        try:
            prune()
        except Exception as err:
            print("prune error:", err, flush=True)
        time.sleep(6 * 3600)


def main():
    open_db()
    threading.Thread(target=housekeeping, daemon=True).start()
    hits = ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("HITS_PORT", "8001"))), Hits)
    threading.Thread(target=hits.serve_forever, daemon=True).start()
    admin = ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8000"))), Admin)
    print("dashboard listening", flush=True)
    admin.serve_forever()


if __name__ == "__main__":
    main()
