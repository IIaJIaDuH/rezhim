# Развёртывание сервера «Режима»

Сервер синхронизации: `apps/server` — Fastify 5 + SQLite (`better-sqlite3` 12, native) + Drizzle 0.36 (миграции), JWT `jose`, Web Push `web-push`. Node.js ≥ 22.13 (в release-контракте зафиксирован Node 24). Один инстанс = **одна семья**, ≤ 2 активных родителя.

**Это инструкция. Ни одна команда здесь не выполнялась на реальном сервере.** Развёртывание — только после явного «Да» владельца на конкретном сервере; порядок и откаты — в `deploy/README.md`.

## 1. Сборка и состав release

```bash
cd apps/server
npm ci                       # строго по package-lock.json; ставит devDeps (tsc/vitest/types)
npm run typecheck            # tsc --noEmit — обязан выйти 0
npm test                     # vitest run — без сети, только Fastify.inject + SQLite
npm run build                # tsc --noEmit + esbuild → dist/index.js, dist/db/migrate-cli.js, dist/drizzle/
```

`npm run build` проверяет типы, собирает esbuild-бандлы (общее ядро `packages/core` вшивается внутрь, npm-зависимости остаются внешними: `better-sqlite3` нативный) **и** копирует миграции в `dist/drizzle/` (`*.sql` + `meta/_journal.json`, `meta/*_snapshot.json`). Сервер ищет миграции рядом со скомпилированным кодом (`dist/drizzle`), а не от `cwd`, поэтому его можно запускать из любого каталога. В `dist/` нет ни исходников, ни source maps с секретами — esbuild пишет `.map` только для отладки; packer в release их не берёт.

Проверка собранного сервера локально (только loopback, ничего не слушает наружу):

```bash
REZHIM_DB=/tmp/rezhim-smoke.db REZHIM_PORT=0 REZHIM_LOG_LEVEL=warn node dist/index.js &
# /health должен ответить 200 на 127.0.0.1:<порт из лога>; затем kill.
```

### 1.1. Native-зависимость `better-sqlite3`

`better-sqlite3` — нативный модуль: бинарник под платформу/ABI Node ставится lifecycle-скриптом `prebuild-install` (готовый prebuilt) либо компиляцией `node-gyp` (тогда нужны `python3`, `make`, `g++`). Production-установка — по актуальному `deploy/README.md` (шаг 4): `npm ci --omit=dev` **с разрешёнными lifecycle-скриптами** (`npm config get ignore-scripts` → `false`), непривилегированным build-пользователем в новом release. Установка выполняется только после отдельного разрешения. Проверка native перед фиксацией release — из `apps/server`, только in-memory БД, без запуска сервера:

```bash
node -e 'const D=require("better-sqlite3");const d=new D(":memory:");d.prepare("SELECT 1").get();d.close()'
```

При ошибке native-модуля — остановиться, не продолжать systemd и не «лечить» отключением скриптов. Целевая ОС/архитектура/libc и ABI **Node.js 24** должны соответствовать бинарнику; при major-обновлении Node на сервере нужна переустановка зависимостей (иначе ABI mismatch на старте). Альтернатива «prebuilt как optionalDependency» в этом release не сделана.

### 1.2. Требования к упаковке (для packager / `deploy/package_release.py`)

Это **обязательные условия**, без которых release не запускается на целевой машине. Пакетер должен либо выполнить их сам, либо явно проверить и отказаться упаковывать.

1. **Native-модуль ставится на целевой ОС/Node при установке, не в архиве.** Packager не запускает `npm ci` и не включает `node_modules` (актуальное поведение `deploy/package_release.py`); native ставится на сервере по `deploy/README.md` шаг 4 — `npm ci --omit=dev` **с** lifecycle (никогда `--ignore-scripts` для `better-sqlite3`: без `prebuild-install` нет `build/Release/better_sqlite3.node`, сервер падает на старте). Это требование к оператору установки, а не к архиву.
2. **`dist/drizzle/` — часть runtime.** `npm run build` копирует `drizzle/*.sql` + `drizzle/meta/*.json` в `dist/drizzle/`; сервер ищет миграции **рядом с кодом** (`defaultMigrationsFolder()` → `dist/drizzle`, fallback `./drizzle` от cwd), а не от `process.cwd()`. Packager обязан включать весь `dist/` рекурсивно (`.sql`, `.json` уже в `SERVER_EXT`). Без `dist/drizzle` сервер падает на старте в `migrate()`.
3. **Source maps (`.js.map`) не входят** — их нет в `SERVER_EXT`; для отладки на сервере держите копию release-архива с maps отдельно.
4. **Версия Node в runtime = версии сборки native.** `engines.node >= 22.13`; release-контракт — Node 24. Мajor-обновление Node на сервере без пересборки `better-sqlite3` сломает запуск (ABI mismatch).
5. **Никаких секретов в `dist/`.** `REZHIM_JWT_SECRET` / `REZHIM_SETUP_TOKEN` / `REZHIM_VAPID_PRIVATE_KEY` читаются только из окружения (systemd `EnvironmentFile`). `reject_secrets` в packer'е — первый рубеж, но не доказательство: перед публикацией grep `dist/` на `oc_sk_`-подобные маркеры не нужен, достаточно убедиться, что в исходниках нет build-time `process.env.*_SECRET`-инлайнов (их нет — всё читается в рантайме).

## 2. Переменные окружения

Все переменные необязательны; значения по умолчанию безопасны для локального запуска на одной машине (`127.0.0.1:8787`). Файл `server.env` читает systemd; **никогда** не храните секреты в репозитории, JS, nginx или логах.

### 2.1. Сеть и данные

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `REZHIM_HOST` | `127.0.0.1` | Адрес прослушивания. **В production только `127.0.0.1`** — наружу смотрит nginx. |
| `REZHIM_PORT` | `8787` | Порт. `0` — случайный (для smoke-теста). Должен совпадать с `__API_PORT__` в nginx. |
| `REZHIM_DB` | `./data/rezhim.db` | Путь к SQLite-файлу. В systemd фиксирован `/var/lib/rezhim/rezhim.sqlite` (`0700`, владелец `rezhim`). Каталог создаётся автоматически. |
| `REZHIM_LOG_LEVEL` | `info` | `fatal/error/warn/info/debug/silent`. В лог попадают только маршруты и коды ошибок; JWT/setup-token/invite-коды **не логируются**. |
| `REZHIM_ALLOWED_ORIGINS` | *(пусто)* | Origin'ы для CORS через запятую: `https://glazkam.ru`. Пусто = браузерные запросы (с `Origin`) отклоняются 403 `origin_forbidden`; нативные клиенты без `Origin` проходят. Для PWA **обязательно** укажите публичный origin. |
| `REZHIM_TRUST_PROXY` | `false` | Доверять `X-Forwarded-*` при определении клиентского IP для троттлинга. Ставьте `1` **только** когда сервер стоит за nginx, который **перезаписывает** эти заголовки (шаблон `deploy/nginx/` это делает). Не влияет на bootstrap: см. §3. |
| `REZHIM_MAX_BODY_BYTES` | `262144` | Лимит тела запроса (413 `body_too_large`). |
| `REZHIM_JWT_TTL_DAYS` | `365` | Срок жизни JWT (1…3650). |

### 2.2. Секреты (генерируются один раз, хранятся только на сервере)

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `REZHIM_JWT_SECRET` | *(пусто → генерируется в БД)* | Секрет подписи HS256. Если пусто — сервер генерирует случайный 48-байтный секрет и хранит в таблице `meta` (`jwt_secret`). **Явное значение обязательно**, если БД может быть пересоздана/восстановлена из копии на другом инстансе: иначе все устройства получат 401. Минимум 32 байта: `openssl rand -base64 48`. |
| `REZHIM_SETUP_TOKEN` | *(пусто)* | Токен первичной настройки (§3). **В production обязателен** — без него бутстрап работает только с loopback (и см. §3 про прокси). `openssl rand -base64 32`. После начальной настройки токен можно не менять: `/v1/setup` закрыт (`already_bootstrapped`). |
| `REZHIM_ALLOW_LOOPBACK_SETUP` | `true` | Разрешить `/v1/setup` без токена с loopback-адреса. **В production ставьте `0`** вместе с `REZHIM_SETUP_TOKEN`. |

Генерация секретов локально (вывод не копировать в чат/логи):

```bash
umask 077
JWT=$(openssl rand -base64 48); SETUP=$(openssl rand -base64 32)
# записать в /etc/rezhim/server.env (root:root 0600) руками оператора
```

### 2.3. Web Push (VAPID)

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `REZHIM_PUSH_ENABLED` | `false` | Включить Web Push. Без него `/v1/push/*` для подписок вернёт `push_disabled`/`push_not_subscribed`. |
| `REZHIM_VAPID_PUBLIC_KEY` | *(пусто)* | Публичный ключ P-256, base64url (87 симв.). Единственный ключ, который видит клиент (`GET /v1/push/vapid-public-key`). |
| `REZHIM_VAPID_PRIVATE_KEY` | *(пусто)* | Приватный ключ, base64url. **Секрет.** Пара генерируется: `node -e "console.log(require('web-push').generateVAPIDKeys())"` из `apps/server` с установленными зависимостями. |
| `REZHIM_VAPID_SUBJECT` | *(пусто)* | Контакт владельца: `mailto:admin@glazkam.ru` или `https://glazkam.ru/contact`. Обязателен для Web Push (RFC 8292). |
| `REZHIM_PUSH_WORKER` | `false` | Запускать периодический worker доставки (каждые `REZHIM_PUSH_WORKER_INTERVAL_MS`, по умолчанию `15000`). Без worker'а подписки принимаются, но уведомления не уходят. |
| `REZHIM_PUSH_PROVIDER_ALLOWLIST` | `fcm.googleapis.com,web.push.apple.com,updates.push.services.mozilla.com,push.opera.com,push.easyring.app,push.samsung.com,wp.lg.com` | Хосты push-провайдеров, которым сервер **разрешает** делать исходящие запросы (SSRF-защита, §4). Точное совпадание имени. Если задана — **полностью** заменяет дефолт. Расширяйте только при появлении нового реального провайдера. |
| `REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS` | `false` | Отключить DNS-проверку приватных адресов для endpoint. **Только для локальной разработки с мок-провайдером. В production никогда `1`.** |
| `REZHIM_PUSH_SEND_TIMEOUT_MS` | `10000` | Таймаут сокета одного push-запроса. |
| `REZHIM_PUSH_MAX_JOBS_PER_DEVICE` | `40` | Активных (pending) отложенных уведомлений на устройство. Замены по тому же `key` не считаются. |
| `REZHIM_PUSH_HORIZON_HOURS` | `48` | Максимальный горизонт планирования `dueAt`. |

### 2.4. Лимиты и приглашения

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `REZHIM_INVITE_TTL_HOURS` | `24` | Срок жизни кода приглашения. |
| `REZHIM_MAX_MEMBERS` | `2` | Максимум активных родителей в семье (1…10). По ТЗ — 2. |
| `REZHIM_MAX_OPS_PER_PUSH` | `200` | Операций в одном батче. |
| `REZHIM_MAX_PULL_LIMIT` | `500` | Верхняя граница `limit` в pull. |

### 2.5. ИИ-ассистент (MCP) и видеоняня

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `REZHIM_PUBLIC_URL` | *(пусто)* | Публичный адрес API: `https://glazkam.ru/api`. Пусто — MCP и OAuth выключены (`mcpEnabled: false`). Только `https://` (кроме localhost). |
| `REZHIM_TZ` | `Europe/Moscow` | Часовой пояс семьи: в нём сервер считает «сегодня», план и время из голосовых команд агента. Неизвестный пояс — ошибка на старте. |
| `REZHIM_MCP_ACCESS_TTL_HOURS` | `24` | Срок access-токена агента. |
| `REZHIM_MCP_REFRESH_TTL_DAYS` | `90` | Срок refresh-токена (с ротацией). |
| `REZHIM_MCP_CONNECT_CODE_TTL_MIN` | `15` | Срок одноразового кода подключения из приложения. |
| `REZHIM_STUN_URLS` | `stun:stun.l.google.com:19302` | STUN для видеоняни, через запятую. |
| `REZHIM_TURN_URLS` | *(пусто)* | TURN (coturn), если телефоны в разных сетях не соединяются напрямую. |
| `REZHIM_TURN_USERNAME`, `REZHIM_TURN_CREDENTIAL` | *(пусто)* | Учётка TURN — секрет, только в `server.env`. |
| `REZHIM_NANNY_POLL_MS` | `10000` | Сколько держать long-poll сигналинга. Должно быть меньше `proxy_read_timeout` nginx (30 с). |

Подробности: [ASSISTANT.md](ASSISTANT.md), [NANNY.md](NANNY.md).

Пример `/etc/rezhim/server.env` (значения-маркеры, не секреты):

```dotenv
REZHIM_HOST=127.0.0.1
REZHIM_PORT=__API_PORT__
REZHIM_DB=/var/lib/rezhim/rezhim.sqlite
REZHIM_LOG_LEVEL=info
REZHIM_ALLOWED_ORIGINS=https://glazkam.ru
REZHIM_TRUST_PROXY=1
REZHIM_JWT_SECRET=__GENERATED_48B__
REZHIM_SETUP_TOKEN=__GENERATED_32B__
REZHIM_ALLOW_LOOPBACK_SETUP=0
REZHIM_PUSH_ENABLED=1
REZHIM_VAPID_PUBLIC_KEY=__PUBLIC__
REZHIM_VAPID_PRIVATE_KEY=__PRIVATE__
REZHIM_VAPID_SUBJECT=mailto:__OPERATOR_EMAIL__
REZHIM_PUSH_WORKER=1
REZHIM_PUBLIC_URL=https://glazkam.ru/api
REZHIM_TZ=Europe/Moscow
```

Имена для systemd-шаблона (`__HOST_ENV_NAME__` = `REZHIM_HOST`, `__PORT_ENV_NAME__` = `REZHIM_PORT`, `__DATABASE_ENV_NAME__` = `REZHIM_DB`, `__JWT_SECRET_ENV_NAME__` = `REZHIM_JWT_SECRET`, `__SETUP_TOKEN_ENV_NAME__` = `REZHIM_SETUP_TOKEN`, `__PUBLIC_ORIGIN_ENV_NAME__` = `REZHIM_ALLOWED_ORIGINS`, `__VAPID_PUBLIC_KEY_ENV_NAME__` = `REZHIM_VAPID_PUBLIC_KEY`, `__VAPID_PRIVATE_KEY_ENV_NAME__` = `REZHIM_VAPID_PRIVATE_KEY`, `__VAPID_SUBJECT_ENV_NAME__` = `REZHIM_VAPID_SUBJECT`).

## 3. Безопасный bootstrap (первичная настройка)

`POST /v1/setup` создаёт семью, первого родителя и устройство и возвращает JWT. Защита по умолчанию:

- **Задан `REZHIM_SETUP_TOKEN`** → обязателен заголовок `X-Setup-Token`, сравнение за постоянное время; неверный — 401 `setup_token_invalid`. Это **единственный** рекомендуемый путь в production.
- **Не задан** → разрешено только с loopback (`127.0.0.1`, `::1`) и только при `REZHIM_ALLOW_LOOPBACK_SETUP=1`. **Ловушка:** reverse-proxy на той же машине (nginx → `127.0.0.1`) делает *любого* внешнего клиента «loopback» с точки зрения сервера. Поэтому запрос с заголовками `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` / `X-Real-IP` считается **проксированным** и в loopback-режиме отклоняется: 403 `setup_proxy_forbidden`. Через nginx без токена бутстрап невозможен.
- Уже настроено → 403 `already_bootstrapped`. Троттлинг 10/15 мин на IP.

Процедура:

```bash
# на машине владельца, токен — из защищённого источника, не из истории shell
curl -sS -X POST https://glazkam.ru/api/setup \
  -H 'Content-Type: application/json' -H "X-Setup-Token: $SETUP_TOKEN" \
  -d '{"displayName":"Мама","deviceLabel":"Телефон мамы"}'
# → {"token": "...", "familyId": "...", ...} — сохранить токен на устройстве, в чат не выводить.
```

Для реального клиента токен вводится в приложении («Настройки → Подключить»), а не через curl: curl-пример — только проверка маршрута.

## 4. Web Push и SSRF

Endpoint подписки — URL, по которому ходит **сервер**. Защита (см. `docs/SYNC.md` §4.1): только `https://`, порт 443, без userinfo/фрагмента/литерального IP, хост точно из `REZHIM_PUSH_PROVIDER_ALLOWLIST`, при сохранении **и** перед отправкой DNS-резолв проверяется на приватные/loopback/link-local/CGNAT/ULA адреса, соединение закрепляется за проверенным адресом, редиректы не следуются. Исходящие HTTPS к push-провайдерам нужны worker'у — не запрещайте их firewall'ом полностью; при необходимости ограничьте адресами провайдеров из allowlist.

## 5. nginx: проксирование `/v1`

Сервер слушает `/v1/...` и `/health` на `127.0.0.1:__API_PORT__` (по шаблону — `8787`). Шаблон `deploy/nginx/rezhim.conf.template` (актуальный, проверен) переписывает префикс: публичный `https://glazkam.ru/api/<X>` → `http://127.0.0.1:8787/v1/<X>`. Завершающий `/` в `proxy_pass` обязателен.

**Единый публичный контракт (без изменений в backend):** клиентская база API — **`https://glazkam.ru/api`**, суффиксы запросов — **без** второго `/v1`. Пример: `POST https://glazkam.ru/api/sync/push` → внутри `/v1/sync/push`; `GET https://glazkam.ru/api/me` → `/v1/me`. `https://glazkam.ru/api/v1/setup` — **ошибка** (получилось бы `/v1/v1/setup`, 404). Публичные `/v1/*`, `/health`, `/healthz` закрыты (404); health проверяется только локально.

```nginx
# фрагмент актуального шаблона deploy/nginx/rezhim.conf.template (server 443):
location = /api { return 404; }
location /api/ {
    proxy_pass http://127.0.0.1:8787/v1/;   # trailing slash обязателен: /api/X → /v1/X
    proxy_http_version 1.1;
    proxy_set_header Host glazkam.ru;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;   # перезаписываем, не дополняем
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Connection "";
    proxy_connect_timeout 5s;
    proxy_read_timeout 30s;
    proxy_send_timeout 30s;
    proxy_hide_header Cache-Control;
    proxy_hide_header Expires;
    proxy_hide_header Content-Security-Policy;
    proxy_hide_header X-Powered-By;
    proxy_cache off;
    proxy_no_cache 1;
    client_max_body_size 256k;   # = REZHIM_MAX_BODY_BYTES, 413 отдаёт backend
}
# /health, /healthz, /v1 публично не открываются (return 404 в шаблоне).

# Метаданные OAuth для MCP-клиентов (RFC 9728 / RFC 8414) ищутся в корне домена:
location ^~ /.well-known/oauth- {
    proxy_pass http://127.0.0.1:8787/v1/.well-known/oauth-;
    # те же proxy_set_header, что и для /api/
}
location ^~ /.well-known/openid-configuration {
    proxy_pass http://127.0.0.1:8787/v1/.well-known/openid-configuration;
}
```

База клиента в HTTP-binding — **`https://glazkam.ru/api`** (без `/v1`). Имена маршрутов в `docs/SYNC.md` — внутренние (`/v1/...`); на проводе клиент добавляет их к базе без `/v1`. `X-Forwarded-For` **перезаписывается** (`$remote_addr`), поэтому `REZHIM_TRUST_PROXY=1` безопасен, а loopback-bootstrap через nginx по-прежнему закрыт (`setup_proxy_forbidden`).

`/api/*` — `no-store`, не попадает в SPA fallback, `Retry-After` пробрасывается как есть (nginx не трогает пользовательские заголовки ответа).

## 6. Миграции

Drizzle-миграции лежат в `apps/server/drizzle/` (`0000_*.sql` … `0003_agent_oauth.sql`, `meta/_journal.json`) и применяются **автоматически при старте** `openDb()` (и CLI `npm run db:migrate` — тот же код). Журнал — таблица `__drizzle_migrations` в самой БД. Новая версия сервера с новой миграцией изменяет схему при первом запуске — это изменение БД, поэтому **перед первым запуском новой версии нужна резервная копия** (§7).

Правила:
- **Никогда** не редактировать уже применённый `0000_*.sql` / `0001_*.sql`. Новые изменения — только новая миграция (`npm run db:generate` → `drizzle/000N_*.sql` + обновлённый `meta/`), что и было сделано для `0001` (`ALTER TABLE change_log ADD fields`).
- SQLite в WAL-режиме (`journal_mode=WAL`, `busy_timeout=5000`, `foreign_keys=ON`). Рядом с файлом появятся `-wal` и `-shm` — это нормально, они **часть БД** для backup.
- Откат кода **не откатывает** миграции. Схема `0001` обратно совместима с кодом `0000` (добавлен nullable-столбец), но в общем случае — восстанавливайте pre-release копию БД (см. `deploy/README.md` §5).

Проверка применённых миграций:

```bash
cd /opt/rezhim/current/apps/server
REZHIM_DB=/var/lib/rezhim/rezhim.sqlite node dist/db/migrate-cli.js   # читает каталог, ничего не меняет кроме наката недостающих
```

## 7. Резервное копирование и откат

Данные: один файл `rezhim.sqlite` + `rezhim.sqlite-wal` / `rezhim.sqlite-shm`. Внутри — записи ребёнка, члены семьи, устройства, HMAC-коды приглашений, **секрет JWT** (если `REZHIM_JWT_SECRET` не задан явно) и HMAC-ключ приглашений. Копия = секреты; хранить закрыто (`0600`), в зашифрованном виде, вне web-root и репозитория.

Согласованная копия (только после разрешения; работает **один** из способов):

```bash
# Способ 1 — есть sqlite3 CLI (предпочтительно, без остановки):
sudo -u rezhim sqlite3 /var/lib/rezhim/rezhim.sqlite ".backup '/var/backups/rezhim/rezhim-$(date +%F-%H%M).sqlite'"
sudo -u rezhim sqlite3 '/var/backups/rezhim/rezhim-<...>.sqlite' 'PRAGMA integrity_check;'   # → ok

# Способ 2 — без CLI: согласованно остановить, скопировать весь каталог, запустить.
systemctl stop rezhim-server
install -d -m 0700 -o root -g root /var/backups/rezhim-$(date +%F-%H%M)
cp -a /var/lib/rezhim/. /var/backups/rezhim-$(date +%F-%H%M)/
systemctl start rezhim-server && curl -fsS http://127.0.0.1:__API_PORT__/health
```

`cp` работающей БД в WAL-режиме без остановки **не** даёт согласованной копии; `kill -9` — не процедура.

Вместе с БД сохранить (отдельно, закрыто): операторские копии `server.env`, nginx-конфигурацию с CSP-хешами, unit, `release-manifest.json` текущего release.

Восстановление: остановить сервис, сохранить **текущую** БД отдельной копией (в ней могут быть несинхронизированные записи), положить копию **вместе с её WAL/SHM**, выставить владелец `rezhim:rezhim` и `0600`, запустить, проверить `/health` и вход обоих родителей. Секреты JWT/setup/VAPID при восстановлении **не менять** — иначе все устройства и подписки станут недействительными.

Откат кода: переключить `/opt/rezhim/current` на сохранённый release, `nginx -t` при смене nginx-конфигурации, перезапустить сервис, проверить `/health`. Миграции не откатываются (§6).

## 8. Проверка после запуска (без secrets в выводе)

```bash
systemctl status rezhim-server --no-pager           # active (running)
ss -ltn | grep __API_PORT__                          # только 127.0.0.1:__API_PORT__, НЕ 0.0.0.0
curl -fsS http://127.0.0.1:__API_PORT__/health       # {"ok":true,...}
curl -fsS https://glazkam.ru/api/status               # {"bootstrapped":false,...} до setup
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://glazkam.ru/api/setup \
  -H 'Content-Type: application/json' -d '{"displayName":"x"}'          # 403 setup_proxy_forbidden (через nginx без токена)
curl -sS -o /dev/null -w '%{http_code}\n' https://glazkam.ru/api/me  # 401 token_missing
curl -sS -o /dev/null -w '%{http_code}\n' https://glazkam.ru/v1/me   # 404: прямой /v1 публично закрыт
curl -sS -o /dev/null -w '%{http_code}\n' https://glazkam.ru/health # 404: health только локально
curl -fsS https://glazkam.ru/.well-known/oauth-protected-resource/api/mcp   # JSON с resource …/api/mcp
journalctl -u rezhim-server -n 50 --no-pager         # нет токенов/кодов в выводе
```

После начальной настройки (`bootstrapped: true`): повторный `POST /v1/setup` с верным токеном → 403 `already_bootstrapped`; второй родитель подключается по коду приглашения из приложения.

## 9. Ограничения этого release

- Web Push реально **не проверялся** на устройствах: подписки принимаются, SSRF-защита покрыта unit-тестами, но доставка до Apple/Google/Mozilla с этого сервера не запускалась (нет VAPID-ключей и домена).
- `better-sqlite3` требует lifecycle-скрипт при `npm ci` на целевой машине (§1.1); fresh cold-start с реальным native-бинарником и миграциями проверяется на реальном pack отдельно (шаблонные unit-тесты это не доказывают).
- Публичная база API — `https://glazkam.ru/api` (nginx → `/v1/`); клиент обязан слать суффиксы **без** `/v1`, иначе `/v1/v1/…` → 404.
- Один инстанс = одна семья (по ТЗ). Горизонтальное масштабирование не предусмотрено; SQLite в WAL допускает один writer.
- Observer-роль — v2, не реализована; все родителя — `parent` с полными правами.
