"""Windows desktop launcher for the gallery preview and local dashboard."""
import ctypes
import http.client
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
PYTHON = Path(sys.executable).with_name("python.exe")
CODE = Path(os.environ["LOCALAPPDATA"]) / "Programs/Microsoft VS Code/Code.exe"
CHATGPT = r"shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App"
HOST = "127.0.0.1"


def start(*args, env=None):
    return subprocess.Popen(args, cwd=ROOT, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)


def ready(port, marker):
    conn = http.client.HTTPConnection(HOST, port, timeout=.4)
    try:
        try:
            conn.connect()
        except (ConnectionRefusedError, TimeoutError):
            return False
        conn.sock.settimeout(3)
        conn.request("GET", "/")
        response = conn.getresponse()
        if response.status != 200 or marker not in response.read(65536):
            raise RuntimeError(f"Port {port} is serving another page. Check it before trying again.")
        return True
    finally:
        conn.close()


def watcher_running():
    # An existing VS Code build task can already be watching this workspace.
    command = """Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
        Where-Object { $_.CommandLine -like '*watch.py*' } |
        ForEach-Object { $_.CommandLine }"""
    processes = subprocess.check_output(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
        creationflags=subprocess.CREATE_NO_WINDOW, text=True, timeout=15)
    return str(ROOT / "watch.py").lower() in processes.replace("/", "\\").lower()


def live_server(port):
    extensions = Path.home() / ".vscode/extensions"
    module = max(extensions.glob("ritwickdey.liveserver-*/node_modules/live-server/index.js"),
                 key=lambda path: path.stat().st_mtime, default=None)
    if not module or not CODE.exists():
        raise RuntimeError("Install VS Code and the Live Server extension by Ritwick Dey.")
    # Use the same engine as Go Live, bound only to this computer.
    script = """require(process.argv[1]).start({
        root: require('path').resolve('dist'), host: '127.0.0.1',
        port: Number(process.argv[2]), open: false, wait: 100
    })"""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GITHUB_")}
    return start(CODE, "-e", script, module, str(port), env=dict(env, ELECTRON_RUN_AS_NODE="1"))


def launch():
    services = {5500: b'class="series-cards"', 8000: b'/static/admin.css'}
    running = {port: ready(port, marker) for port, marker in services.items()}
    if not watcher_running():
        watcher = start(PYTHON, ROOT / "watch.py")
        for _ in range(100):
            if watcher.poll() is not None:
                raise RuntimeError("The gallery watcher stopped. Run py -3 watch.py to see the error.")
            if (ROOT / "dist/index.html").exists():
                break
            time.sleep(.15)
    if not running[5500]:
        live_server(5500)
    if not running[8000]:
        start(PYTHON, ROOT / "admin/local.py")
    for port, marker in services.items():
        for _ in range(20):
            if ready(port, marker):
                break
            time.sleep(.2)
        else:
            raise RuntimeError(f"Server on port {port} did not start.")
    for port in services:
        os.startfile(f"http://{HOST}:{port}/")
    start(CODE, ROOT)
    os.startfile(CHATGPT)


if __name__ == "__main__":
    mutex = ctypes.windll.kernel32.CreateMutexW(None, False, "Local\\JakeMeriolesGalleryLauncher")
    if ctypes.windll.kernel32.GetLastError() != 183:
        try:
            launch()
        except Exception as error:
            ctypes.windll.user32.MessageBoxW(None, str(error), "Gallery startup", 16)
