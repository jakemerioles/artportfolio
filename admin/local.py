"""Start the dashboard on loopback without starting the NAS visit recorder."""
import base64
import hashlib
import json
import os
import socket
import threading
from pathlib import Path


class Workspace:
    """Local editing behind the same dashboard sign-in as GitHub editing."""
    def __init__(self, root):
        self.root = root
        self.lock = threading.RLock()

    def state(self):
        with self.lock:
            catalog, site = [(self.root / "content" / name).read_bytes()
                             for name in ("works.json", "site.json")]
            revision = hashlib.sha256(catalog + b"\0" + site).hexdigest()
            return dict(local=True, sha=revision, live=revision,
                        catalog=json.loads(catalog), site=json.loads(site))

    def image(self, path):
        import server
        folder, _, name = path.rpartition("/")
        if folder + "/" not in (server.WORKS_DIR, server.JOURNAL_DIR) or not server.IMAGE_RE.fullmatch(name):
            return None
        file = self.root / path
        return file.read_bytes() if file.is_file() else None

    def save(self, payload):
        import server
        with self.lock:
            old = self.state()
            if payload.get("base") != old["sha"]:
                return None
            catalog = server.clean_catalog(payload.get("catalog"), old["catalog"].get("_note"))
            site = server.clean_site(payload.get("site"), old["site"], catalog)
            uploads = server.clean_uploads(payload)
            used = server.images_used(catalog, site)
            for path in used:
                if path not in uploads and not (self.root / path).is_file():
                    raise server.Invalid("missing image " + Path(path).name)
            changes = {self.root / path: base64.b64decode(data)
                       for path, data in uploads.items() if path in used}
            for name, data in (("works", catalog), ("site", site)):
                changes[self.root / "content" / (name + ".json")] = (server.dump(data) + "\n").encode()
            try:
                for file, data in changes.items():
                    file.with_suffix(".tmp").write_bytes(data)
                for file in changes:
                    file.with_suffix(".tmp").replace(file)
            except OSError as exc:
                raise server.Invalid("Could not save local files") from exc
            return self.state()["sha"]


def load_windows_settings():
    """Pick up setx values even when VS Code predates the change."""
    import winreg

    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
        for name in ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_SCOPE"):
            if os.environ.get(name):
                continue
            try:
                value, _ = winreg.QueryValueEx(key, name)
            except FileNotFoundError:
                continue
            os.environ[name] = value


def main():
    if os.name == "nt":
        load_windows_settings()
    os.environ["PUBLIC_URL"] = "http://127.0.0.1:8000"
    os.environ["SITE_INTERNAL"] = "http://127.0.0.1:5500"
    os.environ["DATA_DIR"] = str(Path.home() / ".artportfolio" / "admin-local")
    import server

    server.Admin.workspace = Workspace(Path(__file__).resolve().parents[1])
    with server.ThreadingHTTPServer(("127.0.0.1", 8000), server.Admin, bind_and_activate=False) as dashboard:
        if os.name == "nt":
            dashboard.allow_reuse_address = False
            dashboard.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            dashboard.server_bind()
            dashboard.server_activate()
        except OSError as error:
            raise SystemExit(f"Cannot start dashboard on port 8000: {error}") from error
        server.open_db()
        print("Dashboard at http://127.0.0.1:8000 — Ctrl+C to stop.")
        if not server.CLIENT_ID or not server.CLIENT_SECRET:
            print("GitHub sign-in needs GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET.")
        else:
            print("Saving edits local files. Use /?github=1 to edit GitHub instead.")
        try:
            dashboard.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
