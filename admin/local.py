"""Start the dashboard on loopback without starting the NAS visit recorder."""
import base64
import hashlib
import json
import os
import socket
import subprocess
import threading
from pathlib import Path


class Workspace:
    """Local editing behind the same dashboard sign-in as GitHub editing."""
    def __init__(self, root):
        self.root = root
        self.lock = threading.RLock()
        self.pending = root / ".git" / "dashboard-publish.json"

    def git(self, *args):
        import server
        try:
            return subprocess.run(
                ["git", *args], cwd=self.root, check=True, capture_output=True,
                text=True, encoding="utf-8", errors="replace", timeout=90,
                env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never"},
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            ).stdout.strip()
        except (OSError, subprocess.SubprocessError) as error:
            raise server.Invalid(f"Git {args[0]} failed. Check GitHub access and retry.") from error

    def dashboard_state(self):
        import server
        with self.lock:
            return dict(self.state(), publish=True, pending=self.pending.exists(),
                        revision=self.git("rev-parse", "HEAD"), live=server.live_revision())

    def publish(self, payload):
        """Save the dashboard files and push only the commit made for these edits."""
        import server
        with self.lock:
            old = self.state()
            if payload.get("base") != old["sha"]:
                return None
            branch = server.BRANCH
            url = f"https://github.com/{server.REPO}.git"
            if (self.git("branch", "--show-current") != branch or
                    self.git("remote", "get-url", "origin") != url or
                    self.git("remote", "get-url", "--push", "--all", "origin") != url):
                raise server.Invalid(f"Switch to {server.REPO} on {branch} before saving.")
            head = self.git("rev-parse", "HEAD")
            previous = json.loads(self.pending.read_text()) if self.pending.exists() else {}
            remote = self.git("ls-remote", "--exit-code", "origin", f"refs/heads/{branch}").split()[0]
            if remote != head and not (previous.get("commit") == head and previous.get("base") == remote):
                raise server.Invalid("Local and GitHub history differ. Sync main in VS Code before saving.")
            if previous and previous["sha"] != old["sha"]:
                raise server.Invalid("Local files changed since the failed save. Review them in VS Code.")

            uploads = server.clean_uploads(payload)
            paths = {"content/site.json", "content/works.json", *previous.get("files", [])}
            paths.update(uploads)
            if self.git("diff", "--cached", "--name-only", "--", *sorted(paths)):
                raise server.Invalid("Unstage dashboard files in VS Code before saving.")
            sha = self.save(payload, uploads)
            if sha is None:
                return None
            state = self.state()
            used = server.images_used(state["catalog"], state["site"])
            pending = dict(sha=sha, base=remote, files=sorted(paths & used))
            result = dict(sha=sha, live="", pending=True)
            try:
                self.pending.write_text(json.dumps(pending))
                # Intent-to-add lets commit --only include new JPEGs without
                # picking up unrelated staged changes from the editor.
                if pending["files"]:
                    self.git("add", "-N", "--", *pending["files"])
                scope = ["content/site.json", "content/works.json", *pending["files"]]
                if self.git("diff", "--name-only", "HEAD", "--", *scope):
                    parent = head
                    self.git("commit", "--only", "-m", "Update site content", "--", *scope)
                    head = self.git("rev-parse", "HEAD")
                    if (self.git("show", "-s", "--format=%P", head) != parent or
                            set(self.git("diff", "--name-only", parent, head).splitlines()) - set(scope)):
                        raise server.Invalid("Git history changed. Review the local commit before publishing.")
                pending["commit"] = head
                self.pending.write_text(json.dumps(pending))
                if head != remote:
                    self.git("push", "origin", f"{head}:refs/heads/{branch}")
                self.pending.unlink()
            except (server.Invalid, OSError) as error:
                result["warning"] = f"Saved locally. {error}"
                return result
            return dict(sha=sha, revision=head, live=server.live_revision(), pending=False)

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

    def save(self, payload, uploads=None):
        import server
        with self.lock:
            old = self.state()
            if payload.get("base") != old["sha"]:
                return None
            catalog = server.clean_catalog(payload.get("catalog"), old["catalog"].get("_note"))
            site = server.clean_site(payload.get("site"), old["site"], catalog)
            if uploads is None:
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
    os.environ["SITE_INTERNAL"] = "https://jakemerioles.com"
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
            print("Save updates local files and publishes dashboard edits to GitHub.")
        try:
            dashboard.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
