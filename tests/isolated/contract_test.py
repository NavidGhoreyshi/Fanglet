"""Offline contract checks for the allowlisted popup and site framework."""
import base64
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import warnings
from pathlib import Path
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from framework import build, site

FIXTURES = ROOT / "tests/isolated/fixtures"
BUILDS = ROOT / "build"
CSP = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';"


def snapshot_tree(root):
    if not root.exists():
        return None
    entries = []
    for path in sorted(root.rglob("*"), key=lambda item: str(item)):
        relative = str(path.relative_to(root))
        entries.append((relative, None if path.is_dir() else path.read_bytes()))
    return entries


def pair_bytes(output, archive):
    return snapshot_tree(output), archive.read_bytes()


def unpacked_files(output):
    return {path.name: path.read_bytes() for path in output.iterdir()}


class OutputIntegrity(unittest.TestCase):
    def assert_zip(self, archive, files):
        with ZipFile(archive) as bundle:
            self.assertEqual(bundle.namelist(), sorted(files))
            self.assertEqual(bundle.comment, b"")
            for item in bundle.infolist():
                self.assertEqual(item.date_time, (1980, 1, 1, 0, 0, 0))
                self.assertEqual(item.external_attr, 0o100644 << 16)
                self.assertEqual(item.create_system, 3)
                self.assertEqual(item.compress_type, ZIP_DEFLATED)
                self.assertEqual((item.extra, item.comment), (b"", b""))
                self.assertEqual(bundle.read(item), files[item.filename])

    def test_built_extensions_are_complete_and_permitted(self):
        specs = {
            "integer-session": dict(permissions=[], data=None, field=""),
            "integer-storage": dict(permissions=["storage"], data=None, field=""),
            "snapshot-session": dict(permissions=[], data="library.json", field=""),
            "snapshot-full": dict(permissions=["storage"], data="library.json", field=""),
            "snapshot-field": dict(permissions=["storage"], data="library.json", field="query"),
            "resident-plain": dict(permissions=[], data="library.json", field=""),
            "snapshot-worker": dict(permissions=["storage"], data=None, field=""),
            "resident-worker": dict(permissions=[], data=None, field=""),
        }
        forbidden = ("host_permissions", "externally_connectable", "web_accessible_resources",
                     "optional_permissions", "commands", "omnibox")
        for name, spec in specs.items():
            with self.subTest(build=name):
                output = BUILDS / name
                archive = BUILDS / (name + ".zip")
                build.validate_output(output, archive, verify_pair=True)
                files = unpacked_files(output)
                expected_files = {"manifest.json", "popup.html", "popup.js", "host.js", "style.css",
                                  "core.wasm", "fanglet-LICENSE.txt", "THIRD_PARTY_NOTICES.txt", build.RECORD}
                if spec["data"]:
                    expected_files.add(spec["data"])
                if name.endswith("-worker"):
                    expected_files.add("worker.js")
                if name == "resident-worker":
                    expected_files.add("content.js")
                self.assertEqual(files.keys(), expected_files)
                self.assert_zip(archive, files)
                for source, target in (("LICENSE", "fanglet-LICENSE.txt"),
                                       ("THIRD_PARTY_NOTICES.txt", "THIRD_PARTY_NOTICES.txt")):
                    self.assertEqual(files[target], (ROOT / source).read_bytes())
                manifest = json.loads(files["manifest.json"])
                self.assertEqual(manifest["manifest_version"], 3)
                self.assertEqual(manifest["action"], {"default_popup": "popup.html"})
                self.assertEqual(manifest["permissions"], spec["permissions"])
                self.assertEqual(manifest["content_security_policy"], {"extension_pages": CSP})
                for key in forbidden:
                    self.assertNotIn(key, manifest)
                page = files["popup.html"].decode("utf-8")
                self.assertIn('lang="en"', page)
                self.assertIn(f'data-field="{spec["field"]}"', page)
                self.assertIn(f'data-source="{spec["data"] or ""}"', page)
                if spec["data"]:
                    self.assertEqual(files[spec["data"]], (FIXTURES / "library.json").read_bytes())
                else:
                    self.assertNotIn("library.json", files)
                self.assertTrue(files["core.wasm"].startswith(b"\0asm\x01\0\0\0"))
                if name == "snapshot-field":
                    self.assertEqual(files["style.css"], (FIXTURES / "custom.css").read_bytes())
                else:
                    self.assertEqual(files["style.css"], (ROOT / "framework/style.css").read_bytes())
                resident = name.startswith("resident-")
                if resident:
                    self.assertEqual(files["host.js"], b"export * from './popup.js?host'\n")
                    self.assertTrue(files["popup.js"].startswith((ROOT / "framework/host.js").read_bytes()))
                else:
                    self.assertEqual(files["host.js"], (ROOT / "framework/host.js").read_bytes())
                    self.assertEqual(files["popup.js"], (ROOT / "framework/popup.js").read_bytes())
                worker = name.endswith("-worker")
                if worker:
                    self.assertEqual(manifest["background"],
                                     {"service_worker": "worker.js", "type": "module"})
                    self.assertEqual(files["worker.js"], (ROOT / "framework/worker.js").read_bytes())
                else:
                    self.assertNotIn("background", manifest)
                    self.assertNotIn("worker.js", files)
                page_match = name == "resident-worker"
                if page_match:
                    self.assertEqual(manifest["content_scripts"],
                                     [{"matches": ["https://example.org/*"], "js": ["content.js"]}])
                    self.assertEqual(files["content.js"], (ROOT / "framework/content.js").read_bytes())
                else:
                    self.assertNotIn("content_scripts", manifest)
                    self.assertNotIn("content.js", files)
                self.assertNotIn("storage", manifest["permissions"] if resident else [])

    def test_site_adapter_builds_are_exact_and_self_contained(self):
        expected = {
            "site-action": {"status.html", "status.js", "blood-build.json", "fanglet-LICENSE.txt",
                            "THIRD_PARTY_NOTICES.txt", "manifest.json", "content.js"},
            "site-plain": {"blood-build.json", "fanglet-LICENSE.txt",
                           "THIRD_PARTY_NOTICES.txt", "manifest.json", "content.js"},
        }
        forbidden = ("permissions", "host_permissions", "background", "web_accessible_resources",
                     "externally_connectable", "optional_permissions")
        for name, names in expected.items():
            with self.subTest(build=name):
                output = BUILDS / name
                site.verify(output)
                files = unpacked_files(output)
                self.assertEqual(set(files), names)
                self.assert_zip(output.with_suffix(".zip"), files)
                manifest = json.loads(files["manifest.json"])
                self.assertEqual(manifest["manifest_version"], 3)
                self.assertEqual(manifest["version"], "0.1.4")
                self.assertEqual(manifest["content_scripts"],
                                 [{"matches": ["https://example.org/*"], "js": ["content.js"]}])
                self.assertEqual(manifest["content_security_policy"], {"extension_pages": CSP})
                for key in forbidden:
                    self.assertNotIn(key, manifest)
                if name == "site-action":
                    self.assertEqual(manifest["action"], {"default_popup": "status.html"})
                    for asset in ("status.html", "status.js"):
                        self.assertEqual(files[asset], (FIXTURES / "site" / asset).read_bytes())
                else:
                    self.assertNotIn("action", manifest)
                adapter = (FIXTURES / ("site" if name == "site-action" else "site-plain") / "content.js")
                self.assertIn(adapter.read_bytes(), files["content.js"])
                self.assertNotIn(b"@wasm@", files["content.js"])
                self.assertNotIn(b"/* @adapter@ */", files["content.js"])
                encoded = files["content.js"].split(b"atob('", 1)[1].split(b"'", 1)[0]
                self.assertTrue(base64.b64decode(encoded, validate=True).startswith(b"\0asm\x01\0\0\0"))
                for source, target in (("LICENSE", "fanglet-LICENSE.txt"),
                                       ("THIRD_PARTY_NOTICES.txt", "THIRD_PARTY_NOTICES.txt")):
                    self.assertEqual(files[target], (ROOT / source).read_bytes())


class NegativeContracts(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.tmp = Path(work.name)

    def make_dummy_pair(self, root, content="old"):
        stage = root / "stage/assets"
        stage.mkdir(parents=True)
        (stage / "marker.txt").write_text(content)
        output = root / "output"
        archive = root / "output.zip"
        build.publish(stage, output, archive)
        return output, archive

    def test_invalid_options_preserve_existing_outputs(self):
        output, archive = self.make_dummy_pair(self.tmp)
        source = FIXTURES / "counter.blood"
        for name, data in (("invalid-ext.txt", "[]"), ("manifest.json", "[]"),
                           ("blood-build.json", "[]"), ("nan.json", "[NaN]"),
                           ("valid.json", "[]")):
            (self.tmp / name).write_text(data)
        before = pair_bytes(output, archive)
        worker = dict(structured=True, worker=True)
        cases = [
            ("resident integer", dict(resident=True)),
            ("resident storage alias", dict(structured=True, resident=True, storage=True)),
            ("resident storage permission", dict(structured=True, resident=True, permissions=("storage",))),
            ("resident field", dict(structured=True, resident=True, persist_field="query")),
            ("duplicate storage", dict(permissions=("storage", "storage"))),
            ("storage overlap", dict(storage=True, permissions=("storage",))),
            ("wrong permission", dict(permissions=("tabs",))),
            ("mixed permission", dict(permissions=("storage", "tabs"))),
            ("worker unstructured", dict(worker=True)),
            ("worker matches unstructured", dict(worker=True, matches=("https://example.org/*",))),
            ("matches no worker", dict(matches=("https://example.org/*",))),
            ("structured matches no worker", dict(structured=True, matches=("https://example.org/*",))),
            ("http match", worker | dict(matches=("http://example.org/*",))),
            ("file match", worker | dict(matches=("file:///tmp/*",))),
            ("wildcard match", worker | dict(matches=("https://*.example.org/*",))),
            ("ipv4 match", worker | dict(matches=("https://127.0.0.1/*",))),
            ("ipv6 match", worker | dict(matches=("https://[::1]/*",))),
            ("uppercase match", worker | dict(matches=("https://Example.org/*",))),
            ("port match", worker | dict(matches=("https://example.org:443/*",))),
            ("root match", worker | dict(matches=("https://example.org/",))),
            ("restricted match", worker | dict(matches=("https://example.org/path/*",))),
            ("query match", worker | dict(matches=("https://example.org/*?*",))),
            ("empty match", worker | dict(matches=("",))),
            ("duplicate match", worker | dict(matches=("https://example.org/*", "https://example.org/*"))),
            ("persist without storage", dict(structured=True, persist_field="query")),
            ("persist unstructured", dict(storage=True, persist_field="query")),
            ("persist invalid field", dict(structured=True, storage=True, persist_field="bad-name")),
            ("data wrong extension", dict(structured=True, data=self.tmp / "invalid-ext.txt")),
            ("data reserved manifest", dict(structured=True, data=self.tmp / "manifest.json")),
            ("data reserved record", dict(structured=True, data=self.tmp / "blood-build.json")),
            ("data invalid constant", dict(structured=True, data=self.tmp / "nan.json")),
            ("data unstructured", dict(data=self.tmp / "valid.json")),
        ]
        for label, options in cases:
            with self.subTest(case=label), self.assertRaises(ValueError):
                build.package(source, output, "Isolated", archive=archive, **options)
            self.assertEqual(pair_bytes(output, archive), before)
        for label, name in (("blank name", " "), ("long name", "x" * 76)):
            with self.subTest(case=label), self.assertRaises(ValueError):
                build.package(source, output, name, archive=archive)
            self.assertEqual(pair_bytes(output, archive), before)
        build.validate_output(output, archive)

    def test_invalid_options_create_no_fresh_locations(self):
        source = FIXTURES / "counter.blood"
        parent = self.tmp / "fresh"
        for options in (dict(resident=True),
                        dict(worker=True),
                        dict(permissions=("tabs",)),
                        dict(matches=("http://example.org/*",))):
            with self.subTest(options=options), self.assertRaises(ValueError):
                build.package(source, parent / "popup", "Isolated", **options)
            self.assertFalse(parent.exists())

    def test_wrong_compiler_and_malformed_source_preserve_outputs(self):
        output, archive = self.make_dummy_pair(self.tmp)
        source = FIXTURES / "counter.blood"
        before = pair_bytes(output, archive)
        previous = subprocess.CompletedProcess(["blood", "--version"], 0, stdout="blood 0.0.23")
        with patch("framework.build.subprocess.run", return_value=previous) as run:
            with self.assertRaisesRegex(ValueError, "Expected blood 0.0.24, got blood 0.0.23"):
                build.package(source, output, "Isolated", archive=archive)
            self.assertEqual([call.args[0] for call in run.call_args_list], [["blood", "--version"]])
        self.assertEqual(pair_bytes(output, archive), before)

        broken = self.tmp / "broken.blood"
        broken.write_text("namespace popup\npub fn view(state: i32) {\n    nonsense token\n}\n")
        before = pair_bytes(output, archive)
        with self.assertRaises(subprocess.CalledProcessError):
            build.package(broken, output, "Isolated", archive=archive)
        self.assertEqual(pair_bytes(output, archive), before)

    def test_tamper_mismatch_symlink_and_duplicate_negatives(self):
        source = BUILDS / "integer-session"
        source_zip = BUILDS / "integer-session.zip"
        case = self.tmp / "case"
        case.mkdir()
        output = case / "integer-session"
        archive = case / "integer-session.zip"
        shutil.copytree(source, output)
        shutil.copy2(source_zip, archive)
        build.validate_output(output, archive, verify_pair=True)

        (output / "style.css").write_bytes((output / "style.css").read_bytes() + b"/*tamper*/")
        with self.assertRaises(ValueError):
            build.validate_output(output, archive, verify_pair=True)

        shutil.rmtree(output)
        shutil.copytree(source, output)
        files = unpacked_files(output)
        files["style.css"] += b"/*tamper*/"
        with ZipFile(archive, "w") as bundle:
            for name, data in files.items():
                bundle.writestr(name, data)
        with self.assertRaises(ValueError):
            build.validate_output(output, archive)

        shutil.copy2(BUILDS / "integer-storage.zip", archive)
        with self.assertRaisesRegex(ValueError, "ZIP differ"):
            build.validate_output(output, archive, verify_pair=True)

        shutil.copy2(source_zip, archive)
        extra = output / "extra.txt"
        extra.write_text("not part of the build")
        with self.assertRaises(ValueError):
            build.validate_output(output, archive, verify_pair=True)
        extra.unlink()

        with ZipFile(source_zip) as original:
            entries = [(info.filename, original.read(info)) for info in original.infolist()]
        duplicate = case / "duplicate.zip"
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            with ZipFile(duplicate, "w") as bundle:
                for name, data in entries:
                    bundle.writestr(name, data)
                bundle.writestr(entries[0][0], entries[0][1])
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            build.validate_output(output, duplicate)

        linked_output = case / "linked-output"
        linked_output.symlink_to(output)
        with self.assertRaisesRegex(ValueError, "Refusing symbolic link"):
            build.validate_output(linked_output, archive)
        linked_archive = case / "linked.zip"
        linked_archive.symlink_to(archive)
        with self.assertRaisesRegex(ValueError, "Refusing symbolic link"):
            build.validate_output(output, linked_archive)

    def test_site_invalid_inputs_and_mismatch_preserve_old_pair(self):
        output = self.tmp / "site-action"
        archive = self.tmp / "site-action.zip"
        shutil.copytree(BUILDS / "site-action", output)
        shutil.copy2(BUILDS / "site-action.zip", archive)
        before = pair_bytes(output, archive)
        for match in ("https://*.example.org/*", "http://example.org/*", "<all_urls>",
                      "https://example.org/path/*"):
            with self.subTest(match=match), self.assertRaises(ValueError):
                site.package(FIXTURES / "site", output, "Offline Site", match)
            self.assertEqual(pair_bytes(output, archive), before)
        with patch("framework.build.probe", return_value="blood 0.0.23"):
            with self.assertRaisesRegex(ValueError, "Expected blood 0.0.24"):
                site.package(FIXTURES / "site", output, "Offline Site", "https://example.org/*")
        self.assertEqual(pair_bytes(output, archive), before)
        shutil.copy2(BUILDS / "site-plain.zip", archive)
        with self.assertRaisesRegex(ValueError, "ZIP differ"):
            site.verify(output)

    def test_publish_rolls_back_both_renames_and_rejects_stale_outputs(self):
        root = self.tmp / "publish"
        output, archive = self.make_dummy_pair(root, "first")
        before = pair_bytes(output, archive)
        original_rename = Path.rename

        stage = root / "second/assets"
        stage.mkdir(parents=True)
        (stage / "marker.txt").write_text("second")

        def fail_zip(path, destination):
            if path.name == "new.zip":
                raise OSError("simulated archive install failure")
            return original_rename(path, destination)

        with patch.object(Path, "rename", fail_zip), self.assertRaisesRegex(OSError, "archive install"):
            build.publish(stage, output, archive)
        self.assertEqual(pair_bytes(output, archive), before)
        build.validate_output(output, archive)

        stage = root / "third/assets"
        stage.mkdir(parents=True)
        (stage / "marker.txt").write_text("third")

        def fail_output(path, destination):
            if path.resolve() == stage.resolve() and destination.resolve() == output.resolve():
                raise OSError("simulated output install failure")
            return original_rename(path, destination)

        with patch.object(Path, "rename", fail_output), self.assertRaisesRegex(OSError, "output install"):
            build.publish(stage, output, archive)
        self.assertEqual(pair_bytes(output, archive), before)
        build.validate_output(output, archive)

        (output / "marker.txt").write_text("edited outside a build")
        before = pair_bytes(output, archive)
        stage = root / "fourth/assets"
        stage.mkdir(parents=True)
        (stage / "marker.txt").write_text("fourth")
        with self.assertRaises(ValueError):
            build.publish(stage, output, archive)
        self.assertEqual(pair_bytes(output, archive), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
