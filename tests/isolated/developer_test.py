"""Exercise the Fanglet CLI as a subprocess from outside the staged source tree."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / 'tests/isolated/fixtures'
CLI = ROOT / 'fanglet.py'
OUTPUT = 'fanglet-out'
HOST = 'https://example.org/*'


def write_config(root, config):
    (root / 'fanglet.json').write_text(json.dumps(config))


def snapshot(root):
    return {p.relative_to(root): p.read_bytes() for p in root.rglob('*') if p.is_file()}


class Developer(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix='fanglet project ')
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.assertNotIn(ROOT, self.work.parents)

    def cli(self, *args, code=0, env=None):
        result = subprocess.run([sys.executable, '-IB', CLI, *args], cwd=self.work,
                                env={**os.environ, **(env or {})}, timeout=90, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertNotIn('Traceback', result.stdout)
        self.assertEqual(result.returncode, code, (args, result.stdout))
        return result.stdout

    def test_guide_and_build_matrix(self):
        # Run every shell block verbatim. Only execute trusted source in the disposable stage.
        guide = (ROOT / 'DEVELOPING.md').read_text()
        blocks = re.findall(r'^```sh\n(.*?)^```$', guide, re.M | re.S)
        self.assertEqual(len(blocks), 4)
        subprocess.run(['sh', '-eu'], input='\n'.join(blocks), text=True, check=True, cwd=ROOT,
                       env={**os.environ, 'TMPDIR': str(self.work)}, timeout=150)
        work, = self.work.iterdir()
        builds = ROOT / 'build'
        builds.mkdir()

        def collect(project, name):
            self.cli('verify', project, env={'PATH': ''})
            shutil.copytree(project / OUTPUT, builds / name)
            shutil.copyfile(project / f'{OUTPUT}.zip', builds / f'{name}.zip')

        for folder, name in [('note', 'note'), ('library', 'snapshot-field'),
                             ('bridge', 'resident-worker'), ('adapter', 'site-action')]:
            collect(work / folder, name)
        manifest = json.loads((builds / 'note/manifest.json').read_text())
        self.assertEqual((manifest['name'], manifest['version'], manifest['permissions']),
                         ('Quick Note', '0.1.0', []))
        self.assertNotIn('background', manifest)
        self.assertNotIn('content_scripts', manifest)
        self.assertIn('popup.js?host', (builds / 'note/host.js').read_text())

        for name, source, settings in [
                ('integer-session', 'counter', {}), ('integer-storage', 'counter', dict(storage=True)),
                ('snapshot-session', 'library', {}), ('snapshot-full', 'library', dict(storage=True)),
                ('resident-plain', 'library', {}),
                ('snapshot-worker', 'bridge', dict(storage=True, worker=True)),
                ('site-plain', 'site', dict(matches=[HOST]))]:
            project = self.work / name
            project.mkdir()
            mode = name.split('-')[0]
            if mode == 'site':
                for asset in ('app.blood', 'content.js'):
                    shutil.copy(FIXTURES / 'site-plain' / asset, project)
            else:
                settings['version'] = '2.0.3.4'
                shutil.copy(FIXTURES / f'{source}.blood', project / 'app.blood')
                if source == 'library':
                    (project / 'assets').mkdir()
                    shutil.copy(FIXTURES / 'library.json', project / 'assets')
                    settings['data'] = 'assets/library.json'
            title = 'Offline Library' if source == 'library' else name
            write_config(project, dict(schema=1, name=title, mode=mode, **settings))
            self.cli('build', name)
            collect(project, name)
            manifest = json.loads((builds / name / 'manifest.json').read_text())
            self.assertEqual(manifest['version'], settings.get('version', '0.1.4'))

    def test_new_edit_check_and_rebuild(self):
        for mode in ('integer', 'snapshot'):
            self.cli('new', mode, '--mode', mode)
            project = self.work / mode
            before = snapshot(project)
            self.cli('new', mode, code=1)
            self.cli('verify', mode, code=1)
            self.cli('check', mode)
            self.assertEqual(snapshot(project), before)
            self.cli('build', mode)
            wasm = project / OUTPUT / 'core.wasm'
            old = wasm.read_bytes()
            app = project / 'app.blood'
            app.write_text(app.read_text().replace('Clear', 'Start over'))
            before = snapshot(project)
            self.cli('check', mode)
            self.assertEqual(snapshot(project), before)
            self.cli('build', mode)
            self.assertNotEqual(wasm.read_bytes(), old)
            self.cli('verify', mode)

    def test_bad_config_and_permissions(self):
        self.cli('new', 'demo', '--mode', 'resident')
        root = self.work / 'demo'
        config = root / 'fanglet.json'
        valid = json.loads(config.read_text())
        for raw in ['[]', '{', '{"mode":"site","mode":"integer"}', '{"schema":NaN}']:
            config.write_text(raw)
            self.assertIn('fanglet.json', self.cli('build', root, code=1))
        for change in [dict(schema=True), dict(schema=2), dict(schema=1.0), dict(mode='unknown'),
                       dict(name=' '), dict(name='🌳' * 38), dict(version='0'), dict(version='1.02'),
                       dict(version='65536'), dict(version=1), dict(permissions=['tabs']),
                       dict(storage=True), dict(persist_field='id'), dict(storage=1), dict(worker='yes'),
                       dict(matches=HOST), dict(matches=[HOST]), dict(worker=True, matches=[HOST, HOST]),
                       dict(worker=True, matches=['https://*.example.org/*']), dict(matches=[1]),
                       dict(mode='integer', worker=True), dict(mode='integer', data='rows.json'),
                       dict(mode='snapshot', persist_field='draft'), dict(style=None), dict(mode='site')]:
            with self.subTest(change=change):
                write_config(root, {**valid, **change})
                self.cli('build', root, code=1)
                self.assertFalse((root / OUTPUT).exists())
                self.assertFalse((root / f'{OUTPUT}.zip').exists())

    def test_verify_checks_settings_with_existing_outputs(self):
        self.cli('new', 'note', '--mode', 'resident')
        root = self.work / 'note'
        self.cli('build', root)
        valid = json.loads((root / 'fanglet.json').read_text())
        for name in ('manifest.json', 'blood-build.json', '1data.json'):
            (root / name).write_text('[]')
        for change, reason in [
                (dict(worker=True, matches=[HOST, HOST]), 'distinct'),
                (dict(worker=True, matches=['https://*.example.org/*']), 'exact ASCII host'),
                (dict(mode='snapshot', persist_field='draft'), 'storage permission'),
                (dict(mode='snapshot', storage=True, persist_field='0!'), 'field name'),
                (dict(data='../outside.json'), 'project-relative'),
                (dict(data='manifest.json'), 'non-reserved'),
                (dict(data='blood-build.json'), 'non-reserved'),
                (dict(data='1data.json'), 'non-reserved'),
                (dict(style='../outside.css'), 'project-relative')]:
            with self.subTest(change=change):
                write_config(root, {**valid, **change})
                before = snapshot(root)
                for command in ('check', 'build', 'verify'):
                    error = self.cli(command, root, code=1, env={'PATH': ''})
                    self.assertIn('fanglet.json', error)
                    self.assertIn(reason, error)
                self.assertEqual(snapshot(root), before)
        write_config(root, dict(valid, mode='snapshot', storage=True))
        self.assertIn('Run build', self.cli('verify', root, env={'PATH': ''}))
        self.cli('build', root)
        manifest = json.loads((root / OUTPUT / 'manifest.json').read_text())
        self.assertEqual(manifest['permissions'], ['storage'])

        site = self.work / 'site'
        shutil.copytree(FIXTURES / 'site', site)
        settings = dict(schema=1, name='Site', mode='site', matches=[HOST])
        write_config(site, settings)
        self.cli('build', site)
        write_config(site, dict(settings, matches=['http://example.org/*']))
        self.assertIn('exact ASCII host', self.cli('verify', site, code=1))

    def test_paths_and_site_inputs(self):
        self.cli('new', 'demo', '--mode', 'resident')
        root = self.work / 'demo'
        valid = json.loads((root / 'fanglet.json').read_text())
        outside = self.work / 'outside.json'
        outside.write_text('[]')
        (root / 'linked.json').symlink_to(outside)
        (root / 'nested').symlink_to(self.work)
        (root / 'bad.json').write_text('[NaN]')
        (root / OUTPUT).mkdir()
        (root / OUTPUT / 'saved.json').write_text('[]')
        for data in ('../outside.json', str(outside), 'linked.json', 'nested/outside.json', 'bad.json',
                     'fanglet.json', f'{OUTPUT}/saved.json', 'missing.json', 'app.blood'):
            write_config(root, dict(valid, data=data))
            self.cli('check', root, code=1)
        (self.work / 'outside.css').write_text('body {}')
        (root / 'linked.css').symlink_to(self.work / 'outside.css')
        for style, reason in [('../outside.css', 'project-relative'), ('linked.css', 'symbolic link')]:
            write_config(root, dict(valid, style=style))
            self.assertIn(reason, self.cli('check', root, code=1))
        self.assertEqual(snapshot(root / OUTPUT), {Path('saved.json'): b'[]'})
        site = self.work / 'site'
        shutil.copytree(FIXTURES / 'site', site)
        for matches in ([], [HOST, 'https://other.example/*'], ['http://example.org/*']):
            write_config(site, dict(schema=1, name='Site', mode='site', matches=matches))
            self.cli('build', site, code=1)
        write_config(site, dict(schema=1, name='Site', mode='site', matches=[HOST]))
        for name in ('status.js', 'status.html', 'content.js', 'app.blood', 'fanglet.json'):
            file = site / name
            original = file.read_bytes()
            file.unlink()
            self.cli('check', site, code=1)
            file.symlink_to(outside)
            self.assertIn('symbolic link', self.cli('check', site, code=1))
            file.unlink()
            file.write_bytes(original)
        (self.work / 'alias').symlink_to(site)
        self.assertIn('symbolic link', self.cli('new', 'alias/child', code=1))
        self.assertFalse((site / 'child').exists())

    def test_failure_preserves_outputs(self):
        self.cli('new', 'demo')
        self.cli('build', 'demo')
        root = self.work / 'demo'
        app = root / 'app.blood'
        good = app.read_bytes()
        app.write_text('namespace popup\nnot valid Blood\n')
        before = snapshot(root)
        for command in ('check', 'build'):
            self.assertIn('app.blood', self.cli(command, root, code=1))
            self.assertEqual(snapshot(root), before)
        app.write_bytes(good)
        before = snapshot(root)
        shim = self.work / 'blood'
        shim.write_text('#!/bin/sh\necho blood 0.0.25\n')
        shim.chmod(0o700)
        error = self.cli('build', root, env={'PATH': str(self.work)}, code=1)
        self.assertIn('Expected blood 0.0.24, got blood 0.0.25', error)
        self.assertEqual(snapshot(root), before)
        archive = root / f'{OUTPUT}.zip'
        backup = archive.rename(self.work / 'saved.zip')
        for state in ('missing', 'linked', 'corrupt', 'edited'):
            if state == 'linked':
                archive.symlink_to(backup)
            if state == 'corrupt':
                archive.unlink()
                archive.write_bytes(b'bad zip')
            if state == 'edited':
                shutil.copyfile(backup, archive)
                (root / OUTPUT / 'popup.html').write_text('manual edit')
            before = snapshot(self.work)
            for command in ('verify', 'build'):
                self.cli(command, root, code=1)
            self.assertEqual(snapshot(self.work), before)
        self.cli('check', root)
        self.assertEqual(snapshot(self.work), before)

    def test_diagnostics(self):
        self.assertIn('schema 1', self.cli('--version'))
        self.assertIn('doctor', self.cli('--help'))
        self.cli('new', 'unsupported', '--mode', 'site', code=2)
        missing = self.cli('doctor', env={'PATH': ''}, code=1)
        self.assertIn('[Errno 2]', missing)
        self.assertIn("'blood'", missing)
        linker = str(self.work / 'missing-linker')
        self.assertIn(linker, self.cli('doctor', env={'BLOOD_WASM_LD': linker}, code=1))
        self.assertEqual(list(self.work.iterdir()), [])


if __name__ == '__main__':
    if os.environ.get('ISOLATED_STAGE') != str(ROOT) or Path.cwd() != ROOT:
        raise SystemExit('Run make test-developer in the source tree')
    unittest.main(verbosity=2)
