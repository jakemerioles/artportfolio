"""Start the dashboard on loopback without starting the NAS visit recorder."""
import os
import socket
from pathlib import Path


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
            print("Saving changes commits them to GitHub.")
        try:
            dashboard.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
