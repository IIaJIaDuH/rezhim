# Android: уведомления-будильники и сборка APK

Документ описывает нативную часть «Режима» (фаза 3 — уведомления, фаза 0/5 —
окружение и сборка). Числа и пути соответствуют состоянию репозитория на момент
реализации. Это локальная разработка, не production.

## 1. Что реализовано

Локальные будильники на Android через `@capacitor/local-notifications` (v9).
Код делится на два слоя:

- **Планировщица** `planNotifications(snapshot, nowMs, plan)` — чистая функция,
  считает какие будильники должны висеть прямо сейчас. Плагина не видит, поэтому
  именно она покрыта тестами (дедлайны, таймзоны, wrap тихих часов, флаги).
- **Граница с плагином** — `requestNotificationAccess`, `requestExactAlarms`,
  `reconcileNotifications`, `cancelNotifications`. Только применяет список.

Файлы: `src/lib/notifications.ts`, тесты `src/lib/notifications.test.ts`,
хук `src/hooks/useNotifications.ts`.

## 2. Модель уведомлений (ТЗ §8)

Якорь — **конец последнего законченного сна**, который уже случился. От него
считается окно бодрствования движком (`windowFor`) и локальное время.

| Вид | Когда | Текст (пример) |
|---|---|---|
| `early` | 75 % окна | «Через 35 мин — укладывание» / «окно бодрствования 150 мин — это ориентир, не цель» |
| `settle` | минимум окна | «Пора укладывать» |
| `late` | максимум коридора | «Укладывайте сейчас» |
| `wake` | конец идущего сна | «Пора будить» — только если включён флаг `wake` |

- Каждый вид выключается отдельно (`child.notifications.early/settle/late/wake`).
- Пока сон **идёт**, эскалация укладывания не планируется (будильник «пора
  укладывать» внутри сна — мусор); вместо неё планируется пробуждение — по концу
  текущего планового сна, если передан `plan`, иначе по ожидаемой длительности.
- Тон нейтральный, в тексте цифра минут; без запугивания и медицинских обещаний.
- **Тихие часы** (`quietStart`–`quietEnd`, wrap через полночь) уводят уведомление
  в беззвучный канал `rezhim-quiet` (importance 2, без вибрации); обычные — в
  `rezhim-alert` (importance 4, с вибрацией).
- **Новорождённый (< 8 недель):** часового расписания нет, но окна считаются и
  уведомления остаются на выбор родителя (`isCycleMode`).

### Стабильные id и горизонт

id фиксированы на (вид, сутки горизонта в 2 суток): `early`=1000+, `settle`=2000+,
`late`=3000+, `wake`=4000+. Полный набор — `OWN_IDS`. Перестановка всегда снимает
свои id и ставит заново — идемпотентно; чужие уведомления приложения не задеваются.

## 3. Разрешения: кто и когда спрашивает

Плагин v9 сам умеет запрашивать `POST_NOTIFICATIONS` и открывать системный экран
«Будильники и напоминания» при `schedule()`. Поэтому:

- **Авто-перестановка (`reconcileNotifications`) никогда не запрашивает
  разрешения.** Она читает состояние (`checkPermissions`,
  `checkExactNotificationSetting`) и ставит точные будильники
  (`isExactNotification: true`) **только если право уже выдано**. Иначе ставит
  неточно и честно сообщает об этом в `message`.
- **Явное действие родителя** (кнопка в настройках) — `requestNotificationAccess`
  (POST_NOTIFICATIONS) и `requestExactAlarms` (открывает экран точных будильников).
  Только они вызывают запрос.

`NotificationStatus`:

```ts
{
  available: boolean
  permission: 'granted' | 'denied' | 'prompt' | 'unsupported'
  exact: boolean
  message: string   // по-русски, честно о деградации
}
```

## 4. Переживание перезагрузки и убийства процесса

Подтверждено по собранному APK (см. §7): манифест содержит receiver'ы плагина —
`TimedNotificationPublisher`, `NotificationDismissReceiver`,
`LocalNotificationRestoreReceiver` (с `BOOT_COMPLETED`, `LOCKED_BOOT_COMPLETED`,
`QUICKBOOT_POWERON`). Разрешения `RECEIVE_BOOT_COMPLETED` и `WAKE_LOCK`
объявлены. **На реальном телефоне это не проверялось** (см. §8).

## 5. Хук `useNotifications`

`useNotifications(snapshot, { auto?: boolean })` — подписка на снапшот.
Переставляет будильники с дебаунсом 700 мс, реагируя только на поля, от которых
зависят уведомления (кормления/подгузники игнорируются). Задачи сериализованы,
параллельные перестановки не перебивают друг друга. Сам разрешений не спрашивает.
Интеграцию в экраны делает ведущий; хук ни от чего в UI не зависит.

## 6. Конфигурация и разрешения приложения

`capacitor.config.ts`: `appId ru.zoz.rezhim`, `webDir dist`,
`plugins.LocalNotifications = { smallIcon: 'ic_stat_rezhim', iconColor: '#54789A' }`.

`android/app/src/main/AndroidManifest.xml` — только обоснованные разрешения:

- `POST_NOTIFICATIONS` — показ с Android 13;
- `SCHEDULE_EXACT_ALARM` — точные будильники с Android 12 (даются в настройках);
- `RECEIVE_BOOT_COMPLETED`, `WAKE_LOCK` — восстановление очереди после
  перезагрузки;
- `INTERNET` — оставлен как есть (оффлайн работает без сети, но синк и веб-обёртка
  его используют).

`USE_EXACT_ALARM` **не** берём (он только для приложений, где будильник —
основная функция). Аналитики и лишних сетевых разрешений нет. Иконка
уведомления — векторный силуэт `res/drawable/ic_stat_rezhim.xml` (полумесяц);
метки приложения — существующие русские `app_name`/`title_activity_main` = «Режим».

## 7. Сборка APK

Скрипт `./build-android.sh` в корне репозитория. Тулчейн ищется внутри
репозитория (`.toolchain/jdk21`, `.toolchain/android-sdk`), Gradle — обёртка
проекта `android/gradlew` и кэш `.gradle-home/`. **Ничего не устанавливается и
не скачивается**; если инструмента нет — скрипт печатает точный список и выходит
с кодом 1. Существующие `scripts/` не тронуты.

```bash
./build-android.sh            # debug APK
./build-android.sh release    # release APK, подпись своим ключом
./build-android.sh genkey     # создать только разработческий ключ
SKIP_WEB=1 ./build-android.sh # не пересобирать веб (чужие незавершённые импорты)
```

`SKIP_WEB=1` нужен, пока `App.tsx` ссылается на ещё не написанные модули: `vite
build` упал бы на отсутствующем импорте, а это не доказательство нативной сборки.
При этом `cap sync` всё равно выполняется (переносит `capacitor.config.ts`).

### Артефакты (собрано локально)

| Сборка | Путь | Размер | sha256 |
|---|---|---|---|
| debug | `artifacts/rezhim-debug.apk` | 5 142 205 Б (4,9 МиБ) | `80ec044e454d71e8f7cd3e321b7a14e9df1b06a55aadf86b6df9559b847d1303` |
| release | `artifacts/rezhim-release.apk` | 1 295 510 Б (1,2 МиБ, R8-минификация) | `564cdbf7daf1499095cf519b9a1f4a9decb74f296636a3e39a4bfa8b61b533c2` |

Оба ниже лимита ТЗ 12 МиБ. Проверки из самого скрипта:

- `apksigner verify --print-certs`: debug — `CN=Android Debug`; release —
  `CN=Rezhim dev, OU=local, O=rezhim, C=RU` (самоподписанный разработческий
  сертификат, **не** продакшн-ключ, происхождение подписи ничем не подтверждено).
- `aapt dump permissions`: INTERNET, POST_NOTIFICATIONS, SCHEDULE_EXACT_ALARM,
  RECEIVE_BOOT_COMPLETED, WAKE_LOCK.
- `aapt dump xmltree`: receiver'ы плагина присутствуют (§4).
- `assets/capacitor.config.json` содержит `smallIcon`/`iconColor`;
  `res/drawable/ic_stat_rezhim.xml` упакован; плагин зарегистрирован в
  `capacitor.plugins.json`.

### Подпись release

Ключ генерируется локально (`keytool`, PKCS12) и лежит **вне отслеживаемых
исходников**: `.rezhim-signing/rezhim-dev.keystore` (права 600), секреты в
`.rezhim-signing/signing.env` (права 600). Каталог исключён `.gitignore`
(`.rezhim-signing/`, `*.keystore`, `signing.env`). Родительский каталог на этой
машине только для чтения, поэтому ключ внутри репозитория, но в игнорируемом
каталоге; переопределяется через `REZHIM_SIGN_DIR`. Пароли передаются через
`--ks-pass env:` (не попадают в argv/логи); PKCS12 использует один пароль на
хранилище и ключ.

## 8. Что НЕ проверено (честно)

- **Физический S23 Ultra**: установка, запуск, срабатывание будильника при
  закрытом экране и после перезагрузки — не проверялись (нет устройства).
- Реальное поведение `POST_NOTIFICATIONS`/точных будильников на живом Android —
  не проверялось; логика проверена только моками плагина в юнит-тестах.
- iOS/Web Push вне объёма (там расчёт при открытии).

## 9. Проверки

```bash
./node_modules/.bin/vitest run src/lib/notifications.test.ts   # 43 теста
./node_modules/.bin/tsc --noEmit                               # чист по моим файлам
SKIP_WEB=1 ./build-android.sh debug
SKIP_WEB=1 ./build-android.sh release
```

## 10. Известная проблема git

До появления нативных строк в `.gitignore` часть состояния сборки уже попала в
HEAD (≈32 379 файлов, включая `.android/debug.keystore` — стандартный
автогенерируемый debug-ключ Android, не секрет — и `artifacts/rezhim-debug.apk`).
`.gitignore` не отвязывает отслеживаемые файлы; чтобы убрать их из индекса, нужен
`git rm -r --cached <путь>` и коммит — это вне объёма задачи «не коммитить».
Мои новые правила покрывают всё будущее нативное состояние сборки и артефакты
подписи.
