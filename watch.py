"""Keep dist current for VS Code Live Server without restarting the server."""
import runpy
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ASSETS = ROOT / "src/assets"
DIST = ROOT / "dist"


def snapshot(folder):
    return {p.relative_to(folder): p.stat().st_mtime_ns
            for p in folder.rglob("*") if p.is_file()}


def watch():
    # The desktop launcher and VS Code folder-open task can start together.
    if sys.platform == "win32":
        import ctypes
        import hashlib
        key = hashlib.sha256(str(ROOT).lower().encode()).hexdigest()
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateMutexW.restype = ctypes.c_void_p
        mutex = kernel.CreateMutexW(None, False, "Local\\GalleryWatch-" + key)
        if not mutex:
            raise ctypes.WinError(ctypes.get_last_error())
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            print("Gallery watcher already running.")
            return
    DIST.mkdir(exist_ok=True)
    output = DIST / "assets"
    previous = snapshot(output)
    pages = None
    while True:
        try:
            assets = snapshot(ASSETS)
            for path in previous.keys() - assets.keys():
                (output / path).unlink(missing_ok=True)
            for path, stamp in assets.items():
                if previous.get(path) != stamp:
                    (output / path).parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(ASSETS / path, output / path)
            previous = assets

            script = ROOT / "build.py"
            current = (script.stat().st_mtime_ns, snapshot(ROOT / "content"),
                       snapshot(ROOT / "src/templates"))
            if current != pages:
                pages = current
                # Reload both the generator and its JSON inputs on every edit.
                runpy.run_path(str(script))["render_pages"](preview=True)
                print("Live Server preview ready", flush=True)
        except Exception as error:
            print(f"Preview error: {error}", flush=True)
        time.sleep(0.35)


if __name__ == "__main__":
    try:
        watch()
    except KeyboardInterrupt:
        pass
