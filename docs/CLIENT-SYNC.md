# Клиент семейной синхронизации

## Текущий статус

Реализована независимая инфраструктура и изолированная панель подключения. **Облачная синхронизация ещё не включена и не принята:** HTTP binding реального backend и адаптер основного хранилища DATA пока не подключены. Панель не добавлена в App/Настройки. Без обоих контрактов операции подключения отключены, состояние `connected` ложно; надписи об успешном обмене не подставляются.

На момент реализации маршруты и `docs/SYNC.md` ещё создавались другим исполнителем. Пути `/test-contract/*` встречаются исключительно в тестовых фикстурах и **не являются API приложения**. Боевые маршруты не угаданы.

## Файлы и границы ответственности

- [types.ts](../src/lib/sync/types.ts) — типизированная внутренняя модель обмена и интерфейсы `SyncDataAdapter`, `SyncTransport`.
- [storage.ts](../src/lib/sync/storage.ts) — отдельная Dexie БД `rezhim-sync`, без изменения схемы БД ребёнка.
- [transport.ts](../src/lib/sync/transport.ts) — настоящий JSON/HTTP transport с внедряемым `HttpBinding`; маршруты, тела запросов и декодеры задаёт binding.
- [validation.ts](../src/lib/sync/validation.ts) — проверка всей страницы, курсора, метаданных, ACK, авторов и приглашения.
- [client.ts](../src/lib/sync/client.ts) — очередь, capture, повтор, push/pull, блокировка вкладок, события сети и видимости.
- [useFamilySync.ts](../src/hooks/useFamilySync.ts) — React hook над стабильным экземпляром клиента.
- [FamilySyncPanel.tsx](../src/components/FamilySyncPanel.tsx) — русская панель подключения, участников, приглашения, очереди и расхождений.
- [index.ts](../src/lib/sync/index.ts) — публичные экспорты.

Основные файлы модели, repository, DB, transfer, App, screens, Android и backend этой задачей не изменялись. Зависимости не добавлялись; тесты используют уже установленный `fake-indexeddb`.

## Подключение интегратором

Создайте один стабильный `FamilySyncClient` вне React render. Передайте его в `<FamilySyncPanel client={client} />`. Настоящие `adapter` и `transport` внедряются через constructor либо `await client.configure(adapter, transport)` после окончания DATA/backend работ.

Hook `useFamilySync(client)` предоставляет состояние и реальные команды:

```ts
create({ baseUrl, caregiverName, setupToken })
join({ baseUrl, caregiverName, inviteCode })
connect()         // проверка сохранённого JWT через реальный endpoint binding
sync()            // ручной повтор, в том числе до срока backoff
inviteFamily()    // код, срок и автор только из ответа сервера
disconnect()      // удалить JWT с устройства; журнал и очередь остаются
abort()           // AbortSignal + пауза автоматического повтора на 30 секунд
saveDraft({ baseUrl, caregiverName })
notifyLocalChange()
```

Состояние включает `phase`, `configured`, `connected`, `actionPending`, `pending[]`, `pendingCount`, `error`, `lastSync`, `nextRetryAt`, `members`, `conflicts`, `invite`. JWT в публичном состоянии отсутствует. `pending[]` содержит отдельные счётчики попыток, срок повтора и безопасную русскую ошибку каждой операции. `lastSync` меняется только после настоящего корректного pull, а не от пропущенного повтора во время backoff.

### Требуемый DATA adapter

```ts
interface SyncDataAdapter {
  readChanges(checkpoint, { member, deviceId, signal }): Promise<{
    changes: SyncOperation[]
    checkpoint: string | null
    hasMore: boolean
  }>
  validateRemote(change: RemoteChange): void
  applyRemote(changes: readonly RemoteChange[], { familyId, signal }): Promise<void>
}
```

Точные типы находятся в [types.ts](../src/lib/sync/types.ts). `SyncOperation` — discriminated union по `child | sleep | feed | diaper`; `fields` типизированы существующей моделью. Это внутренняя модель клиента, не придуманная спецификация сервера.

Обязательные свойства адаптера:

1. Читать только локальные изменения, включая мягкие удаления; возвращать стабильный `operationId` одной логической операции на всех повторах и после перезапуска.
2. Хранить источник изменений надёжно: если приложение закроется до capture, изменение должно снова появиться при чтении с прежнего checkpoint.
3. Не включать изменения, пришедшие через `applyRemote`, обратно в локальную очередь. Для автора локальной операции использовать переданного `member`; автор удалённой записи приходит отдельно в `RemoteChange.author`.
4. `validateRemote` проверяет доменные значения без записи в БД. Проверяются **все** записи страницы до применения первой.
5. `applyRemote` применяет **всю** переданную страницу одной транзакцией, либо не применяет ничего. Повтор `operationId` безопасен. Адаптер должен сохранять LWW-метаданные полей, авторов и tombstone согласно настоящему контракту backend; инфраструктура сама не угадывает победителя.
6. Адаптер обязан быть идемпотентным даже после успешной доменной транзакции и падения приложения до фиксации sync-курсора: две разные IndexedDB БД нельзя объединить в одну транзакцию.
7. После локальной записи интеграция вызывает `notifyLocalChange()`. Дополнительно capture вызывается при ручной синхронизации, возвращении сети, открытии страницы и периодическом foreground-обмене.

`checkpoint` DATA обновляется **в одной транзакции** с добавлением всего прочитанного batch в outbox. Ошибка посередине не теряет остаток изменений. Локальные данные, написанные до подключения, не выдумываются и не копируются напрямую: их выдаёт DATA adapter по своему журналу.

### Требуемый backend binding: что именно ещё неизвестно

`HttpBinding` должен реализовать `create`, `join`, `connect`, `invite`, `push`, `pull`. Для каждого нужны настоящие path/method/body и декодер ответа. До чтения готового серверного кода остаются открыты:

- точные маршруты bootstrap/join/members/invite/push/pull;
- название заголовка/поля setup token и точное тело JWT-bootstrap;
- формат JWT-ответа и сопоставление server family/member/device с клиентской сессией;
- формат поля-к-значению LWW: timestamps, серверные ревизии, tombstones и признание `operationId`;
- форма частичного ACK, ошибок отдельных операций и идемпотентных повторов;
- формат серверного монотонного курсора, страницы pull и `hasMore`;
- поля автора, списка двух участников, кодов конфликтов и обеих конфликтующих записей;
- точный ответ приглашения с шестью цифрами, действительным сроком и автором.

Внутренний normalized `PullResult` ожидает неотрицательный безопасный целочисленный серверный курсор, строго возрастающий `cursor` каждой записи, `changes`, `hasMore`, `members`, `conflicts`. Если сервер представляет метаданные иначе, binding должен переводить их **без потери**; при невозможности нужно согласовать расширение типов, а не подделывать значения. Клиент не делает TTL = «сейчас + 24 часа» и не выдумывает имена авторов/конфликты. Ограничение двух участников и срок/одноразовость приглашения в первую очередь обеспечивает backend.

## Долговременное хранение и алгоритм

В `rezhim-sync` находятся отдельные таблицы:

- `settings`: устойчивый `deviceId`, несекретный черновик API URL/имени;
- `sessions`: единственная активная сессия с JWT, family/member и generation;
- `bindings`: checkpoint DATA, серверный cursor, lastSync и параметры повтора для пары API URL/семья;
- `outbox`: неизменная операция с `operationId`, попытками, безопасным кодом ошибки и сроком повтора;
- `receipts`: уже применённые удалённые операции;
- `leases`: межвкладочная аренда на выполнение обмена.

Очередь привязана к URL/семье. Отключение не переносит её в другую семью и не удаляет журнал ребёнка. Непустая текущая сессия должна быть явно отключена перед другим подключением. Автоматического мигратора очереди между семьями нет.

Порядок одного обмена: capture DATA → надёжная запись outbox/checkpoint → push до 100 операций → удаление **только явно подтверждённых** ACK → постраничный pull → проверка всей страницы и доменной модели → атомарный `applyRemote` → фиксация receipts и cursor. Изменения binding выполняются частичными update под транзакционной проверкой session generation и lease; connect и поздний failure handler не перезаписывают cursor/checkpoint из устаревшего снимка. Worker с истёкшей/чужой арендой не фиксирует результат и не освобождает аренду другого владельца. ACK push **никогда** не продвигает pull cursor. Невалидная страница не применяется частично и не продвигает cursor; более ранние полностью корректные страницы остаются принятыми.

Сохраняется экспоненциальный backoff: 1, 2, 4… секунды, максимум 5 минут с ограниченным jitter; учитывается `Retry-After` сервера. 401/403 любой authenticated операции, в том числе connect/invite, сохраняет `authFailed` и `lastError` в БД с проверкой generation. Автоматический HTTP заблокирован также после reload; очередь остаётся. Проверка доступа/переподключение явные. Поздний ответ старой generation не блокирует новую сессию. Ручной обмен может обойти таймер, но не обойти отказ JWT. Abort не отмечает операции доставленными. Таймаут HTTP — 15 секунд, включая чтение тела ответа. Redirect запрещён.

После явного подключения hook слушает `online`, `visibilitychange`, изменения sync-БД через Dexie liveQuery и запускает foreground pull примерно раз в 30 секунд. Если семья подключена в другой вкладке, уже открытая вкладка сама начинает обмен; смена/удаление session generation отменяет старый запрос, очищает transient приглашение и переключает таймер. Скрытая страница не держит периодические запросы. Периодические таймеры не являются Android background service или гарантированным фоном iOS. Закрытый PWA может не обмениваться до следующего открытия.

## Секреты и безопасность

- Облако выключено до явного создания семьи или входа по приглашению. Даже готовая конфигурация без сессии не начинает сетевой обмен.
- Допустим HTTPS; HTTP — только `localhost` или `127.0.0.1` для разработки. Userinfo, query и fragment в API URL запрещены. Поклавишный ввод URL остаётся только в React memory; полный проверенный credential-free адрес сохраняется на blur или явном подключении. Неоднозначная/incomplete authority не сохраняется, имя может сохраняться отдельно. В черновике адрес с явным портом должен содержать `/` после authority: до `@` числовой password иначе неотличим от port. HTTP transport по-прежнему принимает обычный проверенный localhost URL с портом. Старые небезопасные черновики удаляются при чтении. Credential URL не сохраняется даже до появления символа `@`.
- JWT отправляется только в `Authorization: Bearer` реальному transport binding; не в URL, query, вывод, ошибки, `localStorage` или экспорт ребёнка. HTTP запросы используют `credentials: omit`, `cache: no-store`, `redirect: error`, `referrerPolicy: no-referrer`.
- Setup token и введённый invite code — только React memory, masked input. Они очищаются сразу при попытке отправки и не входят в sync draft или записи БД. Полученный код приглашения также не сохраняется на диск.
- Сырые network/server/adapter сообщения не показываются и не записываются. В outbox только код из фиксированного списка; UI получает собственные русские сообщения.
- Отдельная БД не делает JWT защищённым от XSS, доступа к профилю браузера или очистки данных сайта. Нужны HTTPS/CSP и обычная защита устройства. Очистка IndexedDB удалит и identity/очередь; экспорт ребёнка не является резервной копией JWT.

## Проверки

[security.test.ts](../src/lib/sync/security.test.ts), [transport.test.ts](../src/lib/sync/transport.test.ts), [client.test.ts](../src/lib/sync/client.test.ts): 33 теста, 3 файла; целевой запуск — **33 passed**, без skip.

```sh
./node_modules/.bin/vitest run src/lib/sync
```

Проверяются: самолётный режим и повторное открытие БД; устойчивый deviceId; одинаковый operationId после потерянного ACK; backoff без ранней отправки и без ложного lastSync; частично испорченный pull; порядок курсора; автор; tombstone и конфликты; JWT/401 redaction; abort и timeout тела; Retry-After; запрет credential/insecure URL, origin hijack и secret query; отсутствие подключения без адаптера; межвкладочный lease; повторное подключение без отключения; сохранение проверенного несекретного черновика; server-derived приглашение. Регрессии независимого ревью: deferred connect против нового cursor/checkpoint; поздний error worker после expiry lease; запрет освобождения чужого lease; durable 401 connect/invite после reload; поздний 401 старой generation; cross-tab вход/выход и отмена pull; посимвольный ввод credential URL, числовой password через реальные React DOM события и очистка legacy unsafe draft.

Изолированный строгий TypeScript для новых файлов, hook и панели пройден:

```sh
./node_modules/.bin/tsc --noEmit --target ES2022 --module ESNext \
  --moduleResolution bundler --jsx react-jsx --lib ES2022,DOM,DOM.Iterable \
  --strict --noUnusedLocals --noUncheckedIndexedAccess --skipLibCheck \
  --allowImportingTsExtensions --verbatimModuleSyntax --types vite/client,vitest/globals \
  src/lib/sync/*.ts src/hooks/useFamilySync.ts src/components/FamilySyncPanel.tsx
```

Общий typecheck на момент первой проверки не проходил из-за ещё создаваемых DATA/UI/ENGINE файлов; чужие исходники не исправлялись. Общий build, browser screenshots 360/768/1024/1440, клавиатурная проверка живой панели и реальный двухтелефонный обмен **не выполнялись**: App ещё не интегрирован, запуск нового сервера и расширение write scope запрещены. Эти проверки обязательны после подключения настоящих DATA/backend контрактов и назначения интеграционной задачи.
