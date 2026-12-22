"""Keep dist current for VS Code Live Server without restarting the server."""
import runpy
import shutil
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ASSETS = ROOT / "src/assets"
DIST = ROOT / "dist"


def snapshot(folder):
    return {p.relative_to(folder): p.stat().st_mtime_ns
            for p in folder.rglob("*") if p.is_file()}


def watch():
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
