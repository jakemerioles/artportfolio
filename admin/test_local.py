"""Exercise one-click publishing with a disposable local Git remote."""
import base64
from html import escape
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import local
import server


class PublishTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.ws = local.Workspace(root)
        self.git = self.ws.git
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Dashboard test")
        self.git("config", "user.email", "test@example.org")
        self.git("config", "commit.gpgsign", "false")
        self.git("init", "--bare", "remote.git")
        self.git("remote", "add", "origin", "remote.git")
        for name in ("works.json", "site.json"):
            source = Path(__file__).resolve().parents[1] / "content" / name
            dest = root / "content" / name
            dest.parent.mkdir(exist_ok=True)
            dest.write_bytes(source.read_bytes())
        state = self.ws.state()
        for path in server.images_used(state["catalog"], state["site"]):
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).touch()
        self.git("add", "content", "src")
        self.git("commit", "-m", "Initial")
        self.git("push", "origin", "main")
        (root / "unrelated.txt").write_text("Leave staged")
        self.git("add", "unrelated.txt")
        self.payload = dict(base=state["sha"], catalog=state["catalog"],
                            site={**state["site"], "hero": state["site"]["hero"]["work"]})
        self.payload["site"]["statement"] = "Updated statement"
        self.fail_push = False

    def run_git(self, *args):
        if args[:2] == ("remote", "get-url"):
            return f"https://github.com/{server.REPO}.git"
        if args[0] == "push" and self.fail_push:
            raise server.Invalid("Push failed")
        return self.git(*args)

    def publish(self):
        with patch.object(self.ws, "git", self.run_git), patch.object(server, "live_revision", return_value=""):
            return self.ws.publish(self.payload)

    def test_independent_portraits(self):
        import runpy
        portrait = dict(image="artist-profile-test.jpg", position="40% 70%", alt="Jake & easel")
        path = server.PORTRAIT_DIR + portrait["image"]
        data = b"\xff\xd8\xffportrait"
        about = self.payload["site"]["portrait"].copy()
        self.payload["site"]["homePortrait"] = portrait
        self.payload["files"] = {path: base64.b64encode(data).decode()}
        self.assertFalse(self.publish()["pending"])
        self.assertEqual(self.ws.image(path), data)
        self.assertIsNone(self.ws.image(server.PORTRAIT_DIR + "../artist-profile.jpg"))
        build = runpy.run_path(str(Path(__file__).resolve().parents[1] / "build.py"))
        build["site"].update(self.ws.state()["site"])
        build["render_pages"].__globals__["DIST"] = self.ws.root
        build["render_pages"]()
        for name, photo in (("index.html", portrait), ("artist.html", about)):
            html = (self.ws.root / name).read_text(encoding="utf-8")
            self.assertIn(f'src="assets/img/{photo["image"]}"', html)
            self.assertIn("object-position: " + photo["position"], html)
            self.assertIn(escape(photo["alt"]), html)

    def test_upload_and_retry(self):
        image = "dashboard-test.jpg"
        path = server.JOURNAL_DIR + image
        self.payload["files"] = {path: base64.b64encode(b"\xff\xd8\xfftest").decode()}
        self.payload["site"]["journal"].append(dict(image=image, caption="", width=1, height=1))
        self.fail_push = True
        result = self.publish()
        self.assertTrue(result["pending"])
        self.assertTrue(self.ws.pending.exists())
        self.assertEqual(self.ws.state()["site"]["statement"], "Updated statement")
        self.assertIsNone(self.publish())
        self.fail_push = False
        self.payload.update(base=result["sha"], files={})
        result = self.publish()
        self.assertFalse(result["pending"])
        self.assertEqual(result["revision"], self.git("rev-parse", "origin/main"))
        self.assertEqual(self.git("diff", "--cached", "--name-only"), "unrelated.txt")
        self.assertEqual(self.git("ls-tree", "--name-only", "origin/main", path), path)
        self.assertEqual(json.loads(self.git("show", "origin/main:content/site.json")), self.ws.state()["site"])

    def test_unpublished_commit_is_not_pushed(self):
        self.git("commit", "-m", "Private local edit")
        with self.assertRaisesRegex(server.Invalid, "history differ"):
            self.publish()
        self.assertEqual(self.payload["base"], self.ws.state()["sha"])

    def test_shop_requires_gallery_membership(self):
        self.payload["catalog"]["works"][0].update(series="", forSale=True)
        with self.assertRaisesRegex(server.Invalid, "work series"):
            self.publish()

    def test_shop_settings(self):
        import runpy
        build = runpy.run_path(str(Path(__file__).resolve().parents[1] / "build.py"))
        shop = self.payload["site"]["shop"]
        original = self.payload["catalog"]["works"][0]
        original.update(forSale=True, isPrint=False, sold=False)
        for key in ("originals", "prints", "commissions"):
            shop[key]["enabled"] = False
        shop["terms"]["Returns"] = "Updated <terms>"
        shop["labels"]["Returns"] = "Exchanges & returns"
        shop["labels"]["Prints"] = "Art prints"
        shop["prints"]["Discount"] = ""
        shop["commissions"]["Slots"] = "Slot 1: Open"
        self.assertFalse(self.publish()["pending"])
        state = self.ws.state()
        self.assertEqual(shop, state["site"]["shop"])
        build["site"].update(state["site"])
        build["works"][:] = state["catalog"]["works"]
        pages = build["page_shop"]()
        self.assertIn("Updated &lt;terms&gt;", pages["terms"])
        self.assertIn("Exchanges &amp; returns", pages["terms"])
        self.assertEqual(pages["prints_label"], "Art prints")
        for key in ("originals", "prints", "commissions"):
            self.assertIn(escape(shop[key]["Paused message"]), pages[key])
            self.assertNotIn("data-work=", pages[key])
            self.assertNotIn("mailto:", pages[key])
        build["site"]["shop"]["originals"]["enabled"] = True
        build["site"]["shop"]["prints"]["enabled"] = True
        build["site"]["shop"]["commissions"]["enabled"] = True
        self.assertNotIn("<strong>", build["page_shop"]()["prints"])
        self.assertEqual(build["page_shop"]()["commissions"].count('class="slot-open"'), 1)
        self.assertIn('data-work="' + original["id"] + '"', build["page_shop"]()["originals"])

    def test_original_and_print_coexist(self):
        import runpy
        build = runpy.run_path(str(Path(__file__).resolve().parents[1] / "build.py"))
        work = self.payload["catalog"]["works"][0]
        work.update(forSale=True, isPrint=False, sold=True, price=250,
                    printListing={"price": 25, "sold": False})
        self.assertFalse(self.publish()["pending"])
        build["works"][:] = self.ws.state()["catalog"]["works"]
        original, variant = list(build["shop_listings"](build["works"][:1]))
        self.assertEqual((original["sold"], original["price"]), (True, 250))
        self.assertEqual((variant["sold"], variant["price"]), (False, 25))
        shop = build["page_shop"]()
        self.assertIn(f'data-work="{original["id"]}"', shop["originals"])
        self.assertIn(f'data-work="{variant["id"]}"', shop["prints"])
        original["forSale"] = False
        self.assertEqual(list(build["shop_listings"]([original])), [variant])

    def test_shop_order_is_independent(self):
        import runpy
        build = runpy.run_path(str(Path(__file__).resolve().parents[1] / "build.py"))
        catalog = self.payload["catalog"]
        items = catalog["works"][:6]
        for i, work in enumerate(items):
            work.pop("printListing", None)
            work.update(forSale=True, isPrint=i >= 2, medium="Digital" if i >= 4 else "Oil")
        catalog["shopOrder"] = [w["id"] for w in reversed(items)]
        self.assertFalse(self.publish()["pending"])
        saved = self.ws.state()["catalog"]
        self.assertEqual(saved["shopOrder"], catalog["shopOrder"])
        self.assertEqual([w["id"] for w in saved["works"]], [w["id"] for w in build["works"]])
        build["works"][:] = saved["works"]
        gallery, home = build["page_gallery"](), build["page_home"]()
        build["catalog"].update(saved)
        shop = build["page_shop"]()
        for offset, key in [(0, "originals"), (2, "prints"), (4, "prints")]:
            first, second = items[offset:offset+2]
            self.assertLess(shop[key].index(f'data-work="{second["id"]}"'),
                            shop[key].index(f'data-work="{first["id"]}"'))
        self.assertEqual(build["page_gallery"](), gallery)
        self.assertEqual(build["page_home"](), home)
        for invalid in [["unknown-work-id"], [items[0]["id"]] * 2]:
            with self.assertRaisesRegex(server.Invalid, "shop order"):
                server.clean_catalog({**catalog, "shopOrder": invalid}, None)

    def test_batch_sale_preserves_gallery_and_covers(self):
        import runpy
        build = runpy.run_path(str(Path(__file__).resolve().parents[1] / "build.py"))
        items = self.payload["catalog"]["works"]
        gallery = build["page_gallery"]()
        home = build["page_home"]()
        for work in items[:2]:
            work.update(price=95, isPrint=True, sold=False, forSale=True)
        self.assertFalse(self.publish()["pending"])
        saved = self.ws.state()["catalog"]["works"]
        self.assertEqual([w["id"] for w in saved], [w["id"] for w in build["works"]])
        build["works"][:] = saved
        self.assertEqual(build["page_gallery"](), gallery)
        self.assertEqual(build["page_home"](), home)
        shop = build["page_shop"]()
        for item in saved[:2]:
            key = 'data-work="' + item["id"] + '"'
            self.assertEqual(shop["prints"].count(key), 1)
            self.assertNotIn(key, shop["originals"])
        self.assertIn("$95", shop["prints"])
        saved[0]["sold"] = True
        self.assertIn("Sold", build["page_shop"]()["prints"])
        saved[1]["forSale"] = False
        self.assertNotIn(key, build["page_shop"]()["prints"])
        self.assertEqual(build["page_gallery"](), gallery)


if __name__ == "__main__":
    unittest.main()
