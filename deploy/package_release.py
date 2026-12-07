#!/usr/bin/env python3
"""Детерминированная локальная упаковка по закрытому allowlist, без Git и установки."""
from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
import errno
import gzip
import hashlib
from html.parser import HTMLParser
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tarfile

MAX_FILE = 64 * 1024 * 1024
MAX_TOTAL = 256 * 1024 * 1024
WEB_EXT = {'.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.png',
           '.jpg', '.jpeg', '.webp', '.avif', '.ico', '.woff', '.woff2', '.ttf',
           '.wasm', '.txt', '.xml'}
SERVER_EXT = {'.js', '.mjs', '.cjs', '.json', '.sql', '.wasm'}
DEPLOY_FILES = ('deploy/README.md', 'deploy/.env.example', 'deploy/check-server-env.mjs',
                'deploy/nginx/rezhim.conf.template',
                'deploy/systemd/rezhim-server.service.template')
FIXED_FILES = ('LICENSE', 'NOTICE', 'docs/DEPLOY.md', 'docs/SYNC.md')
LOCKS = ('package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml')
BAD_PARTS = {'.git', '.toolchain', '.gradle-home', '.android', 'android',
             'node_modules', 'src', 'keys', 'secrets', 'databases', '.cache'}
BAD_SUFFIXES = {'.map', '.ts', '.tsx', '.db', '.sqlite', '.sqlite3', '.pem',
                '.key', '.keystore', '.jks', '.p12', '.pfx', '.log', '.bak'}


class InvalidRelease(ValueError):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise InvalidRelease(message)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# Проверяем native-возможности один раз: тесты затем оборачивают os.open для гонок.
FD_IO_AVAILABLE = (os.name == 'posix' and os.open in os.supports_dir_fd and
                   os.stat in os.supports_dir_fd and os.mkdir in os.supports_dir_fd and
                   os.stat in os.supports_follow_symlinks and os.listdir in os.supports_fd and
                   all(hasattr(os, flag) for flag in ('O_DIRECTORY', 'O_NOFOLLOW', 'O_CLOEXEC', 'O_NONBLOCK')))


def relative_parts(relative: str) -> tuple[str, ...]:
    parts = PurePosixPath(relative).parts
    require(parts and not PurePosixPath(relative).is_absolute() and
            '..' not in parts and '.' not in parts and '\x00' not in relative,
            f'Недопустимый путь: {relative}')
    return parts


class AnchoredRoot:
    """Один root inode на запуск; все имена открываются только относительно dir-fd."""
    def __init__(self, root: Path):
        require(FD_IO_AVAILABLE, 'Платформа не поддерживает безопасный dir-fd/O_NOFOLLOW обход; упаковка запрещена')
        # abspath нормализует только текст пути, не следует символическим ссылкам.
        self.path = Path(os.path.abspath(root))
        self.fd = os.open('/', self.directory_flags)
        try:
            for part in self.path.parts[1:]:
                child = self.open_directory_at(self.fd, part, str(self.path))
                os.close(self.fd)
                self.fd = child
        except BaseException:
            os.close(self.fd)
            raise

    @property
    def directory_flags(self) -> int:
        return os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC

    def __enter__(self):
        return self

    def __exit__(self, *_):
        os.close(self.fd)

    def open_directory_at(self, parent: int, name: str, relative: str) -> int:
        try:
            return os.open(name, self.directory_flags, dir_fd=parent)
        except OSError as error:
            if error.errno in (errno.ELOOP, errno.ENOTDIR):
                raise InvalidRelease(f'Символическая ссылка или не каталог: {relative}') from error
            raise

    @contextmanager
    def directory(self, relative: str, create: bool = False):
        parts = relative_parts(relative)
        fd = os.dup(self.fd)
        try:
            for part in parts:
                if create:
                    try:
                        os.mkdir(part, mode=0o755, dir_fd=fd)
                    except FileExistsError:
                        pass
                child = self.open_directory_at(fd, part, relative)
                os.close(fd)
                fd = child
            yield fd
        finally:
            os.close(fd)

    @contextmanager
    def parent(self, relative: str):
        parts = relative_parts(relative)
        if len(parts) == 1:
            yield self.fd, parts[0]
        else:
            with self.directory('/'.join(parts[:-1])) as fd:
                yield fd, parts[-1]

    def is_file(self, relative: str) -> bool:
        try:
            with self.parent(relative) as (parent, name):
                info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                require(not stat.S_ISLNK(info.st_mode), f'Символическая ссылка запрещена: {relative}')
                return stat.S_ISREG(info.st_mode)
        except FileNotFoundError:
            return False

    def read_at(self, parent: int, name: str, relative: str, limit: int = MAX_FILE) -> bytes:
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
        except OSError as error:
            if error.errno == errno.ELOOP:
                raise InvalidRelease(f'Символическая ссылка запрещена: {relative}') from error
            raise
        with os.fdopen(fd, 'rb') as stream:
            opened = os.fstat(stream.fileno())
            require(stat.S_ISREG(opened.st_mode), f'Не обычный файл: {relative}')
            require(opened.st_nlink == 1, f'Жёсткая ссылка запрещена: {relative}')
            require(opened.st_size <= limit, f'Файл превышает лимит {limit} байт: {relative}')
            data = stream.read(limit + 1)
            after = os.fstat(stream.fileno())
        require(len(data) <= limit and opened.st_size == len(data) and
                (opened.st_mtime_ns, opened.st_ctime_ns, opened.st_size, opened.st_nlink) ==
                (after.st_mtime_ns, after.st_ctime_ns, after.st_size, after.st_nlink),
                f'Файл меняется во время упаковки: {relative}; дождитесь конца сборок')
        require(data, f'Пустой обязательный файл: {relative}')
        return data

    def read(self, relative: str) -> bytes:
        with self.parent(relative) as (parent, name):
            return self.read_at(parent, name, relative)

    def publish(self, filename: str, data: bytes) -> bool:
        require(re.fullmatch(r'rezhim-web-server-[A-Za-z0-9.-]+-[0-9a-f]{16}\.tar\.gz', filename) is not None,
                'Недопустимое имя release-архива')
        with self.directory('artifacts', create=True) as parent:
            try:
                fd = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW |
                             os.O_CLOEXEC | os.O_NONBLOCK, mode=0o644, dir_fd=parent)
            except FileExistsError:
                existing = self.read_at(parent, filename, 'artifacts/' + filename, MAX_TOTAL + 1024 * 1024)
                require(existing == data, f'Существующий архив повреждён; не перезаписываем: {filename}')
                return False
            with os.fdopen(fd, 'wb') as stream:
                info = os.fstat(stream.fileno())
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'Небезопасный выходной файл архива')
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
                after = os.fstat(stream.fileno())
                require(after.st_nlink == 1 and after.st_size == len(data), 'Выходной файл изменён при записи')
            os.fsync(parent)
            return True


@contextmanager
def anchored(root: Path | AnchoredRoot):
    if isinstance(root, AnchoredRoot):
        yield root
    else:
        with AnchoredRoot(root) as fs:
            yield fs


def safe_read(root: Path | AnchoredRoot, relative: str) -> bytes:
    with anchored(root) as fs:
        return fs.read(relative)


def reject_secrets(relative: str, data: bytes) -> None:
    # Имена + очевидные приватные ключи/учётные данные; семантический аудит JS это не заменяет.
    p = PurePosixPath(relative)
    for part in p.parts:
        require(part not in BAD_PARTS and not part.startswith('.env'),
                f'Закрытый путь запрещён: {relative}')
        require(not part.startswith('.'), f'Скрытый путь запрещён: {relative}')
    require(p.suffix.lower() not in BAD_SUFFIXES and not p.name.endswith(('-wal', '-shm')),
            f'Исходник, ключ или база запрещены: {relative}')
    require(b'-----BEGIN ' not in data or b'PRIVATE KEY-----' not in data,
            f'Приватный ключ запрещён: {relative}')
    require(b'sourceMappingURL=data:' not in data, f'Inline source map запрещён: {relative}')
    require(not re.search(rb'https?://[^\s/\x22\x27]+:[^\s/@\x22\x27]+@', data),
            f'URL с учётными данными запрещён: {relative}')


class BuiltHTML(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.references: list[str] = []
        self.inline: list[str] = []
        self.script: list[str] | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        require(not any(k.lower().startswith('on') for k in values),
                'dist/index.html содержит inline-обработчик событий, запрещённый CSP')
        if tag == 'script':
            if values.get('src'):
                self.references.append(values['src'])
            else:
                self.script = []
        if tag == 'link' and values.get('href'):
            self.references.append(values['href'])

    def handle_data(self, data: str) -> None:
        if self.script is not None:
            self.script.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag == 'script' and self.script is not None:
            self.inline.append(''.join(self.script))
            self.script = None


def collect_tree(root: Path | AnchoredRoot, directory: str, allowed_ext: set[str]) -> dict[str, bytes]:
    result: dict[str, bytes] = {}
    total = 0
    with anchored(root) as fs:
        def visit(parent: int, prefix: str) -> None:
            nonlocal total
            for name in sorted(os.listdir(parent)):
                rel = prefix + '/' + name
                before = os.stat(name, dir_fd=parent, follow_symlinks=False)
                require(not stat.S_ISLNK(before.st_mode), f'Символическая ссылка запрещена: {rel}')
                if stat.S_ISDIR(before.st_mode):
                    reject_secrets(rel + '/placeholder.js', b'x')
                    child = fs.open_directory_at(parent, name, rel)
                    try:
                        info = os.fstat(child)
                        require((before.st_dev, before.st_ino) == (info.st_dev, info.st_ino),
                                f'Каталог изменился при обходе: {rel}')
                        visit(child, rel)
                    finally:
                        os.close(child)
                else:
                    require(stat.S_ISREG(before.st_mode), f'Не обычный файл: {rel}')
                    # Известный результат tsc sourceMap=true: не читаем и не переносим .js.map.
                    if directory.startswith('apps/server/') and allowed_ext == SERVER_EXT and name.endswith(('.js.map', '.mjs.map', '.cjs.map')):
                        continue
                    require(PurePosixPath(name).suffix.lower() in allowed_ext,
                            f'Расширение вне allowlist: {rel}; не добавляйте исходники или секреты')
                    content = fs.read_at(parent, name, rel)
                    reject_secrets(rel, content)
                    total += len(content)
                    require(total <= MAX_TOTAL, 'Payload превышает 256 МиБ')
                    result[rel] = content
        with fs.directory(directory) as fd:
            visit(fd, directory)
    require(result, f'Каталог сборки пуст: {directory}')
    return result


def validate_env_example(content: bytes) -> None:
    defaults = {
        'NODE_ENV': {'production'}, 'REZHIM_HOST': {'127.0.0.1'}, 'REZHIM_PORT': {'8787'},
        'REZHIM_DB': {'/var/lib/rezhim/rezhim.sqlite'}, 'REZHIM_LOG_LEVEL': {'info'},
        'REZHIM_ALLOWED_ORIGINS': {'https://glazkam.ru', 'https://glazkam.ru,https://localhost'},
        'REZHIM_TRUST_PROXY': {'true'}, 'REZHIM_ALLOW_LOOPBACK_SETUP': {'false'},
        'REZHIM_MAX_BODY_BYTES': {'262144'}, 'REZHIM_PUSH_ENABLED': {'false'},
        'REZHIM_PUSH_WORKER': {'false'}, 'REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS': {'false'},
        'REZHIM_PUBLIC_URL': {'https://glazkam.ru/api'}, 'REZHIM_TZ': {'Europe/Moscow'},
    }
    placeholders = {'REZHIM_JWT_SECRET', 'REZHIM_SETUP_TOKEN', 'REZHIM_VAPID_PUBLIC_KEY',
                    'REZHIM_VAPID_PRIVATE_KEY', 'REZHIM_VAPID_SUBJECT',
                    'REZHIM_TURN_USERNAME', 'REZHIM_TURN_CREDENTIAL'}
    seen: set[str] = set()
    for line in content.decode('utf-8').splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        require('=' in line, 'Некорректный образец env: ожидается NAME=PLACEHOLDER')
        name, value = line.split('=', 1)
        require(name not in seen, 'Повтор переменной в образце env')
        seen.add(name)
        allowed = name in defaults and value in defaults[name]
        placeholder = name in placeholders and re.fullmatch(r'(?:mailto:)?__[A-Z0-9_]+__', value)
        require(allowed or placeholder,
                'Небезопасный образец env: допустимы только явные placeholders и фиксированные несекретные defaults')


def parse_json(content: bytes, relative: str) -> dict:
    try:
        parsed = json.loads(content)
    except (ValueError, UnicodeError) as error:
        raise InvalidRelease(f'Некорректный JSON: {relative}') from error
    require(isinstance(parsed, dict), f'Ожидался JSON-объект: {relative}')
    return parsed


def validate_migrations(payload: dict[str, bytes], output: str) -> list[str]:
    prefix = 'apps/server/' + output + '/drizzle/'
    journal_path = prefix + 'meta/_journal.json'
    require(journal_path in payload, 'Нет runtime-журнала миграций: ' + journal_path)
    journal = parse_json(payload[journal_path], journal_path)
    entries = journal.get('entries')
    require(isinstance(entries, list) and len(entries) >= 3,
            'Нужны не менее трёх актуальных runtime-миграций в Drizzle journal')
    expected: list[str] = []
    for index, entry in enumerate(entries):
        require(isinstance(entry, dict) and type(entry.get('idx')) is int and entry['idx'] == index,
                'Нарушен порядок runtime-миграций Drizzle')
        tag = entry.get('tag')
        require(isinstance(tag, str) and re.fullmatch(r'[0-9]{4}_[A-Za-z0-9_]+', tag) is not None,
                'Недопустимый tag runtime-миграции')
        relative = prefix + tag + '.sql'
        require(relative in payload, 'Нет runtime SQL-миграции: ' + relative)
        expected.append(relative)
    actual = {path for path in payload if path.startswith(prefix) and path.endswith('.sql')}
    require(set(expected) == actual, 'Состав SQL-миграций расходится с Drizzle journal')
    return expected


def prepare(root: Path | AnchoredRoot, epoch: int) -> tuple[str, dict[str, bytes]]:
    with anchored(root) as fs:
        return prepare_anchored(fs, epoch)


def prepare_anchored(root: AnchoredRoot, epoch: int) -> tuple[str, dict[str, bytes]]:
    missing = [name for name in ('dist/index.html', 'dist/sw.js', 'dist/manifest.webmanifest',
               'apps/server/package.json', *DEPLOY_FILES, *FIXED_FILES)
               if not root.is_file(name)]
    require(not missing, 'Не готовы обязательные результаты:\n  - ' + '\n  - '.join(missing) +
            '\nНужны завершённые web/server сборки и инструкции backend; ничего не упаковано.')
    root_package = parse_json(safe_read(root, 'package.json'), 'package.json')
    version = root_package.get('version', '')
    require(isinstance(version, str) and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?', version),
            'Версия root package.json должна быть безопасной semver-строкой')
    server_bytes = safe_read(root, 'apps/server/package.json')
    server = parse_json(server_bytes, 'apps/server/package.json')
    scripts = server.get('scripts', {})
    require(isinstance(scripts, dict), 'Некорректный scripts backend manifest')
    start = scripts.get('start', '')
    require(isinstance(start, str), 'Нет строкового scripts.start в apps/server/package.json')
    match = re.fullmatch(r'node ((?:dist|build)/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs))', start)
    require(match is not None, 'Неизвестный server start: ожидается node dist/<entry>.js либо '
            'node build/<entry>.js. Прочитайте реальный manifest и согласуйте контракт упаковщика.')
    entry = match.group(1)
    require('..' not in PurePosixPath(entry).parts, 'Выход server start за каталог сборки')
    output = PurePosixPath(entry).parts[0]
    for section in ('dependencies', 'optionalDependencies'):
        deps = server.get(section, {})
        require(isinstance(deps, dict), f'Некорректный {section} backend')
        for name, value in deps.items():
            require(isinstance(value, str) and not value.startswith(('file:', 'link:', 'workspace:', '/', '.')),
                    f'Непереносимая runtime-зависимость {name}; архив не включает workspace/source')
    locks = [name for name in LOCKS if root.is_file('apps/server/' + name)]
    require(len(locks) == 1, 'Нужен ровно один собственный lock backend: apps/server/' +
            ', apps/server/'.join(LOCKS))
    lock_name = locks[0]
    lock_bytes = safe_read(root, 'apps/server/' + lock_name)
    if lock_name != 'pnpm-lock.yaml':
        lock = parse_json(lock_bytes, 'apps/server/' + lock_name)
        packages = lock.get('packages', {})
        require(isinstance(packages, dict), 'Некорректный packages npm lock')
        locked_root = packages.get('')
        require(isinstance(locked_root, dict), 'Нужен npm lockfileVersion 2/3 с packages[""]')
        for section in ('dependencies', 'optionalDependencies', 'devDependencies'):
            require(server.get(section, {}) == locked_root.get(section, {}),
                    f'{section} server package.json расходится с lock; пересоберите backend')
    else:
        require(str(server.get('packageManager', '')).startswith('pnpm@'),
                'pnpm lock требует закреплённый packageManager pnpm@... в backend manifest')
    require(root.is_file('apps/server/' + entry), f'Нет entrypoint backend: apps/server/{entry}')
    payload = collect_tree(root, 'dist', WEB_EXT)
    payload.update(collect_tree(root, 'apps/server/' + output, SERVER_EXT))
    migrations = validate_migrations(payload, output)
    payload['apps/server/package.json'] = server_bytes
    payload['apps/server/' + lock_name] = lock_bytes
    for relative in FIXED_FILES + DEPLOY_FILES:
        payload[relative] = safe_read(root, relative)
    validate_env_example(payload['deploy/.env.example'])
    for relative in ('apps/server/package.json', 'apps/server/' + lock_name):
        reject_secrets(relative, payload[relative])
    require(sum(map(len, payload.values())) <= MAX_TOTAL, 'Payload превышает 256 МиБ')
    html = BuiltHTML()
    html.feed(payload['dist/index.html'].decode('utf-8'))
    manifest = parse_json(payload['dist/manifest.webmanifest'], 'dist/manifest.webmanifest')
    require(manifest.get('icons'), 'PWA manifest ещё без иконок; дождитесь полной web-сборки')
    for icon in manifest['icons']:
        require(isinstance(icon, dict) and isinstance(icon.get('src'), str), 'Некорректная иконка PWA')
        html.references.append(icon['src'])
    for reference in html.references:
        clean = reference.split('?', 1)[0].split('#', 1)[0]
        require(not re.match(r'^(?:[A-Za-z][A-Za-z0-9+.-]*:|//)', clean),
                'Внешний ресурс в index/manifest нарушает self-hosted CSP')
        require('..' not in PurePosixPath(clean).parts, 'Выход ресурса за dist')
        local_path = PurePosixPath(clean.lstrip('/')).as_posix()
        require('dist/' + local_path in payload, 'Нет PWA-ресурса из index/manifest: ' + clean)
    hashes = ["'sha256-" + base64.b64encode(hashlib.sha256(text.encode('utf-8')).digest()).decode('ascii') + "'"
              for text in html.inline if text]
    nginx_path = 'deploy/nginx/rezhim.conf.template'
    nginx = payload[nginx_path].decode('utf-8')
    require(nginx.count('__INLINE_SCRIPT_HASHES__') == 2, 'Изменился контракт CSP nginx-шаблона')
    # Заменяем и комментарий, и значение: не оставляем невычисленный CSP в архиве.
    payload[nginx_path] = nginx.replace('__INLINE_SCRIPT_HASHES__', ' '.join(hashes)).encode('utf-8')
    metadata = {'format': 1, 'version': version, 'sourceDateEpoch': epoch,
                'runtime': 'Node.js 24', 'serverEntrypoint': 'apps/server/' + entry,
                'serverLock': 'apps/server/' + lock_name, 'inlineScriptCspHashes': hashes,
                'serverMigrations': migrations, 'publicApiBase': 'https://glazkam.ru/api',
                'backendApiBase': 'http://127.0.0.1:8787/v1', 'health': 'http://127.0.0.1:8787/health',
                'files': [{'path': path, 'sha256': digest(data), 'bytes': len(data)}
                          for path, data in sorted(payload.items())]}
    payload['release-manifest.json'] = (json.dumps(metadata, ensure_ascii=False, sort_keys=True,
                                                  indent=2) + '\n').encode('utf-8')
    return version, payload


def archive_bytes(version: str, payload: dict[str, bytes], epoch: int) -> bytes:
    buffer = io.BytesIO()
    with gzip.GzipFile(fileobj=buffer, mode='wb', filename='', mtime=epoch, compresslevel=9) as zipped:
        with tarfile.open(fileobj=zipped, mode='w', format=tarfile.PAX_FORMAT) as tar:
            for path, content in sorted(payload.items()):
                info = tarfile.TarInfo(f'rezhim-web-server-{version}/{path}')
                info.size = len(content)
                info.mtime = epoch
                info.mode = 0o644
                info.uid = info.gid = 0
                info.uname = info.gname = ''
                tar.addfile(info, io.BytesIO(content))
    result = buffer.getvalue()
    # Проверяем реально полученные члены и типы до любой записи в artifacts.
    with tarfile.open(fileobj=io.BytesIO(result), mode='r:gz') as tar:
        members = tar.getmembers()
        require(all(member.isfile() for member in members), 'Архив содержит не обычные файлы')
        require([member.name for member in members] ==
                [f'rezhim-web-server-{version}/{path}' for path in sorted(payload)],
                'Фактический состав архива расходится с allowlist')
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description='Локальный release web+server, без сборки и deployment')
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--check', action='store_true', help='Проверить реальные prerequisites без записи архива')
    args = parser.parse_args()
    try:
        epoch_text = os.environ.get('SOURCE_DATE_EPOCH', '0')
        require(epoch_text.isdigit() and int(epoch_text) <= 4294967295,
                'SOURCE_DATE_EPOCH должен быть целым от 0 до 4294967295')
        epoch = int(epoch_text)
        with AnchoredRoot(args.root) as root:
            version, payload = prepare(root, epoch)
            if args.check:
                print(f'Готово к локальной упаковке: {len(payload)} файлов. Архив не создан; deployment не разрешён.')
                return 0
            data = archive_bytes(version, payload, epoch)
            checksum = digest(data)
            filename = f'rezhim-web-server-{version}-{checksum[:16]}.tar.gz'
            created = root.publish(filename, data)
            target = root.path / 'artifacts' / filename  # Только отображение, не файловый доступ.
            print(('Создан локальный архив: ' if created else 'Проверен идентичный существующий архив: ') + str(target))
            print('SHA-256: ' + checksum)
            print(f'Файлов: {len(payload)}; байт архива: {len(data)}. Production не изменён.')
            return 0
    except (InvalidRelease, OSError, UnicodeError, TypeError, KeyError) as error:
        # Не печатаем содержимое manifest/env или значение секретных переменных.
        print('Упаковка остановлена: ' + str(error), file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
