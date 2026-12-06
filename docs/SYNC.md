# Синхронизация «Режима»: HTTP-контракт сервера

Сервер — Fastify + SQLite (better-sqlite3, Drizzle-миграции), один инстанс = одна семья, максимум два активных родителя. Все маршруты, кроме `/health`, `/v1/status`, `/v1/setup`, `/v1/join`, требуют заголовок `Authorization: Bearer <JWT>`.

Маршруты ниже — **внутренние** пути backend (`/v1/...`). Публично (через nginx, шаблон `deploy/nginx/rezhim.conf.template`) база клиента — **`https://glazkam.ru/api`**, и nginx переписывает `/api/<X>` → `/v1/<X>`: например `POST https://glazkam.ru/api/sync/push`. Суффиксы добавляются к базе **без** второго `/v1` (`/api/v1/...` → 404). `/health` и `/v1/*` публично закрыты. Формат тел — `application/json; charset=utf-8`. Ответ всегда объект; ошибка — `{ "error": { "code": "...", "message": "...", "details": {...}? } }`.

## 1. Аутентификация

| Способ | Что получает клиент |
|---|---|
| `POST /v1/setup` (первичная настройка) | `token` (JWT), `familyId`, `memberId`, `deviceId`, `displayName`, `ttlDays`, `note` |
| `POST /v1/join` (второй родитель по коду) | `token`, `familyId`, `memberId`, `deviceId`, `displayName` |

JWT (HS256), claims на проводе: `sub` = deviceId, `member_id`, `family_id`, `iat`, `exp`. **Все claims обязательны**: токен без `exp`/`iat` отклоняется. TTL по умолчанию 365 дней (`REZHIM_JWT_TTL_DAYS`). Кэш проверки на сервере ограничен `exp` — токен, у которого истёк срок, не проходит дальше даже при «попадании» в кэш.

Каждый запрос с токеном проверяет: устройство не отозвано (`device.revoked_at IS NULL`), родитель не отозван, `member.family_id == token.family_id`.

Коды 401: `token_missing`, `token_invalid`, `device_revoked`, `member_revoked`.

### 1.1. Первичная настройка — `POST /v1/setup`

Безопасность по умолчанию:
- Если задан `REZHIM_SETUP_TOKEN` — обязателен заголовок `X-Setup-Token`, сравнение за постоянное время. 401 `setup_token_invalid` при неверном.
- Если токен **не** задан — настройка разрешена **только с loopback** (`127.0.0.1`, `::1`) и только когда `REZHIM_ALLOW_LOOPBACK_SETUP=1` (по умолчанию `1`). Запрос, пришедший с заголовками `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` / `X-Real-IP`, считается **проксированным** и в loopback-режиме отклоняется: 403 `setup_proxy_forbidden` — иначе бутстрап открыт любому через reverse-proxy на localhost.
- `REZHIM_ALLOW_LOOPBACK_SETUP=0` — 403 `setup_disabled` без токена.
- Уже настроено — 403 `already_bootstrapped`.
- Троттлинг: 10 попыток / 15 мин на IP, дальше 429 `setup_throttled` (+ `Retry-After`).

Тело: `{ "displayName": "Мама", "deviceLabel"?: "Телефон мамы" }` (оба ≤ 40 символов, `deviceLabel` по умолчанию «Основное устройство»). Ответ 201.

### 1.2. Приглашение второго родителя

- `POST /v1/invites` (auth) → 201 `{ inviteId, code, expiresAt, ttlHours }`. `code` — ровно 6 цифр, показывается один раз, в БД хранится только HMAC. TTL 24 ч (`REZHIM_INVITE_TTL_HOURS`). Новое приглашение отзывает предыдущее (ротация). Если в семье уже `REZHIM_MAX_MEMBERS` активных — 403 `member_limit`.
- `GET /v1/invites/active` (auth) → `{ invite: { inviteId, createdAt, expiresAt } | null }`.
- `POST /v1/join` → тело `{ "code": "123456", "displayName": "Папа", "deviceLabel"? }`. Код толерантен к пробелам и дефисам (`123 456`, `123-456`). Ошибки: 403 `invite_code_invalid` (формат), 401 `invite_invalid` / `invite_used` / `invite_expired`, 404 `not_bootstrapped`, 403 `member_limit`. Троттлинг: 5 попыток/код за 15 мин (дальше экспоненциальная блокировка до 1 ч), 20 попыток/IP за 15 мин — 429 `invite_throttled`.

### 1.3. Прочее

- `GET /health` → `{ ok: true, time: ISO }`, без авторизации.
- `GET /v1/status` → `{ bootstrapped, pushEnabled, pushConfigured, version: 'v1' }`, без авторизации, секретов не раскрывает.
- `GET /v1/me` (auth) → `{ memberId, displayName, deviceId, familyId, members: [{ id, displayName, role }], serverCursor }`. `role` всегда `parent` (Observer — v2, не реализован).
- `PATCH /v1/me` (auth) → `{ displayName }` (1…40 симв.). Меняется **только своё** имя: имя партнёра правится только отзывом участника. Ошибка схемы — 400 `request_invalid`.
- `GET /v1/devices` (auth) → `{ devices: [{ id, label, owner, isSelf, createdAt, lastSeenAt, revokedAt }] }` — все устройства семьи с именами владельцев; `isSelf` — устройство текущего токена.
- `DELETE /v1/devices/:id` (auth) → `{ revoked: true, deviceId }`. Отозвать может любой родитель (своё или чужое устройство) — иначе потерянный телефон нельзя обезвредить. Чужое/несуществующее устройство семьи — 404 `device_not_found`; повторный отзыв идемпотентен (`{ revoked: false, alreadyRevoked: true }`). **Последнее активное устройство отозвать нельзя** — 403 `last_device`, чтобы семья не осталась без доступа к своим данным. После отзыва токен устройства сразу даёт 401 `device_revoked`.

## 2. Очередь изменений

Ключевая идея (ТЗ §10): клиент ведёт локальную очередь операций и отправляет батчем при появлении сети. Сервер применяет **весь батч атомарно** (одна транзакция SQLite `IMMEDIATE`): либо все операции записаны, либо ничего.

### 2.1. `POST /v1/sync/push` (auth)

Тело:

```json
{
  "ops": [
    {
      "operationId": "0198a1b2-.... | любая строка 8…64 симв. [A-Za-z0-9_-]",
      "entity": {
        "id": "uuid-v4 | \"settings\"",
        "type": "sleep | feed | diaper | settings",
        "byMember": "<memberId из /v1/me>",
        "baseRev": 3,
        "updatedAt": "2026-12-05T14:03:00+03:00",
        "tz": "Europe/Moscow",
        "deletedAt": "2026-12-05T15:00:00Z" | null | (отсутствует),
        "data": { ...полная запись... }
      }
    },
    {
      "operationId": "…то же для существующей записи, только изменённые поля…",
      "entity": {
        "id": "uuid-v4 | \"settings\"",
        "type": "feed",
        "byMember": "<memberId>",
        "baseRev": 3,
        "updatedAt": "2026-12-05T14:03:00+03:00",
        "tz": "Europe/Moscow",
        "fields": { "amountMl": 150 }
      }
    }
  ]
}
```

- `operationId` — идемпотентность. Повтор того же `operationId` (в той же семье) возвращает `status: "duplicate"` и **не создаёт ревизию**. Дубликат `operationId` внутри одного батча — 400 `duplicate_operation_in_batch`. **Всегда уникальный `operationId` на операцию** — иначе повтор вернёт `duplicate` (200) до какой-либо валидации.
- `baseRev` — **обязателен** (целое ≥ 0): rev записи, от которого клиент построил операцию (обычно последний синхронизированный). По нему сервер берёт снимок полей из журнала и делает three-way merge. Без `baseRev` — 400 `push_request_invalid`.
- `byMember` обязан равняться `memberId` из токена — 403 `member_mismatch` (нельзя приписать запись партнёру).
- `updatedAt` — ISO-8601 **с обязательным смещением** (`Z` или `±HH:MM`); это клиентская метка времени, участвует в LWW. Ставится **только** полям из `fields` (или всем полям полной `data`).
- **`data` или `fields`, ровно одно из двух** (иначе 400 `push_request_invalid`):
  - `data` — полная запись по схеме типа (§2.2). **Обязательна для новой записи** (`baseRev: 0`, записи ещё нет).
  - `fields` — partial-патч `{ "поле": значение }`: только реально изменённые клиентом поля, в тех же именах, что `data`. Для `settings` допускается вложенный partial `notifications: { "wake": true }` — он **мержится** с текущим объектом, а не заменяет его. Для новой записи `fields` не принимается (400 `entity_patch_on_create`). Пустой `{}` — 400 `entity_patch_empty`, **кроме** операции «только tombstone»: `fields: {}` + `deletedAt` (ISO или `null`) — допустим и **не рестампит ни одного поля данных** (удаление/восстановление меняет только `deletedAt`; слать фиктивное «неизменённое» поле нельзя — оно получит новую метку). Неизвестное поле — 400 `entity_patch_invalid` с `details.issues[].path = "<имя поля>"` (для вложенного — `notifications.hunger`).
- Лимит: ≤ `REZHIM_MAX_OPS_PER_PUSH` (200) операций, иначе 400 `batch_too_large`. Тело ≤ `REZHIM_MAX_BODY_BYTES` (256 КБ), иначе 413 `body_too_large`.

Сервер всегда валидирует **целую** запись: при `fields` он собирает `текущие данные ⊕ патч` и проверяет инварианты результата (например, `endAt ≥ startAt`). Поэтому патч, корректный по схеме, но ломающий инвариант, даёт 400 `entity_data_invalid`, а запись не меняется.

Ответ 200:

```json
{
  "ops": [
    {
      "operationId": "...",
      "entityId": "...",
      "status": "applied | unchanged | duplicate",
      "rev": 4,
      "seq": 17 | null,
      "conflicts": [ { "id": "...", "kind": "sleep_overlap", "entityA": "...", "entityB": "...", "deltaMin": 30 } ]
    }
  ],
  "serverCursor": 17
}
```

`status`:
- `applied` — записана новая ревизия, `seq` — номер изменения в общем журнале семьи.
- `unchanged` — операция ничего не изменила (повтор уже применённого содержимого), `seq: null`, ревизия не создаётся.
- `duplicate` — этот `operationId` уже применялся, возвращается сохранённый `entityId` и исходный `seq`.

`serverCursor` — текущая верхняя граница монотонного курсора семьи (см. pull).

### 2.2. Формат записи: `data` по типам

Все схемы `.strict()` — неизвестные поля отклоняются (400 `entity_data_invalid` / `entity_patch_invalid`, в `details.issues[]` приходит `path` = имя неизвестного поля).

Лимиты — **общий контракт с клиентом (DATA `src/lib/model.ts`)**: сервер не строже и не мягче клиента, чтобы данные, которые клиент считает валидными, не отбрасывались и не обрезались молча.

- `sleep`: `{ startAt: ISO-datetime, endAt: ISO-datetime | null, kind: 'nap' | 'night' }` (`endAt: null` — сон идёт; `endAt ≥ startAt`).
- `feed`: `{ at: ISO-datetime, kind: 'breast_l' | 'breast_r' | 'bottle' | 'solid', amountMl: int 0…5000 | null, durationSec: int 0…86400 | null, note: string ≤ 2000 }`.
- `diaper`: `{ at: ISO-datetime, kind: 'wet' | 'dirty' | 'mixed' }`.
- `settings`: `{ name: string ≤ 120 (пустое имя допустимо — «ребёнок ещё не назван»), birthAt: "YYYY-MM-DD" | ISO-datetime | "" (пусто — дата не введена), edd: "YYYY-MM-DD" | ISO-datetime | null, sex: 'm' | 'f' | null, softMode: bool, gestationWeeks: int 20…45, manualWindowMin: int 5…600 кратное 5 | null, regressionEnabled: bool, riseTime: 'HH:MM', bedtime: 'HH:MM', theme: 'auto' | 'light' | 'dark', quietStart: 'HH:MM', quietEnd: 'HH:MM', notifications: { early, settle, late, wake: bool } }`.

`ISO-datetime` — обязательно с секундами/смещением (`2026-12-05T14:03:00Z` или `+03:00`); дата без времени для **событий** (сон/кормление/подгузник) не принимается — она неоднозначна между устройствами. Дата без времени допустима только для `birthAt`/`edd` (дата родов не зависит от пояса). Невозможные даты (`2026-02-31`) отклоняются.

`id` записи — UUID v4 (строчные/прописные допустимы) или литерал `settings`. Иной формат — 400 `push_request_invalid` (`id` проверяется схемой запроса, отдельного кода для него нет). `id`, занятый другой семьёй — 403 `entity_foreign`. Тип не совпадает с существующим — 409 `entity_type_mismatch`.

### 2.3. Per-field LWW: как сервер сливает правки

Внутри сервер хранит каждое поле как `{ "v": <значение>, "at": <метка клиента>, "by": <memberId> }` — **карта полей** (пример ниже в pull). Вложенный объект `settings.notifications` разворачивается в ключи `notifications.early`, `notifications.settle`… — независимый LWW по каждому флагу.

Алгоритм (для существующей записи):

1. **Three-way merge по `baseRev`.** Сервер берёт снимок полей на `baseRev` (это `base`). Поле считается «изменённым клиентом» только если `incoming.v !== base.v`. Если клиент поле **не менял** (значение совпало с base), сервер оставляет текущее значение — даже если партнёр уже успел его изменить. Это защищает от затирания правки партнёра устаревшей копией строки.
2. Если оба меняли одно поле — **last-write-wins по `at`**. При **равных** `at` в основном пути выигрывает операция, применённая сервером позже (бо́льший `seq`): сервер сериализует все записи, поэтому обе стороны сходятся в одном результате без участия часов устройства.
3. **Fallback** (снимок на `baseRev` недоступен — журнал очищен, `baseRev` слишком старый): чистый per-field LWW по `at`, где при равных `at` выигрывает лексикографически больший `by`. В этом режиме устаревшая копия строки всё же может перезаписать поля с более ранней меткой — клиенту **обязательно** слать актуальный `baseRev`.
4. `deletedAt` — тоже поле с LWW. Ключ **отсутствует** = «удаление не трогали» (tombstone сохраняется); `null` = явное восстановление (снимает tombstone, если `updatedAt` позже удаления); строка ISO = мягкое удаление.

**Контракт для клиента (рекомендуемый путь):** присылайте `fields` с **только реально изменёнными полями** и **актуальным `baseRev`**. Тогда: (а) нетронутые поля сохраняют свои per-field часы и автора; (б) даже при fallback (`baseRev`-снимок недоступен) устаревшая копия строки не может затереть поля партнёра — их просто нет в операции. Полная `data` допустима и тоже не рестампит поля, чьи значения совпали с `baseRev`-снимком (three-way), но при **fallback** (`baseRev: 0`, журнал очищен) полная устаревшая `data` перезапишет более ранние правки партнёра — поэтому полную `data` для правок не используйте, только для создания.

Per-field карта в pull: `fields.<поле>.by` — **кто поменял это поле** (редактор), `at` — когда (клиентская метка). `byMember` на уровне записи — кто её **создал** (фиксируется, не меняется). Так «запись партнёра с именем автора» (ТЗ §10) выполняется для каждого поля отдельно.

Пример: A меняет `amountMl` 100→150 в 11:00 (baseRev 1), B офлайн меняет `note` в 12:00 (baseRev 1, в его копии `amountMl` всё ещё 100). Итог: `amountMl: 150`, `note: "noteB"` — поле `amountMl` B не менял (100 == base), поэтому правка A сохраняется.

### 2.4. `POST /v1/sync/pull` (auth)

Тело: `{ "cursor": 16, "limit": 200 }`. `cursor` — последний полученный `seq` (0 при первом заходе), `limit` 1…`REZHIM_MAX_PULL_LIMIT` (500), по умолчанию 200.

Ответ 200:

```json
{
  "changes": [
    {
      "seq": 17,
      "kind": "entity",
      "payload": {
        "id": "...", "type": "feed", "byMember": "...", "rev": 4,
        "updatedAt": "2026-12-05T14:03:00+03:00",
        "deletedAt": null,
        "tz": "Europe/Moscow",
        "data": { "at": "...", "kind": "bottle", "amountMl": 150, "durationSec": null, "note": "noteB" },
        "fields": {
          "at":       { "v": "2026-12-05T13:00:00Z",   "at": "2026-12-05T13:00:00Z",   "by": "<memberId>" },
          "amountMl": { "v": 150,                       "at": "2026-12-05T11:00:00Z",   "by": "<memberId A>" },
          "note":     { "v": "noteB",                   "at": "2026-12-05T12:00:00Z",   "by": "<memberId B>" }
        }
      }
    },
    {
      "seq": 18,
      "kind": "conflict",
      "payload": { "id": "...", "type": "sleep", "entityA": "...", "entityB": "...", "kind": "sleep_overlap", "deltaMin": 30, "detectedAt": "...", "resolvedAt": null }
    }
  ],
  "cursor": 18,
  "hasMore": false,
  "serverNow": "2026-12-05T17:55:39.016Z"
}
```

Правила:
- `changes` — в порядке `seq`. Для `kind: "entity"` отдаётся **снимок на момент этой ревизии** (из журнала), а не текущее состояние: журнал append-only, клиент обязан увидеть каждую ревизию по порядку. Если у старой записи журнала нет снимка — текущее состояние строки.
- `cursor` в ответе = `seq` последней отданной записи (или входной, если ничего нового). Клиент сохраняет его и шлёт в следующий pull.
- `hasMore: true` — сразу повторить pull с новым `cursor`.
- Серверный `seq` монотонный и не зависит от часов устройства; перевод времени на телефоне ничего не ломает.
- `conflict` — плашка «у вас разные записи» (ТЗ §10): две записи сна разных родителей, пересекающиеся с расхождением старта > 15 мин (`sleep_overlap`) или совпадающим стартом, но расхождением конца > 15 мин (`sleep_end_disagree`). `id` конфликта стабилен для пары `(entityA, entityB)` — оба рода видят один и тот же `id`; повторная детекция обновляет ту же запись и отдаётся в pull отдельным `seq`. Обе записи остаются видимы; разрешение — на клиенте (`resolvedAt` остаётся `null`).

### 2.5. Настройки — `GET/PATCH /v1/settings`

- `GET /v1/settings` → `{ settings: {...} | null, meta?: { rev, updatedAt, byMember, deletedAt } }`.
- `PATCH /v1/settings` → тело = полный объект `settings` (та же схема, что `type: 'settings'`). Любой из **двух родителей** имеет полные права на настройки семьи (право по роли `parent`, а не по автору первой записи). Ответ: `{ settings, rev, result: <как op в push> }`.
- `byMember` — **автор создания** записи; он фиксируется навсегда и не меняется правкой партнёра. Партнёр не может приписать запись себе и не может «перехватить» чужую: `byMember` в операции обязан равняться `memberId` из токена (403 `member_mismatch`).
- Настройки семьи удалить нельзя: tombstone на `id: "settings"` — 400 `settings_not_deletable`.

`PATCH` — удобный сахар для UI; под капотом — та же операция `push` с `baseRev` = текущему `rev` настроек (все отличающиеся поля считаются изменёнными). Для офлайн-правок используйте очередь (`push`), не `PATCH`.

### 2.6. `GET /v1/entities/:id` (auth)

Текущее состояние записи: `{ entity: { id, type, byMember, rev, updatedAt, tz, deletedAt, data, fields } }`. 404 `entity_not_found`. Удалённая запись (tombstone) возвращается с `deletedAt: ISO` — клиент сам решает, скрывать ли её.

### 2.7. `GET /v1/sync/cursor` (auth)

`{ cursor: <число> }` — верх монотонного курсора семьи без выдачи изменений (для быстрой проверки «есть ли что тянуть»).

## 3. Ошибки

| HTTP | code | Когда |
|---|---|---|
| 400 | `body_invalid_json` | тело не JSON |
| 400 | `request_invalid` / `push_request_invalid` / `pull_request_invalid` / `settings_invalid` / `schedule_invalid` / `cancel_invalid` | схема запроса (в `details.issues[]` — пути полей) |
| 400 | `entity_data_invalid` | данные записи (или результат наложения патча на текущую запись) не проходят схему/инварианты типа |
| 400 | `entity_patch_invalid` / `entity_patch_empty` / `entity_patch_on_create` | патч `fields`: неизвестное/невалидное поле (`details.issues[].path` = имя) / пустой `{}` / `fields` для новой записи вместо полной `data` |
| 400 | `duplicate_operation_in_batch` | `operationId` повторяется внутри батча |
| 400 | `settings_not_deletable` | попытка поставить tombstone на `settings` (настройки семьи удалить нельзя) |
| 400 | `push_due_past` / `push_due_horizon` / `push_due_invalid` | `dueAt` в прошлом / дальше горизонта / не дата |
| 400 | `batch_too_large` | больше `REZHIM_MAX_OPS_PER_PUSH` операций |
| 400 | `push_endpoint_invalid` / `push_endpoint_untrusted_host` / `push_endpoint_private_address` / `push_endpoint_unresolvable` | подписка Web Push: не https / userinfo / порт ≠ 443 / хост не из allowlist / резолвится в приватный адрес |
| 401 | `token_missing` / `token_invalid` / `device_revoked` / `member_revoked` / `setup_token_invalid` / `invite_invalid` / `invite_used` / `invite_expired` | аутентификация |
| 403 | `origin_forbidden` | CORS: Origin не в `REZHIM_ALLOWED_ORIGINS` |
| 403 | `already_bootstrapped` / `setup_disabled` / `setup_loopback_only` / `setup_proxy_forbidden` | первичная настройка |
| 403 | `member_limit` / `invite_code_invalid` / `member_mismatch` / `entity_foreign` | права / лимиты |
| 403 | `settings_forbidden` | роль участника не `parent` (Observer — v2, прав на настройки не даёт) |
| 403 | `last_device` | отзыв последнего активного устройства семьи |
| 404 | `not_bootstrapped` / `entity_not_found` / `device_not_found` / `push_not_subscribed` / `push_disabled` | нет объекта |
| 409 | `entity_type_mismatch` | тип записи не совпадает |
| 413 | `body_too_large` | тело больше `REZHIM_MAX_BODY_BYTES` |
| 415 | `media_type_invalid` | не `application/json` |
| 429 | `setup_throttled` / `invite_throttled` / `push_job_limit` | лимиты частоты; `details.retryAfterSec` **и** заголовок `Retry-After` (секунды) |
| 500 | `internal` | всё остальное; подробности только в логе сервера |

## 4. Web Push

Включается `REZHIM_PUSH_ENABLED=1` + `REZHIM_VAPID_PUBLIC_KEY` / `REZHIM_VAPID_PRIVATE_KEY` / `REZHIM_VAPID_SUBJECT`; worker доставки — `REZHIM_PUSH_WORKER=1`.

### 4.1. Защита от SSRF (обязательно к прочтению)

Endpoint подписки — это URL, по которому **сервер** будет ходить. Поэтому:

- Разрешены только `https://`, порт 443, без `userinfo` (`user:pass@`), без фрагмента, **без литерального IP** — только имя хоста.
- Хост обязан **точно** совпадать с одним из allowlist-провайдеров. По умолчанию: `fcm.googleapis.com`, `web.push.apple.com`, `updates.push.services.mozilla.com`, `push.opera.com`, `push.easyring.app`, `push.samsung.com`, `wp.lg.com`. Расширяется через `REZHIM_PUSH_PROVIDER_ALLOWLIST` (перечень через запятую; **полностью** заменяет дефолт). Суффикс-совпадения не работают: `fcm.googleapis.com.evil.example` отклоняется.
- При сохранении **и** перед каждой отправкой сервер резолвит хост: если **любой** из адресов — приватный, loopback, link-local, CGNAT, multicast, reserved, ULA — отказ. При отправке соединение закрепляется за проверенным адресом (DNS-rebinding между проверкой и запросом невозможен).
- Редиректы не следуются (3xx = ошибка доставки). Таймаут сокета — `REZHIM_PUSH_SEND_TIMEOUT_MS` (10 с).
- `REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS=1` отключает только DNS-проверку приватных адресов (для локального мок-провайдера). **Никогда** не включайте в production.

### 4.2. Маршруты

- `GET /v1/push/vapid-public-key` (auth) → `{ publicKey }` — клиент подписывается через `pushManager.subscribe({ applicationServerKey })`. 404 `push_disabled`, если push выключен.
- `PUT /v1/push/subscription` (auth) → тело `{ endpoint, keys: { p256dh, auth }, flags?: { early?, settle?, late?, wake? } }`. `flags` по умолчанию `{ early: true, settle: true, late: true, wake: false }`. Ответ 200 `{ subscriptionId, flags }`. Один endpoint = одна подписка (повторный PUT обновляет ключи/флаги и снимает отзыв).
- `GET /v1/push/subscription` (auth) → `{ subscriptions: [{ id, endpoint, flags, createdAt, lastSentAt, failCount, lastError }] }` — только активные подписки этого устройства.
- `DELETE /v1/push/subscription` (auth) → тело `{ endpoint? }`: без поля — отозвать все подписки устройства; с полем — одну. Ответ `{ revoked: <число> }`.
- `POST /v1/push/schedule` (auth) → тело `{ jobs: [{ key, kind: 'early' | 'settle' | 'late' | 'wake', dueAt: ISO, title: ≤120, body: ≤500 }], quietStart?: 'HH:MM', quietEnd?: 'HH:MM', tz?: IANA }`.
  - `key` — идентификатор слота (`[A-Za-z0-9_.:-]`, 4…96). Повторный `key` **заменяет** job (reschedule), а не создаёт новый. Дубликаты `key` внутри одного запроса схлопываются (выигрывает последний).
  - `dueAt` — не раньше `now − 60 s`, не дальше `REZHIM_PUSH_HORIZON_HOURS` (48 ч), иначе 400 `push_due_past` / `push_due_horizon`.
  - Попадание в тихие часы (`quietStart…quietEnd`, интервал может переходить полночь, часовой пояс `tz`) сдвигает доставку на конец тихих часов → `status: "deferred"`, `reason: "quiet_hours"`.
  - Флаг уведомления выключен для всех подписок устройства → `status: "suppressed"`, `reason: "flag_<kind>_off"`, job не создаётся и квоту не занимает.
  - Лимит: ≤ `REZHIM_PUSH_MAX_JOBS_PER_DEVICE` (40) **активных** (pending) job на устройство. Замены по существующему `key` и suppressed квоту не увеличивают; иначе 429 `push_job_limit`.
  - Ответ 200: `{ jobs: [{ key, status: 'scheduled' | 'deferred' | 'suppressed' | 'replaced', dueAt, jobId, reason? }], serverNow }`. `jobId` стабилен для `key`.
  - 404 `push_not_subscribed`, если у устройства нет активной подписки; 400 `push_flags_off`, если все флаги выключены.
- `POST /v1/push/cancel` (auth) → `{ keys: [...] }` → `{ cancelled: [...], notFound: [...] }`. Отменяются только pending; отменённые освобождают квоту.
- `GET /v1/push/jobs` (auth) → `{ jobs: [{ id, key, kind, dueAt, status, attempts, lastError }] }` — pending/deferred/failed, до 100, по `dueAt`.

Доставка: worker забирает созревшие pending-job'ы, шлёт Web Push каждой подписке устройства с включённым `kind`. TTL уведомления = `dueAt + 6 ч − now` (минимум 60 с). 404/410 от push-сервиса = подписка протухла → отзыв на сервере. Три неудачи → `failed`, job остаётся в `GET /v1/push/jobs` с `lastError`.

## 5. CORS

Браузерные запросы (с заголовком `Origin`) допускаются только с Origin из `REZHIM_ALLOWED_ORIGINS`; иначе 403 `origin_forbidden`. Запросы без `Origin` (нативный клиент, Capacitor, тесты) проходят. Preflight `OPTIONS` → 204 для разрешённых. `credentials` не используются — токен в `Authorization`.
