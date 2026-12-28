"""Build a Blood popup into a standalone MV3 directory and zip."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent


RECORD = "blood-build.json"


def record(files):
    return json.dumps({name: hashlib.sha256(data).hexdigest()
                       for name, data in files.items()}, sort_keys=True)


def validate_output(output, archive, *, verify_pair=False):
    for target in (output, archive):
        if any(p.is_symlink() for p in (target, *target.parents)):
            raise ValueError(f"Refusing symbolic link in {target}")
    if verify_pair:
        if not output.exists() and not archive.exists():
            return "not built yet"
        if not output.is_dir() or not archive.is_file():
            raise ValueError(f"Incomplete build. Expected {output.name}/ and {archive.name}")
    unpacked = {}
    if output.exists():
        for file in output.iterdir():
            if file.is_symlink() or not file.is_file():
                raise ValueError(f"Unexpected output entry {file}")
            unpacked[file.name] = file.read_bytes()
        if unpacked and unpacked.pop(RECORD, b"") != record(unpacked).encode():
            raise ValueError(f"Use a new directory. {output} contains unrelated or modified files.")
    if archive.exists():
        with zipfile.ZipFile(archive) as old:
            if len(old.namelist()) != len(set(old.namelist())):
                raise ValueError(f"Duplicate entries in {archive}")
            if verify_pair:
                # The expected record is deterministic. Compare every member, including the record.
                expected = {**unpacked, RECORD: record(unpacked).encode()}
                if (set(old.namelist()) != expected.keys() or any(
                        entry.file_size != len(expected[entry.filename]) or old.read(entry) != expected[entry.filename]
                        for entry in old.infolist())):
                    raise ValueError("The unpacked extension and ZIP differ")
                verify_assets(unpacked)
                return f"{output.name}/ and {archive.name} match ({len(expected)} files)"
            files = {f.filename: old.read(f) for f in old.infolist()}
            if files.pop(RECORD, b"") != record(files).encode():
                raise ValueError(f"Modified or missing integrity record in {archive}")


def verify_assets(files):
    required = {"manifest.json", "popup.html", "popup.js", "host.js", "style.css", "core.wasm"}
    manifest = json.loads(files.get("manifest.json", b"{}"))
    if not isinstance(manifest, dict) or manifest.get("manifest_version") != 3:
        raise ValueError("Missing or invalid MV3 manifest.json")
    if "background" in manifest:
        required.add("worker.js")
    if "content_scripts" in manifest:
        required.add("content.js")
    source = re.search(rb'data-source="([^"]+)"', files.get("popup.html", b""))
    if source:
        required.add(source.group(1).decode("utf-8"))
    missing = required - files.keys()
    if missing:
        raise ValueError(f"Missing build files: {', '.join(sorted(missing))}")


def publish(stage, output, archive):
    """Stage the complete pair before replacing either previous output."""
    (stage / RECORD).write_text(record({p.name: p.read_bytes() for p in stage.iterdir()}))
    packed = stage.parent / "new.zip"
    with zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED) as bundle:
        for file in sorted(stage.iterdir()):
            member = zipfile.ZipInfo(file.name)
            member.create_system = 3  # Unix regular file, mode 0644.
            member.external_attr = 0o100644 << 16
            bundle.writestr(member, file.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    validate_output(output, archive)
    install_pair(stage, output, packed, archive)


def install_pair(stage, output, packed, archive):
    """Install two staged paths together, undoing renames if either installation fails."""
    backups = []
    installed = []
    try:
        for target, new, backup in [(output, stage, "previous"), (archive, packed, "previous.zip")]:
            if target.exists():
                old = stage.parent / backup
                target.rename(old)
                backups.append((old, target))
            new.rename(target)
            installed.append((target, new))
    except BaseException:
        for target, new in reversed(installed):
            target.rename(new)
        for old, target in reversed(backups):
            old.rename(target)
        raise


def capabilities(storage, structured, permissions, worker, matches):
    grants = list(permissions) + (["storage"] if storage else [])
    if any(p != "storage" for p in grants) or len(grants) > 1:
        raise ValueError("Only one storage declaration is supported")
    if worker and not structured:
        raise ValueError("--worker requires --structured")
    manifest = {"permissions": grants}
    if worker:
        manifest["background"] = {"service_worker": "worker.js", "type": "module"}
    sites = list(matches)
    if sites:
        if not worker or len(set(sites)) != len(sites):
            raise ValueError("Use distinct --match patterns with --worker")
        label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
        for pattern in sites:
            if (len(pattern) > 263 or not re.fullmatch(rf"https://(?:{label}\.)+[a-z]{{2,63}}/\*", pattern)
                    or any(part.startswith("xn--") for part in pattern[8:-2].split("."))):
                raise ValueError("Use an exact ASCII host like https://example.org/*")
        manifest["content_scripts"] = [{"matches": sites, "js": ["content.js"]}]
    return manifest


def invalid_constant(token):
    raise ValueError(f"Invalid JSON constant {token}")


def validate_settings(*, structured=False, persist_field=None, data=None,
                      permissions=(), worker=False, matches=(), storage=False):
    features = capabilities(storage, structured, permissions, worker, matches)
    storage = "storage" in features["permissions"]
    if persist_field is not None and not (structured and storage and re.fullmatch(r"[a-zA-Z_]\w*", persist_field)):
        raise ValueError("--persist-field requires --structured, storage permission and a field name")
    if data and (not structured or not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]*\.json", data.name)
                 or data.name.lower() in (RECORD, "manifest.json")):
        raise ValueError("Use --structured and a non-reserved JSON data filename")
    payload = None
    if data:
        payload = data.read_bytes()
        json.loads(payload.decode("utf-8"), parse_constant=invalid_constant)
    return features, payload


@contextmanager
def build_environment():
    # Blood otherwise keeps a separate compiler store for every disposable source directory.
    env = os.environ.copy()
    with tempfile.TemporaryDirectory(prefix="fanglet-store-") as store:
        env["TMPDIR"] = str(Path(store).absolute())
        env["BLOOD_DB"] = str(Path(store).absolute() / "db")
        yield env


def prepare_blood(work, source, structured, worker, resident=False):
    entry = "popup.render"
    shutil.copy(source, work / "app.blood")
    shutil.copy(HERE / "runtime.blood", work)
    shutil.copy(HERE / ("structured.blood" if structured else "integer.blood"), work)
    package_text = (HERE / "package.template").read_text()
    symbols = '"emit", "render", "dispatch"'
    mode = "resident" if resident else "snapshot"
    if structured:
        shutil.copy(HERE / f"{mode}.blood", work)
        symbols += ', "open_model"' if resident else ', "initialize"'
    if worker:
        symbols += ', "respond", "deliver"'
        shutil.copy(HERE / "messaging.blood", work)
        shutil.copy(HERE / f"{mode}_delivery.blood", work)
    (work / "package.blood").write_text(package_text.replace("@symbols@", symbols))
    return ["blood", "build", entry, "--target", "wasm32-unknown-unknown",
            "--emit", "cdylib", "--release", "-o", str(work / "assets/core.wasm")]


def probe(work, env, args):
    result = subprocess.run(args, cwd=work, env=env, timeout=60, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, errors="replace")
    if result.returncode:
        raise ValueError(result.stdout.strip() or f"{args[1]} exited with {result.returncode}")
    return result.stdout


def verify_toolchain(work, env):
    pin = re.search(r'toolchain:\s*"([^"]+)"', (work / "package.blood").read_text())
    if not pin:
        raise ValueError("Missing toolchain pin in framework/package.template")
    expected = pin.group(1)
    version = probe(work, env, ["blood", "--version"]).split()
    if version[:2] != ["blood", expected]:
        raise ValueError(f"Expected blood {expected}, got {' '.join(version[:2])}. Check BLOOD_TOOLCHAIN")
    return expected


def check_blood(work, env):
    # The bundled runtime notices belong to the pinned compiler.
    verify_toolchain(work, env)
    for step in ("check", "lint"):
        subprocess.run(["blood", step], cwd=work, env=env, check=True)


def stage_popup_scripts(stage, resident):
    if not resident:
        shutil.copy(HERE / "host.js", stage)
        shutil.copy(HERE / "popup.js", stage)
        return
    # Save a serial module request on every resident document. Only join our
    # two known modules, never rewrite application code or embed data in JS.
    header, _, renderer = (HERE / "popup.js").read_text().partition("\n")
    if header != "import { captureTab, createModel } from './host.js'":
        raise ValueError("Unexpected popup host import")
    # The separate module URL gives host clients their own scope. Only the
    # document entry may touch the DOM or start a model, even on first import.
    host = (HERE / "host.js").read_text()
    (stage / "host.js").write_text("export * from './popup.js?host'\n")
    (stage / "popup.js").write_text(
        host + "\nif (import.meta.url.endsWith('/popup.js')) {\n" + renderer + "}\n")


def package(source, output, name, storage=False, *, structured=False,
            persist_field=None, data=None, style=None, archive=None,
            permissions=(), worker=False, matches=(), version="0.3.0", resident=False):
    features, payload = validate_settings(structured=structured, persist_field=persist_field,
                                          data=data, permissions=permissions, worker=worker,
                                          matches=matches, storage=storage)
    if resident and (not structured or "storage" in features["permissions"]):
        raise ValueError("--resident requires --structured without storage")
    output = output.absolute()
    archive = archive.absolute() if archive else Path(str(output) + ".zip")
    if not name.strip() or len(name) > 75 or ".." in output.parts:
        raise ValueError("Provide a short extension name and a dedicated output path without '..'")
    validate_output(output, archive)
    output.parent.mkdir(parents=True, exist_ok=True)
    with build_environment() as env, tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        work = Path(tmp)
        stage = work / "assets"
        stage.mkdir()
        compile_command = prepare_blood(work, source, structured, worker, resident)
        shutil.copy(HERE.parent / "LICENSE", stage / "fanglet-LICENSE.txt")
        shutil.copy(HERE.parent / "THIRD_PARTY_NOTICES.txt", stage)
        if worker:
            shutil.copy(HERE / "worker.js", stage)
        if "content_scripts" in features:
            shutil.copy(HERE / "content.js", stage)
        stage_popup_scripts(stage, resident)
        shutil.copy(style or HERE / "style.css", stage / "style.css")
        if data:
            (stage / data.name).write_bytes(payload)
        html = (HERE / "popup.html").read_text()
        html = html.replace("@field@", persist_field or "").replace("@data@", data.name if data else "")
        (stage / "popup.html").write_text(html)
        check_blood(work, env)
        subprocess.run(compile_command, cwd=work, env=env, check=True)
        manifest = {
            "manifest_version": 3, "name": name, "version": version,
            "action": {"default_popup": "popup.html"},
            **features,
            "content_security_policy": {"extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';"},
        }
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        publish(stage, output, archive)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("source", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--name", required=True)
    cli.add_argument("--storage", dest="permissions", action="append_const", const="storage",
                     default=[], help="Alias for --permission storage")
    cli.add_argument("--permission", dest="permissions", action="append", default=[], choices=["storage"])
    cli.add_argument("--worker", action="store_true", help="Enable Blood request and reply handlers")
    cli.add_argument("--match", dest="matches", action="append", default=[], metavar="https://example.org/*",
                     help="Allow page requests on this exact HTTPS host (repeatable)")
    cli.add_argument("--structured", action="store_true", help="Use State, initial, view and typed events")
    cli.add_argument("--resident", action="store_true", help="Keep session-only structured State in Wasm")
    cli.add_argument("--persist-field", help="Save only this State field under its own key")
    cli.add_argument("--data", type=Path, help="Bundle JSON text for initial(data)")
    cli.add_argument("--style", type=Path, help="Replace the default popup CSS")
    try:
        package(**vars(cli.parse_args()))
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        cli.error(str(error))
