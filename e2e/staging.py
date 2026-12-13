"""Test an actual release over disposable, loopback-only HTTPS. No accounts or real devices."""
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
from http.client import HTTPSConnection
from playwright.sync_api import sync_playwright, expect


def ports():
    with contextlib.ExitStack() as stack:
        socks = [stack.enter_context(socket.socket()) for _ in range(3)]
        for sock in socks:
            sock.bind(('127.0.0.1', 0))
        return [s.getsockname()[1] for s in socks]


@contextlib.contextmanager
def process(args, **kw):
    with subprocess.Popen(args, **kw) as p:
        try:
            yield p
        finally:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    p.kill()


def test_https(port, cert):
    context = ssl.create_default_context(cafile=str(cert))
    def get(path, status, headers=None, method='GET'):
        with contextlib.closing(HTTPSConnection('127.0.0.1', port, context=context, timeout=5)) as c:
            c.request(method, path, body=b'{}' if method == 'POST' else None, headers=headers or {})
            r = c.getresponse()
            data = r.read()
            assert r.status == status, (path, r.status, status)
            return r.headers, data
    for _ in range(100):
        try:
            get('/', 200)
            break
        except ConnectionRefusedError:
            time.sleep(.1)
    headers, html = get('/', 200)
    assert b'/@vite/client' not in html and b'/registerSW.js' in html
    assert "connect-src 'self'" in headers['Content-Security-Policy']
    assert "script-src 'self' 'sha256-" in headers['Content-Security-Policy']
    assert 'camera=(self)' in headers['Permissions-Policy'] and 'microphone=()' in headers['Permissions-Policy']
    assert get('/sw.js', 200)[0]['Cache-Control'] == 'no-cache'
    assert '<title>Баюн — дневник сна малыша</title>'.encode() in html
    assert json.loads(get('/manifest.webmanifest', 200)[1])['short_name'] == 'Баюн'
    asset = re.search(rb'src="(/assets/[^"]+\.js)"', html).group(1).decode()
    assert 'immutable' in get(asset, 200)[0]['Cache-Control']
    for path in ['/v1/me', '/health', '/healthz']:
        get(path, 404)
    assert get('/api/me', 401)[0]['Cache-Control'] == 'no-store'
    get('/api/setup', 401, {'Content-Type': 'application/json'}, 'POST')
    get('/api/status', 403, {'Origin': 'https://wrong-origin.invalid'})
    headers, body = get('/api/status', 200, {'Origin': 'https://localhost'})
    assert headers['Access-Control-Allow-Origin'] == 'https://localhost'
    assert json.loads(body)['bootstrapped'] is False
    print('OK HTTPS, CSP, camera policy, cache, proxy, auth, browser and Android origins', flush=True)


def exercise(origin, token, pin):
    def button(page, name): return page.get_by_role('button', name=name, exact=True)
    def tab(page, name): page.get_by_role('tab', name=name, exact=True).click()
    def sync(page):
        tab(page, 'Настройки')
        with page.expect_response(lambda r: r.url == origin + '/api/sync/pull' and r.ok):
            button(page, 'Синхронизировать сейчас').click()
        expect(page.get_by_text('Устройство подключено к семье.', exact=True)).to_be_visible()

    # Only the random TLS key generated below is trusted by this ephemeral browser.
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'), args=[
            '--ignore-certificate-errors-spki-list=' + pin, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
        external = []
        errors = []
        def parent(width, name):
            ctx = browser.new_context(viewport={'width': width, 'height': 830}, locale='ru-RU',
                                      permissions=['camera'], reduced_motion='reduce')
            ctx.route(re.compile(r'^https?://(?!' + re.escape(origin[8:]) + r'/)'), lambda route: route.abort())
            ctx.on('request', lambda r: external.append(r.resource_type) if not r.url.startswith(origin + '/') else None)
            page = ctx.new_page()
            page.set_default_timeout(9000)
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.on('console', lambda msg: errors.append(msg.text) if 'Content Security Policy' in msg.text else None)
            response = page.goto(origin)
            assert response.server_addr()['ipAddress'] == '127.0.0.1'
            assert page.evaluate('window.isSecureContext')
            tab(page, 'Настройки')
            page.get_by_label('Адрес API', exact=True).fill(origin + '/api')
            page.get_by_label('Ваше имя для второго родителя').fill(name)
            return page

        a = parent(320, 'Родитель А')
        button(a, 'Открыть лупу').click()
        button(a, 'Включить камеру').click()
        button(a, 'Стоп-кадр').wait_for()
        assert a.evaluate("""() => {
            window.testTracks = document.querySelector('video').srcObject.getTracks();
            return testTracks.length === 1 && testTracks[0].kind === 'video' && testTracks[0].readyState === 'live'
        }""")
        button(a, 'Стоп-кадр').click()
        button(a, 'Увеличить ×2').click()
        assert a.evaluate("testTracks[0].readyState === 'ended' && document.querySelector('canvas').width > 0")
        button(a, 'Убрать кадр').click()
        expect(a.get_by_role('dialog')).to_have_count(0)
        print('OK Chromium virtual camera, no audio, stopped on still, zoom and dismiss', flush=True)

        a.get_by_label('Первое устройство').check()
        a.get_by_label('Токен первоначальной настройки').fill(token)
        with a.expect_response(lambda r: r.url.endswith('/setup')) as result:
            button(a, 'Создать семью и включить обмен').click()
        response = result.value
        assert response.url == origin + '/api/setup' and response.ok, (response.url, response.status)
        button(a, 'Создать приглашение').click()
        code = a.locator('strong.tabular-nums').inner_text()
        assert re.fullmatch(r'[0-9]{6}', code)
        b = parent(390, 'Родитель Б')
        b.get_by_label('Код приглашения — 6 цифр').fill(code)
        button(b, 'Присоединиться и включить обмен').click()
        a.get_by_label('Имя', exact=True).fill('Fixture')
        a.get_by_label('Дата родов', exact=True).fill(a.evaluate("new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10)"))
        a.get_by_label('Срок родов, недель', exact=True).fill('40')
        button(a, 'Сохранить').click()
        expect(button(a, 'нет изменений')).to_be_visible()
        sync(a)
        sync(b)
        tab(a, 'Сейчас')
        a.context.set_offline(True)
        button(a, 'Записать задним числом').click()
        dialog = a.get_by_role('dialog')
        button(dialog, '30 мин назад').click()
        dialog.get_by_label('Объём, мл (необязательно)').fill('73')
        button(dialog, 'Сохранить').click()
        dialog.wait_for(state='hidden')
        expect(a.get_by_text('Нет сети.', exact=False).first).to_be_visible()
        sync(b)
        tab(b, 'Журнал')
        expect(b.locator('main li button').filter(has_text='73 мл')).to_have_count(0)
        a.context.set_offline(False)
        sync(a)
        sync(b)
        sync(b)
        tab(b, 'Журнал')
        row = b.locator('main li button').filter(has_text='73 мл')
        expect(row).to_have_count(1)
        expect(row).to_contain_text('Родитель А')
        tab(b, 'Сейчас')
        expect(b.get_by_role('heading', name='Передача смены')).to_be_visible()
        expect(b.get_by_role('listitem').filter(has_text='73 мл').filter(has_text='Родитель А').first).to_be_visible()
        tab(b, 'Настройки')
        button(b, 'Подготовить сводку').click()
        preview = b.get_by_role('dialog', name='Сводка для Muse')
        expect(button(preview, 'Скопировать текст')).to_be_disabled()
        button(preview, 'Кормления').click()
        summary = preview.get_by_label('Текст сводки').input_value()
        assert 'Записей о кормлениях: 1.' in summary
        assert not any(text in summary for text in ('Fixture', 'Родитель А', 'Родитель Б', '73', code, token))
        print('OK Muse preview contains only the selected aggregate, no profile, credentials or volume')
        assert not external, external
        assert not errors, errors
        browser.close()
        print('OK two Chromium profiles: bootstrap, join, offline, reconnect, author, no duplicates, no external requests')


def stage(archive, tmp):
    with tarfile.open(archive, 'r:gz') as bundle:
        assert all(m.isfile() for m in bundle.getmembers())
        bundle.extractall(tmp, filter='data')
    [root] = tmp.glob('rezhim-web-server-*')
    for item in json.loads((root / 'release-manifest.json').read_text())['files']:
        assert hashlib.sha256((root / item['path']).read_bytes()).hexdigest() == item['sha256']
    current = tmp / 'current'
    current.symlink_to(root)
    server = current / 'apps/server'
    subprocess.run(['npm', 'ci', '--omit=dev', '--no-audit', '--no-fund'], cwd=server, check=True)
    http, https, api = ports()
    origin = f'https://127.0.0.1:{https}'
    key, cert = tmp / 'key.pem', tmp / 'cert.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext',
                    'subjectAltName=IP:127.0.0.1'], check=True, stderr=subprocess.DEVNULL)
    spki = subprocess.check_output(['openssl', 'pkey', '-in', key, '-pubout', '-outform', 'DER'])
    pin = base64.b64encode(hashlib.sha256(spki).digest()).decode()
    template = (current / 'deploy/nginx/rezhim.conf.template').read_text()
    template = template.replace('listen 80;', f'listen 127.0.0.1:{http};').replace('listen [::]:80;', '')
    template = template.replace('listen 443 ssl;', f'listen 127.0.0.1:{https} ssl;').replace('listen [::]:443 ssl;', '')
    assert len(re.findall(r'^\s*listen ', template, re.M)) == 2
    assert not re.search(r'^\s*listen (?!127\.0\.0\.1:)', template, re.M)
    template = template.replace('__TLS_FULLCHAIN_PATH__', str(cert)).replace('__TLS_PRIVATE_KEY_PATH__', str(key))
    template = template.replace('/opt/rezhim/current', str(current)).replace('127.0.0.1:8787', f'127.0.0.1:{api}')
    mime = os.getenv('NGINX_MIME_TYPES', '/etc/nginx/mime.types')
    nginx = os.getenv('NGINX_BIN', 'nginx')
    config = tmp / 'nginx.conf'
    config.write_text(f'''pid {tmp}/pid; error_log stderr; daemon off; worker_processes 1; events {{}}
http {{
    include {mime}; access_log off;
    client_body_temp_path {tmp}/body; proxy_temp_path {tmp}/proxy;
    fastcgi_temp_path {tmp}/fastcgi; uwsgi_temp_path {tmp}/uwsgi; scgi_temp_path {tmp}/scgi;
{template}
}}
''')
    nginx_args = [nginx, '-p', str(tmp), '-e', 'stderr', '-c', str(config)]
    subprocess.run(nginx_args + ['-t'], check=True)
    token = secrets.token_hex(32)
    env = dict(PATH=os.environ['PATH'], REZHIM_HOST='127.0.0.1', REZHIM_PORT=str(api),
               REZHIM_DB=str(tmp / 'stage.sqlite'), REZHIM_LOG_LEVEL='silent',
               REZHIM_ALLOW_LOOPBACK_SETUP='false', REZHIM_SETUP_TOKEN=token,
               REZHIM_JWT_SECRET=secrets.token_hex(32), REZHIM_ALLOWED_ORIGINS=origin + ',https://localhost',
               REZHIM_PUSH_ENABLED='false', REZHIM_PUSH_WORKER='false')
    with process(['node', server / 'dist/index.js'], cwd=server, env=env) as srv:
        for _ in range(100):
            assert srv.poll() is None
            try:
                with socket.create_connection(('127.0.0.1', api), timeout=.1): break
            except ConnectionRefusedError: time.sleep(.1)
        with process(nginx_args):
            test_https(https, cert)
            exercise(origin, token, pin)


if __name__ == '__main__':
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('Run python3 e2e/staging.py <trusted release archive> without -O')
    with tempfile.TemporaryDirectory(prefix='rezhim-stage-') as t:
        stage(Path(sys.argv[1]).resolve(), Path(t))
