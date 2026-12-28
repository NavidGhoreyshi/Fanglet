"""Build a self-contained MV3 site action from app.blood and content.js."""
import argparse
import base64
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import BadZipFile, ZipFile

from . import build


def verify(output):
    """Verify a site-only pair without requiring the popup CLI's assets."""
    archive = Path(str(output) + '.zip')
    build.validate_output(output, archive)
    required = {'manifest.json', 'content.js', 'fanglet-LICENSE.txt',
                'THIRD_PARTY_NOTICES.txt', build.RECORD}
    if output.is_dir() and (output / 'manifest.json').is_file():
        manifest = json.loads((output / 'manifest.json').read_bytes())
        if 'action' in manifest:
            required.update({'status.html', 'status.js'})
    if not output.is_dir() or not archive.is_file() or {p.name for p in output.iterdir()} != required:
        raise ValueError("Incomplete site extension or unexpected files")
    # validate_output checked both file sets against their own SHA-256 records.
    with ZipFile(archive) as bundle:
        if bundle.read(build.RECORD) != (output / build.RECORD).read_bytes():
            raise ValueError("The unpacked site extension and ZIP differ")


def package(source, output, name, match):
    # Apply the same exact-host rules as the popup's page bridge, without its worker.
    scripts = build.capabilities(storage=False, structured=True, permissions=(),
                                 worker=True, matches=[match])["content_scripts"]
    if not name.strip() or len(name) > 75 or '..' in output.parts:
        raise ValueError("Provide a short name and dedicated output path without '..'")
    output = output.absolute()
    archive = Path(str(output) + '.zip')
    build.validate_output(output, archive)
    output.parent.mkdir(parents=True, exist_ok=True)
    with build.build_environment() as env, tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        work = Path(tmp)
        stage = work / 'assets'
        stage.mkdir()
        shutil.copy(source / 'app.blood', work)
        shutil.copy(build.HERE / 'site.blood', work)
        template = (build.HERE / 'package.template').read_text()
        (work / 'package.blood').write_text(template.replace('@symbols@', '"resolve", "emit"'))
        build.check_blood(work, env)
        wasm = work / 'site.wasm'
        subprocess.run(['blood', 'build', 'site.resolve', '--target', 'wasm32-unknown-unknown',
                        '--emit', 'cdylib', '--release', '-o', str(wasm)], cwd=work, env=env, check=True)
        bridge = (build.HERE / 'site.js').read_text()
        adapter = (source / 'content.js').read_text(encoding='utf-8')
        encoded = base64.b64encode(wasm.read_bytes()).decode('ascii')
        (stage / 'content.js').write_text(bridge.replace('@wasm@', encoded).replace('/* @adapter@ */', adapter),
                                          encoding='utf-8')
        manifest = {
            'manifest_version': 3, 'name': name, 'version': '0.1.4',
            'content_scripts': scripts,
            'content_security_policy': {'extension_pages': "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';"},
        }
        if (source / 'status.html').is_file():
            for asset in ('status.html', 'status.js'):
                shutil.copy(source / asset, stage)
            manifest['action'] = {'default_popup': 'status.html'}
        (stage / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
        shutil.copy(build.HERE.parent / 'LICENSE', stage / 'fanglet-LICENSE.txt')
        shutil.copy(build.HERE.parent / 'THIRD_PARTY_NOTICES.txt', stage)
        build.publish(stage, output, archive)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('source', type=Path)
    cli.add_argument('output', type=Path)
    cli.add_argument('--name', required=True)
    cli.add_argument('--match', required=True)
    try:
        args = cli.parse_args()
        package(**vars(args))
        verify(args.output)
        print(f"Verified {args.output}/ and {args.output}.zip")
    except (OSError, ValueError, BadZipFile, subprocess.SubprocessError) as error:
        cli.error(str(error))
