"""Локальные проверки упаковщика: только искусственные файлы, не сборка приложения."""
import base64
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

MODULE_PATH = Path(__file__).resolve().parents[1] / 'package_release.py'
spec = importlib.util.spec_from_file_location('package_release', MODULE_PATH)
packer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packer)


class ReleasePackagingTests(unittest.TestCase):
    def setUp(self):
        # Контекст удаляет только собственный уникальный temporary-каталог под deploy/tests.
        self.temp = tempfile.TemporaryDirectory(prefix='release-fixture-', dir=Path(__file__).parent)
        self.root = Path(self.temp.name).resolve()
        self.addCleanup(self.temp.cleanup)
        self.put('package.json', json.dumps({'version': '0.1.0'}))
        self.put('dist/index.html', '<!doctype html><link rel="manifest" href="/manifest.webmanifest">'
                 '<script>window.fixture = true;</script><script type="module" src="/assets/app-12345678.js"></script>')
        self.put('dist/assets/app-12345678.js', 'console.log("fixture");')
        self.put('dist/sw.js', 'self.addEventListener("fetch", () => {});')
        self.put('dist/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>')
        self.put('dist/manifest.webmanifest', json.dumps({'icons': [{'src': '/icon.svg'}]}))
        self.server = {'name': 'fixture-server', 'version': '0.1.0',
                       'scripts': {'start': 'node dist/index.js'}, 'dependencies': {}}
        self.put('apps/server/package.json', json.dumps(self.server))
        self.put('apps/server/package-lock.json', json.dumps({'lockfileVersion': 3,
                 'packages': {'': {'dependencies': {}}}}))
        self.put('apps/server/dist/index.js', 'console.log("compiled fixture");')
        entries = [{'idx': i, 'when': i + 1, 'tag': f'{i:04d}_fixture'} for i in range(3)]
        self.put('apps/server/dist/drizzle/meta/_journal.json', json.dumps({'entries': entries}))
        for item in entries:
            self.put(f'apps/server/dist/drizzle/{item["tag"]}.sql', 'SELECT 1;\n')
        for relative in packer.FIXED_FILES:
            self.put(relative, 'Тестовый файл, не настоящий release.\n')
        for relative in packer.DEPLOY_FILES:
            self.put(relative, (MODULE_PATH.parent.parent / relative).read_bytes())

    def put(self, relative, content):
        target = self.root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content.encode('utf-8') if isinstance(content, str) else content)
        return target

    def prepare(self):
        return packer.prepare(self.root, 0)

    def test_missing_real_prerequisites_refuse_without_artifacts(self):
        absent = self.root / 'empty-project'
        absent.mkdir()
        with self.assertRaisesRegex(packer.InvalidRelease, 'apps/server/package.json'):
            packer.prepare(absent, 0)
        self.assertFalse((absent / 'artifacts').exists())

    def test_archive_exact_allowlist_and_deterministic_bytes(self):
        # Шум за allowlist намеренно не читается и не попадает в архив.
        for name in ('.env', 'node_modules/nope.js', '.toolchain/key.pem',
                     'src/secret.ts', 'artifacts/rezhim-debug.apk', 'data.sqlite'):
            self.put(name, 'NOT FOR RELEASE')
        version, files = self.prepare()
        first = packer.archive_bytes(version, files, 0)
        second = packer.archive_bytes(version, copy.deepcopy(files), 0)
        self.assertEqual(first, second)
        with tarfile.open(fileobj=io.BytesIO(first), mode='r:gz') as archive:
            members = archive.getmembers()
            expected = {f'rezhim-web-server-0.1.0/{path}' for path in files}
            self.assertEqual({m.name for m in members}, expected)
            for member in members:
                self.assertTrue(member.isfile())
                self.assertEqual((member.uid, member.gid, member.mtime, member.mode), (0, 0, 0, 0o644))
                content = archive.extractfile(member).read()
                self.assertNotIn(b'NOT FOR RELEASE', content)
        metadata = json.loads(files['release-manifest.json'])
        self.assertEqual(metadata['serverEntrypoint'], 'apps/server/dist/index.js')
        for item in metadata['files']:
            self.assertEqual(item['sha256'], hashlib.sha256(files[item['path']]).hexdigest())
            self.assertEqual(item['bytes'], len(files[item['path']]))

    def test_csp_hash_is_actual_inline_script_digest(self):
        _, files = self.prepare()
        expected = "'sha256-" + base64.b64encode(hashlib.sha256(b'window.fixture = true;').digest()).decode() + "'"
        nginx = files['deploy/nginx/rezhim.conf.template'].decode()
        self.assertIn("script-src 'self' " + expected, nginx)
        self.assertNotIn('__INLINE_SCRIPT_HASHES__', nginx)
        self.assertNotIn("script-src 'self' 'unsafe-inline'", nginx)
        self.assertEqual(json.loads(files['release-manifest.json'])['inlineScriptCspHashes'], [expected])

    def test_selected_domain_is_local_template_only_and_origin_is_not_arbitrary(self):
        nginx = (MODULE_PATH.parent / 'nginx/rezhim.conf.template').read_text()
        env = (MODULE_PATH.parent / '.env.example').read_text()
        self.assertIn('server_name glazkam.ru;', nginx)
        self.assertIn('return 308 https://glazkam.ru$request_uri;', nginx)
        self.assertIn('=https://glazkam.ru', env)
        packer.validate_env_example(env.encode())
        with self.assertRaises(packer.InvalidRelease):
            packer.validate_env_example(b'PUBLIC_ORIGIN=https://user:password@example.invalid\n')

    def test_env_example_cannot_silently_turn_into_real_secret_file(self):
        self.put('deploy/.env.example', 'JWT_SECRET=must-not-ship-this-value\n')
        with self.assertRaisesRegex(packer.InvalidRelease, 'образец env'):
            self.prepare()

    def test_relative_dot_resource_is_a_valid_self_hosted_asset(self):
        self.put('dist/manifest.webmanifest', '{"icons":[{"src":"./icon.svg"}]}')
        version, files = self.prepare()
        self.assertEqual(version, '0.1.0')
        self.assertIn('dist/icon.svg', files)

    def test_symlink_in_compiled_output_refused(self):
        outside = self.put('private-value', 'NEVER SHIP')
        (self.root / 'dist/leak.js').symlink_to(outside)
        with self.assertRaisesRegex(packer.InvalidRelease, 'Символическая ссылка'):
            self.prepare()

    def test_symlink_directory_refused(self):
        (self.root / 'dist/leak').symlink_to(self.root / 'apps', target_is_directory=True)
        with self.assertRaisesRegex(packer.InvalidRelease, 'Символическая ссылка'):
            self.prepare()

    def test_hardlink_refused(self):
        outside = self.put('private-value', 'NEVER SHIP')
        os.link(outside, self.root / 'dist/leak.js')
        with self.assertRaisesRegex(packer.InvalidRelease, 'Жёсткая ссылка'):
            self.prepare()

    def test_secrets_source_and_database_refused_inside_allowlisted_trees(self):
        for bad in ('dist/.env', 'dist/app.js.map', 'dist/source.ts',
                    'dist/data.sqlite', 'apps/server/dist/private.key'):
            with self.subTest(path=bad):
                # Каждый случай живёт в отдельном минимальном payload-каталоге.
                directory = self.root / ('case-' + str(len(list(self.root.iterdir()))))
                directory.mkdir()
                relative = bad.split('/', 1)[1] if bad.startswith('dist/') else bad.split('dist/', 1)[1]
                target = directory / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('not-a-secret', encoding='utf-8')
                with self.assertRaises(packer.InvalidRelease):
                    packer.collect_tree(self.root, directory.name, packer.WEB_EXT)

    def test_parent_swap_before_open_cannot_read_private_bytes(self):
        private = self.put('private-assets/app-12345678.js', 'PRIVATE BYTES').parent
        assets = self.root / 'dist/assets'
        held = self.root / 'dist/held-assets'
        fired = False
        native_open, native_is_file = os.open, Path.is_file

        def swap():
            nonlocal fired
            if not fired:
                assets.rename(held)
                assets.symlink_to(private, target_is_directory=True)
                fired = True

        def hooked_open(path, flags, *args, **kwargs):
            if str(path) == 'assets' and kwargs.get('dir_fd') is not None:
                swap()
            return native_open(path, flags, *args, **kwargs)

        def old_path_gate(path):
            result = native_is_file(path)
            if path == assets / 'app-12345678.js':
                swap()
            return result

        with patch.object(os, 'open', side_effect=hooked_open), patch.object(Path, 'is_file', old_path_gate):
            try:
                result = packer.safe_read(self.root, 'dist/assets/app-12345678.js')
            except packer.InvalidRelease:
                result = b'REFUSED'
        self.assertTrue(fired, 'Детерминированная гонка не была запущена')
        self.assertNotEqual(result, b'PRIVATE BYTES')

    def test_parent_swap_after_directory_open_uses_pinned_inode(self):
        private = self.put('private-assets/app-12345678.js', 'PRIVATE BYTES').parent
        assets = self.root / 'dist/assets'
        held = self.root / 'dist/held-assets'
        native_open = os.open
        fired = False

        def hooked_open(path, flags, *args, **kwargs):
            nonlocal fired
            if str(path) == 'app-12345678.js' and kwargs.get('dir_fd') is not None and not fired:
                assets.rename(held)
                assets.symlink_to(private, target_is_directory=True)
                fired = True
            return native_open(path, flags, *args, **kwargs)

        with patch.object(os, 'open', side_effect=hooked_open):
            result = packer.safe_read(self.root, 'dist/assets/app-12345678.js')
        self.assertTrue(fired)
        self.assertEqual(result, b'console.log("fixture");')

    def test_output_parent_swap_does_not_write_private_directory(self):
        destination = self.root / 'artifacts'
        destination.mkdir()
        private = self.root / 'private-output'
        private.mkdir()
        held = self.root / 'held-artifacts'
        native_open, native_path_open = os.open, Path.open
        fired = False

        def swap():
            nonlocal fired
            if not fired:
                destination.rename(held)
                destination.symlink_to(private, target_is_directory=True)
                fired = True

        def hooked_open(path, flags, *args, **kwargs):
            if str(path).endswith('.tar.gz') and kwargs.get('dir_fd') is not None:
                swap()
            return native_open(path, flags, *args, **kwargs)

        def old_path_gate(path, *args, **kwargs):
            if path.parent == destination and path.name.endswith('.tar.gz'):
                swap()
            return native_path_open(path, *args, **kwargs)

        with patch.object(os, 'open', side_effect=hooked_open), patch.object(Path, 'open', old_path_gate):
            with patch.object(os.sys, 'argv', ['package_release.py', '--root', str(self.root)]):
                status = packer.main()
        self.assertIn(status, (0, 2))
        self.assertTrue(fired)
        self.assertEqual(list(private.iterdir()), [], 'Запись ушла за закреплённый artifacts inode')

    def test_platform_without_safe_fd_primitives_fails_closed(self):
        with patch.object(packer, 'FD_IO_AVAILABLE', False):
            with self.assertRaisesRegex(packer.InvalidRelease, 'Платформа'):
                packer.safe_read(self.root, 'dist/index.html')

    def test_root_directory_itself_is_pinned(self):
        private = self.put('private-root/assets/app-12345678.js', 'PRIVATE BYTES').parent.parent
        with packer.AnchoredRoot(self.root / 'dist') as fs:
            (self.root / 'dist').rename(self.root / 'held-dist')
            (self.root / 'dist').symlink_to(private, target_is_directory=True)
            self.assertEqual(fs.read('assets/app-12345678.js'), b'console.log("fixture");')

    def test_missing_runtime_migration_sql_is_rejected(self):
        (self.root / 'apps/server/dist/drizzle/0002_fixture.sql').rename(self.root / 'held.sql')
        with self.assertRaisesRegex(packer.InvalidRelease, 'миграци'):
            self.prepare()

    def test_missing_migration_journal_is_rejected(self):
        (self.root / 'apps/server/dist/drizzle/meta/_journal.json').rename(self.root / 'held-journal.json')
        with self.assertRaisesRegex(packer.InvalidRelease, 'миграци'):
            self.prepare()

    def test_compiled_source_maps_are_not_read_or_archived(self):
        self.put('apps/server/dist/index.js.map', 'PRIVATE DEBUG SOURCE MAP')
        _, files = self.prepare()
        self.assertNotIn('apps/server/dist/index.js.map', files)
        self.assertFalse(any(b'PRIVATE DEBUG SOURCE MAP' in value for value in files.values()))
        self.assertEqual(len([path for path in files if path.endswith('.sql')]), 3)

    def test_private_key_and_credential_url_refused(self):
        for data in (b'-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----',
                     b'const url = "https://user:password@example.invalid";'):
            with self.subTest(data_kind='key' if b'PRIVATE' in data else 'url'):
                with self.assertRaises(packer.InvalidRelease):
                    packer.reject_secrets('dist/a.js', data)

    def test_unexpected_server_start_refused(self):
        self.server['scripts']['start'] = 'tsx src/index.ts'
        self.put('apps/server/package.json', json.dumps(self.server))
        with self.assertRaisesRegex(packer.InvalidRelease, 'Неизвестный server start'):
            self.prepare()

    def test_server_missing_compiled_entry_refused(self):
        self.server['scripts']['start'] = 'node dist/not-built.js'
        self.put('apps/server/package.json', json.dumps(self.server))
        with self.assertRaisesRegex(packer.InvalidRelease, 'Нет entrypoint'):
            self.prepare()

    def test_runtime_dependency_mismatch_refused(self):
        self.server['dependencies'] = {'fastify': '^5.0.0'}
        self.put('apps/server/package.json', json.dumps(self.server))
        with self.assertRaisesRegex(packer.InvalidRelease, 'расходится с lock'):
            self.prepare()

    def test_local_runtime_dependency_refused(self):
        self.server['dependencies'] = {'private': 'file:../../source'}
        self.put('apps/server/package.json', json.dumps(self.server))
        with self.assertRaisesRegex(packer.InvalidRelease, 'Непереносимая'):
            self.prepare()

    def test_multiple_server_locks_refused(self):
        self.put('apps/server/pnpm-lock.yaml', 'lockfileVersion: 9.0')
        with self.assertRaisesRegex(packer.InvalidRelease, 'ровно один'):
            self.prepare()

    def test_pwa_missing_icon_refused(self):
        self.put('dist/manifest.webmanifest', '{"icons":[{"src":"/missing-icon.svg"}]}')
        with self.assertRaisesRegex(packer.InvalidRelease, 'Нет PWA-ресурса'):
            self.prepare()

    def test_pwa_external_script_and_inline_handler_refused(self):
        for html in ('<script src="https://cdn.example.invalid/app.js"></script>',
                     '<body onload="unsafe()">'):
            self.put('dist/index.html', html)
            with self.assertRaises(packer.InvalidRelease):
                self.prepare()

    def test_cli_check_does_not_write_and_repeat_package_is_idempotent(self):
        command = ['python3', str(MODULE_PATH), '--root', str(self.root)]
        env = dict(os.environ, SOURCE_DATE_EPOCH='0', PYTHONDONTWRITEBYTECODE='1')
        checked = subprocess.run(command + ['--check'], capture_output=True, text=True, env=env)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertFalse((self.root / 'artifacts').exists())
        first = subprocess.run(command, capture_output=True, text=True, env=env)
        second = subprocess.run(command, capture_output=True, text=True, env=env)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertIn('идентичный существующий', second.stdout)
        self.assertEqual(len(list((self.root / 'artifacts').iterdir())), 1)

    def test_artifacts_symlink_refused(self):
        other = self.root / 'elsewhere'
        other.mkdir()
        (self.root / 'artifacts').symlink_to(other, target_is_directory=True)
        with patch.object(os, 'environ', dict(os.environ, SOURCE_DATE_EPOCH='0')):
            with patch.object(os.sys, 'argv', ['package_release.py', '--root', str(self.root)]):
                self.assertEqual(packer.main(), 2)
        self.assertEqual(list(other.iterdir()), [])

    @unittest.skipUnless(shutil.which('systemd-analyze'), 'Нет установленного systemd-analyze')
    def test_rendered_systemd_unit_validates_without_install_or_start(self):
        text = (MODULE_PATH.parent / 'systemd/rezhim-server.service.template').read_text()
        node = shutil.which('node')
        self.assertIsNotNone(node, 'Для проверки systemd требуется Node.js в PATH')
        node = os.path.abspath(node)
        values = {'__NODE_BIN__': node}
        for marker, value in values.items():
            text = text.replace(marker, value)
        # Комментарий о __PLACEHOLDER__ остаётся справочным; директивы не содержат маркеров.
        directives = '\n'.join(line for line in text.splitlines() if not line.startswith('#'))
        self.assertNotIn('__', directives)
        self.assertIn('REZHIM_HOST=127.0.0.1', directives)
        self.assertIn('REZHIM_DB=/var/lib/rezhim/rezhim.sqlite', directives)
        self.assertIn('REZHIM_PORT=8787', directives)
        self.assertIn('REZHIM_ALLOW_LOOPBACK_SETUP=false', directives)
        self.assertIn(f'ExecStartPre={node} /opt/rezhim/current/deploy/check-server-env.mjs', directives)
        self.assertIn(f' {node} /opt/rezhim/current/apps/server/dist/index.js', directives)
        unit = self.put('validation/rezhim-server.service', text)
        result = subprocess.run(['systemd-analyze', 'verify', '--man=no', str(unit)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_public_api_prefix_is_rewritten_exactly_and_health_is_internal(self):
        text = (MODULE_PATH.parent / 'nginx/rezhim.conf.template').read_text()
        self.assertIn('location ^~ /api/ {', text)
        self.assertIn('proxy_pass http://127.0.0.1:8787/v1/;', text)
        self.assertIn('location = /health { return 404; }', text)
        self.assertIn('location = /healthz { return 404; }', text)
        self.assertIn('location ^~ /v1/ { return 404; }', text)
        self.assertNotIn('__API_PORT__', text)
        self.assertIn('client_max_body_size 256k;', text)

    @unittest.skipUnless(shutil.which('node'), 'Нет установленного Node.js')
    def test_environment_preflight_refuses_unfilled_setup_without_logging_secrets(self):
        checker = MODULE_PATH.parent / 'check-server-env.mjs'
        env = dict(os.environ, NODE_ENV='production', REZHIM_HOST='127.0.0.1', REZHIM_PORT='8787',
                   REZHIM_DB='/var/lib/rezhim/rezhim.sqlite', REZHIM_ALLOW_LOOPBACK_SETUP='false',
                   REZHIM_TRUST_PROXY='true', REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS='false',
                   REZHIM_ALLOWED_ORIGINS='https://glazkam.ru', REZHIM_PUSH_ENABLED='false',
                   REZHIM_PUSH_WORKER='false', REZHIM_JWT_SECRET='test-jwt-' + 'a' * 48,
                   REZHIM_SETUP_TOKEN='__SET_DIFFERENT_RANDOM_TOKEN_LOCALLY__')
        rejected = subprocess.run(['node', str(checker)], capture_output=True, text=True, env=env)
        self.assertEqual(rejected.returncode, 1)
        self.assertIn('REZHIM_SETUP_TOKEN', rejected.stderr)
        self.assertNotIn(env['REZHIM_JWT_SECRET'], rejected.stderr)
        self.assertNotIn(env['REZHIM_SETUP_TOKEN'], rejected.stderr)
        env['REZHIM_SETUP_TOKEN'] = 'test-setup-' + 'b' * 48
        accepted = subprocess.run(['node', str(checker)], capture_output=True, text=True, env=env)
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        self.assertEqual(accepted.stdout, '')

    def test_cache_policy_only_immutable_for_hashed_successes(self):
        text = (MODULE_PATH.parent / 'nginx/rezhim.conf.template').read_text()
        self.assertIn('map "$uri:$status"', text)
        self.assertEqual(text.count('"public, max-age=31536000, immutable";'), 2)
        self.assertEqual(text.count('(200|304)$'), 2)
        self.assertIn('default "no-cache";', text)
        self.assertIn('"no-store";', text)
        self.assertNotIn('proxy_set_header Authorization', text)
        self.assertNotIn('add_header', text.split('location = /api')[1])


if __name__ == '__main__':
    unittest.main()
