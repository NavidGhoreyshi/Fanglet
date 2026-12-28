"""Build local Manifest V3 extensions from Blood source with Fanglet."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
import zipfile
import zlib

# Python -I omits the script directory. Use the framework next to this tool.
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from framework import build, site

STARTERS = ROOT / 'starters'
CONFIG = 'fanglet.json'
OUTPUT = 'fanglet-out'
POPUPS = ('integer', 'snapshot', 'resident')
SCHEMA = 1


def no_links(path):
    for part in (*reversed(path.parents), path):
        if part.is_symlink():
            raise ValueError(f'Refusing symbolic link at {part}')
    return path


def regular(path):
    if not no_links(path).is_file():
        raise ValueError(f'Expected a regular file at {path}')
    return path


def asset(root, value, suffix):
    path = Path(value)
    if (path.anchor or '..' in path.parts or ':' in value or '\\' in value
            or path.suffix != suffix or path.parts[0].lower() in (OUTPUT, CONFIG)):
        raise ValueError(f'Expected a project-relative {suffix} input outside {OUTPUT}/')
    return regular(root / path)


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f'Duplicate setting {key!r}')
        result[key] = value
    return result


def validate(root, config):
    if not isinstance(config, dict):
        raise ValueError('Expected a JSON object')
    if type(config.get('schema')) is not int or config['schema'] != SCHEMA:
        raise ValueError(f'Expected schema {SCHEMA}. Check the tool revision.')
    mode = config.get('mode')
    if mode not in (*POPUPS, 'site'):
        raise ValueError('Choose mode integer, snapshot, resident or site')
    name = config.get('name')
    if (not isinstance(name, str) or not name.strip() or not name.isprintable()
            or len(name.encode('utf-16-le')) > 150):
        raise ValueError('Provide a printable name of 1–75 UTF-16 units')
    allowed = {'schema', 'mode', 'name', 'matches'}
    if mode != 'site':
        allowed.update(('version', 'style', 'storage', 'persist_field', 'worker', 'data'))
    unknown = config.keys() - allowed
    if unknown:
        raise ValueError(f'Unsupported settings for {mode}: {sorted(unknown)}')
    matches = config.get('matches', [])
    if not isinstance(matches, list) or not all(isinstance(m, str) for m in matches):
        raise ValueError('matches must be an array of HTTPS patterns')
    if mode == 'site':
        if len(matches) != 1:
            raise ValueError('site requires exactly one host in matches')
        # Site adapters use the same exact-host contract as the popup page bridge.
        build.capabilities(storage=False, structured=True, permissions=(), worker=True, matches=matches)
        return dict(name=name, match=matches[0])
    version = config.get('version')
    if (not isinstance(version, str)
            or not re.fullmatch(r'(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){0,3}', version)
            or not 1 <= max(map(int, version.split('.'))) <= 65535):
        raise ValueError('Provide a nonzero MV3 version such as 0.1.0')
    for key in ('worker', 'storage'):
        if key in config and type(config[key]) is not bool:
            raise ValueError(f'{key} must be true or false')
    for key in ('data', 'style', 'persist_field'):
        if key in config and (not isinstance(config[key], str) or not config[key]):
            raise ValueError(f'{key} must be a nonempty string')
    if mode == 'resident' and (config.get('storage') or 'persist_field' in config):
        raise ValueError('resident is session-only. Use snapshot for storage or persist_field.')
    if mode == 'integer' and (config.get('worker') or 'data' in config or 'persist_field' in config):
        raise ValueError('integer cannot use worker, data or persist_field')
    if matches and not config.get('worker'):
        raise ValueError('Popup matches require worker=true')
    options = {k: v for k, v in config.items() if k not in ('schema', 'mode', 'name', 'version', 'style')}
    options['structured'] = mode != 'integer'
    if 'data' in options:
        options['data'] = asset(root, options['data'], '.json')
    # Reuse the builder's permission, field and JSON rules even for compiler-free verify.
    build.validate_settings(**options)
    if 'style' in config:
        options['style'] = asset(root, config['style'], '.css')
    return dict(options, name=name, version=version, resident=mode == 'resident')


def create(root, mode, name):
    config = dict(schema=SCHEMA, mode=mode, name=root.name if name is None else name, version='0.1.0')
    validate(root, config)
    source = regular(STARTERS / ('tally.blood' if mode == 'integer' else 'note.blood')).read_bytes()
    root.mkdir()
    with (root / 'app.blood').open('xb') as app:
        app.write(source)
    with (root / CONFIG).open('x', encoding='utf-8') as settings:
        settings.write(json.dumps(config, ensure_ascii=False, indent=2) + '\n')
    with (root / '.gitignore').open('x') as ignore:
        ignore.write(f'/{OUTPUT}/\n/{OUTPUT}.zip\n')
    print(f'Created {mode} popup in {root}. Run check in that directory.')


def compile_project(root, mode, options, output):
    source = regular(root / 'app.blood')
    if mode == 'site':
        regular(root / 'content.js')
        status = [no_links(root / f'status.{suffix}') for suffix in ('html', 'js')]
        if any(file.exists() for file in status):
            for file in status:
                regular(file)
        site.package(root, output, **options)
    else:
        build.package(source, output, **options)
    verify(output, mode)


def verify(output, mode):
    archive = output.with_suffix('.zip')
    if not no_links(output).is_dir() or not no_links(archive).is_file():
        raise ValueError(f'Expected both {output}/ and {archive.name}. Build or move incomplete outputs aside.')
    if mode == 'site':
        site.verify(output)
    else:
        build.validate_output(output, archive, verify_pair=True)


def doctor():
    with TemporaryDirectory() as tmp, build.build_environment() as env:
        work = Path(tmp)
        (work / 'assets').mkdir()
        env['BLOOD_OBJ_CACHE'] = '0'
        command = build.prepare_blood(work, regular(STARTERS / 'tally.blood'), False, False)
        pin = build.verify_toolchain(work, env)
        build.probe(work, env, command)
        if not (work / 'assets/core.wasm').read_bytes().startswith(b'\0asm\x01\0\0\0'):
            raise ValueError('Expected a WebAssembly module from the toolchain')
        print(f'OK · Blood {pin} compiled and linked a test popup offline')


def run(args):
    if args.command == 'doctor':
        return doctor()
    root = no_links(args.directory.absolute())
    if args.command == 'new':
        return create(root, args.mode, args.name)
    raw = regular(root / CONFIG).read_text(encoding='utf-8')
    try:
        config = json.loads(raw, object_pairs_hook=unique)
        options = validate(root, config)
    except ValueError as error:
        raise ValueError(f'{CONFIG}: {error}') from error
    mode = config['mode']
    if args.command == 'check':
        with TemporaryDirectory() as tmp:
            compile_project(root, mode, options, Path(tmp) / OUTPUT)
        print(f'Checked {mode} project {root}. Project outputs untouched.')
        return
    output = no_links(root / OUTPUT)
    archive = no_links(output.with_suffix('.zip'))
    if args.command == 'verify' or output.exists() or archive.exists():
        verify(output, mode)
    if args.command == 'build':
        compile_project(root, mode, options, output)
        print(f'Load unpacked from {output}')
    print(f'Verified integrity of {output}/ and {archive.name}')
    if args.command == 'verify':
        print('Run build to apply any config or source edits.')


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--version', action='version', version=f'fanglet dev-1 (schema {SCHEMA})')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('doctor', help='Probe the pinned offline Wasm tools')
    new = commands.add_parser('new', help='Create a permissionless popup', allow_abbrev=False)
    new.add_argument('directory', type=Path)
    new.add_argument('--mode', choices=POPUPS, default='integer')
    new.add_argument('--name', help='Popup name (defaults to directory name)')
    for command, description in [('check', 'Compile and verify in temporary storage'),
                                 ('build', 'Build and verify local extension outputs'),
                                 ('verify', 'Check the existing directory and ZIP for consistency')]:
        sub = commands.add_parser(command, help=description)
        sub.add_argument('directory', nargs='?', type=Path, default=Path('.'))
    args = parser.parse_args()
    os.environ.update(BLOOD_OFFLINE='1', BLOOD_TOOLCHAIN_AUTO='0')
    try:
        run(args)
    except (OSError, ValueError, subprocess.SubprocessError, zipfile.BadZipFile,
            RuntimeError, EOFError, zlib.error) as error:
        if isinstance(error, subprocess.CalledProcessError):
            error = f'blood {error.cmd[1]} failed. Check app.blood against the selected mode and worker API.'
        hint = ' Check blood on PATH, BLOOD_TOOLCHAIN, BLOOD_CC and BLOOD_WASM_LD.' if args.command == 'doctor' else ''
        parser.exit(1, f'{args.command}: {error}{hint}\n')


if __name__ == '__main__':
    main()
