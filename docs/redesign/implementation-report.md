# Отчёт о реализации редизайна «Живой режим / Living Sky» (ветка `feature/living-sky-redesign`)

Дата: 2026-12-12  
Ветка: `feature/living-sky-redesign` (от `main` @ `a8c2cbe`)

## 1. Что было реализовано

Выполнен комплексный визуальный и интерактивный редизайн клиентского PWA/Capacitor-интерфейса **«Режим»** в концепции **Living Sky («Живой режим»)** по всем пяти экранам и общим системным элементам:

1. **Атмосферный движок Living Sky (6 фаз суток и плавные перетекания):**
   - Реализованы 6 фаз неба (`dawn`, `morning`, `day`, `golden`, `dusk`, `night`) с плавным перетеканием палитры в окне `±20` минут вокруг границ фаз (`src/lib/appearance/timeOfDay.ts`, `interpolate.ts`, `palettes.ts`, `atmosphere.ts`).
   - В дневных фазах отображается живое солнце с мягкой аурой и дрейфующими облаками (`SunScene`, `CloudLayer`); ночью — скульптурная луна с кратерами и детерминированным полем мерцающих звёзд (`MoonScene`, `StarField`) с поддержкой опции «Ночной минимальный режим» (`MINIMAL_NIGHT_PALETTE`).
   - Анимации используют только compositor-safe свойства (`transform`, `opacity`), уважают `prefers-reduced-motion` и автоматически ставятся на паузу при скрытии вкладки (`visibilitychange` в `AtmosphereProvider`).
   - Добавлена поддержка анти-мерцания при холодном старте (синхронный inline-скрипт в `index.html` выставляет `data-theme`, `data-phase` и `meta[name="theme-color"]` до первого рендера).
2. **Дизайн-система, типографика и единая оболочка:**
   - Подключён локальный вариативный шрифт **Manrope** с поддержкой кириллицы и латиницы (`@fontsource-variable/manrope`), табличными цифрами для таймеров (`tnum`) и офлайн-прекэшем `.woff2` в Service Worker (`vite.config.ts`).
   - Созданы слои токенов и стилей (`src/styles/tokens.css`, `typography.css`, `motion.css`, `atmosphere.css`), общие векторные иконки (`AppIcon`) и матовые стеклянные поверхности (`HeroCard`, `AppCard`, `StatusPill`).
   - Обновлена нижняя навигация (`App.tsx`) с иконками, активной пилюлей, безопасными отступами `env(safe-area-inset-bottom)` и прокруткой вверх при смене вкладки.
   - Диалоги (`Modal.tsx`) переведены на мобильный формат bottom-sheet с сохранением нативного `<dialog>` и `aria-labelledby`.
   - Панель отмены действий (`UndoBar.tsx`) и состояния загрузки/пустоты/ошибки (`States.tsx`) приведены к единому стеклянному стилю.
3. **Signature-механика и все 5 экранов:**
   - **`Сейчас` (`Now.tsx`, `Arc.tsx`):** переработана центральная 188°-дуга цикла бодрствования/сна со скользящей сферой солнца или луны (`Arc`), добавлены живое приветствие по времени суток, статусные пилюли, управление сном одной рукой с лёгкой виброотдачей (`triggerHaptic`), карточки быстрого кормления и подгузника, сводка дня и последние события.
   - **`План` (`Plan.tsx`, `DayOverview.tsx`):** добавлена горизонтальная 24-часовая лента «Ритм суток» (факт, прогноз, окна бодрствования, кормления и метка текущего времени), обновлены вертикальный таймлайн «Сутки» (с адаптивной 2-строчной вёрсткой на узких экранах), блок итогов/норм и сценарии компенсации короткого сна / выезда.
   - **`Журнал` (`Journal.tsx`):** обновлён в виде дневниковых карточек по дням с иконками типов событий, фильтрами и bottom-sheet редактированием записей.
   - **`Статистика` (`Statistics.tsx`, `SleepChart.tsx`):** добавлена интерактивная SVG-диаграмма продолжительности сна по дням (стек «ночь + день», полоса возрастной нормы и панель осмотра выбранного дня при тапе) плюс 4 сводные карточки метрик с нормами.
   - **`Настройки` (`Settings.tsx`, `NotificationRuntime.tsx`, `FamilySyncPanel.tsx`):** перегруппированы настройки в 7 карточек (`AppCard`), добавлены визуальные превью тем (`авто`, `день`, `ночь`), локальные настройки атмосферы («По времени суток» / «Как в системе», «Живая» / «Лёгкая» / «Статичная», плавные анимации, ночной минимальный режим, тактильный отклик), обновлены экраны уведомлений, импорта/экспорта и семейной синхронизации.

## 2. Какие файлы изменены

Модифицированные отслеживаемые файлы (19 файлов):

- `index.html`
- `package.json`
- `pnpm-lock.yaml`
- `vite.config.ts`
- `src/App.tsx`
- `src/index.css`
- `src/ui/theme.ts`
- `src/ui/types.ts`
- `src/components/Arc.tsx`
- `src/components/FamilySyncPanel.tsx`
- `src/components/Modal.tsx`
- `src/components/NotificationRuntime.tsx`
- `src/components/States.tsx`
- `src/components/UndoBar.tsx`
- `src/screens/Now.tsx`
- `src/screens/Plan.tsx`
- `src/screens/Journal.tsx`
- `src/screens/Statistics.tsx`
- `src/screens/Settings.tsx`

Защищённые модули ядра и бэкенда (`src/lib/engine.ts`, `src/lib/norms.json`, `src/lib/repository.ts`, `src/lib/model.ts`, `src/lib/sync/**`, `apps/server/**`, `deploy/**`) **не изменялись**.

## 3. Какие компоненты и модули созданы

- **Модули внешнего вида (`src/lib/appearance/`):**
  - `types.ts` — типы `DayPhase`, `ThemeMode`, `AtmosphereQuality`, `AppearancePreferences`, `SkyPalette`, `AtmosphereState`
  - `defaults.ts` — ключи `localStorage` (`APPEARANCE_STORAGE_KEY`, `LAST_CHILD_THEME_KEY`) и `DEFAULT_APPEARANCE`
  - `timeOfDay.ts` — `getDayPhase`, `getNextPhase`, `getPhaseTransition`, `getTransitionProgress`, `getGreeting`, `PHASE_SEGMENTS`, `TRANSITION_HALF_WINDOW_MIN`
  - `palettes.ts` — `PALETTES`, `MINIMAL_NIGHT_PALETTE`
  - `interpolate.ts` — `interpolatePalette`, `lerpHex`, `lerpRgbTriple`, `smoothstep`
  - `atmosphere.ts` — `resolveAtmosphere`
  - `preferences.ts` — `readAppearancePreferences`, `writeAppearancePreferences`, `resetAppearancePreferences`
  - `haptics.ts` — `triggerHaptic`
  - `atmosphere.test.ts` — 23 модульных теста атмосферного движка
- **Контекст и хук (`src/hooks/useAtmosphere.ts`):** `AtmosphereProvider`, `useAtmosphere`
- **Слои неба (`src/components/atmosphere/`):**
  - `AppAtmosphere.tsx` (`AppAtmosphere`)
  - `SkyGradient.tsx` (`SkyGradient`)
  - `SunScene.tsx` (`SunScene`)
  - `MoonScene.tsx` (`MoonScene`)
  - `StarField.tsx` (`StarField`)
  - `CloudLayer.tsx` (`CloudLayer`)
  - `AtmosphereOverlay.tsx` (`AtmosphereOverlay`)
- **UI-примитивы (`src/components/ui/`):**
  - `AppIcon.tsx` (`AppIcon`, `AppIconName`)
  - `Surface.tsx` (`HeroCard`, `AppCard`, `StatusPill`)
- **Специализированные визуализации:**
  - `src/components/plan/DayOverview.tsx` (`DayOverview`)
  - `src/components/statistics/SleepChart.tsx` (`SleepChart`)
- **Стили и шрифты:**
  - `src/styles/tokens.css`, `src/styles/typography.css`, `src/styles/motion.css`, `src/styles/atmosphere.css`
  - `src/assets/fonts/manrope-cyrillic-wght-normal.woff2`, `src/assets/fonts/manrope-latin-wght-normal.woff2`
- **Документация редизайна:**
  - `docs/redesign/audit.md`

## 4. Какие зависимости добавлены и почему

- `@fontsource-variable/manrope` (`^5.3.2` в `dependencies` `package.json`, лицензия OFL-1.1): выбран для предсказуемой современной кириллической типографики с вариативной насыщенностью (`wght`) и табличными цифрами (`tnum`) для таймеров бодрствования/сна. В сборку включены только локальные `.woff2` сабсеты `cyrillic` (`14.35 kB`) и `latin` (`24.53 kB`), без обращений к внешним CDN, и добавлены в `workbox.globPatterns` в `vite.config.ts` для полной работы офлайн.

## 5. Какие тесты запущены

На финальном состоянии кода выполнены:

1. `pnpm typecheck` (`tsc --noEmit`)
2. `pnpm test` (`vitest run`)
3. `pnpm build` (`tsc -b && vite build`)
4. Полный Playwright E2E-прогон: `QA_OUTPUT_DIR=<qa-dir> node e2e/smoke.mjs`
5. Визуальные скриншот-прогоны Playwright (`capture-4-phases.mjs` в 1-м раунде и `capture-all-screens.mjs` после финальной правки `Plan.tsx`) с просмотром полученных PNG-снимков для экранов `Сейчас`, `План`, `Журнал`, `Статистика`, `Настройки` в дневной и ночной темах.

## 6. Какие тесты прошли

На финальном коде (после последнего редактирования `src/screens/Plan.tsx`):

- **`pnpm typecheck`:** прошёл (`0` ошибок).
- **`pnpm test`:** прошли все **`17` тестовых файлов (`361 / 361` тестов)**, включая `23` новых теста в `src/lib/appearance/atmosphere.test.ts`, а также все тесты движка (`72`), репозитория (`33`), переноса данных (`48`), уведомлений (`51`), синхронизации (`33`), статистики (`20`), экранов `Now`/`Journal` и компонентов `Modal`/`UndoBar`.
- **`pnpm build`:** сборка PWA и прекэша Workbox прошла чисто.
- **`node e2e/smoke.mjs`:** **`61 passed, 0 failed, 0 skipped`** (`Browser 156.0.8078.4`), в том числе:
  - Service Worker cache и offline reload с сохранённым сном;
  - профили (недоношенные/EDD, рождение сегодня до полудня, newborn до 56-го дня);
  - навигация по 5 вкладкам, конкурентный старт сна в 2 вкладках, CRUD + undo кормлений/подгузников/журнала, сплит сна через полночь в статистике, экспорт/атомарный импорт JSON;
  - инварианты плана суток (1440 мин, 2 разных исхода компенсации, выезд и автообновление якоря);
  - доступность (accessible name у `<dialog>`, клавиатура, видимый фокус, контраст главной CTA-кнопки в light и dark);
  - визуальная регрессия и проверка отсутствия горизонтального переполнения и размеров интерактивных целей (`>= 48x48`) на `360`, `768`, `1024`, `1440` px в light и dark по всем 5 экранам;
  - отсутствие неожиданных ошибок консоли, страницы и сети.

## 7. Какие тесты не прошли

- На финальном прогоне: **`0` проваленных и `0` пропущенных тестов**.
- Для прозрачности: промежуточный E2E-прогон до финальной правки `Plan.tsx` выявил 2 падения (`visual: plan 360 light` и `visual: plan 360 dark`) из-за сжатия средней колонки строки таймлайна при наличии кнопки «не спал» на ширине 360 px. Проблема устранена адаптивной 2-строчной сеткой на `< 640px` в `src/screens/Plan.tsx`, после чего финальный прогон дал `61 / 61`.

## 8. Что не удалось проверить

- Поведение и плавность анимаций на живом физическом **Android-устройстве** в WebView (Capacitor).
- Срабатывание локальных **будильников / уведомлений Android** на реальном телефоне.
- Реальную доставку **Web Push** через внешний push-сервис и браузер.
- Интеграцию синхронизации между **двумя живыми устройствами** против поднятого `apps/server` на этой ветке (прогнаны только существующие unit-тесты `src/lib/sync/*.test.ts`).
- **Сборку и установку Android APK** (по согласованному сценарию сборка APK была отложена до визуального приёма UI).

## 9. Результаты сравнения производительности и размера бандла

Сравнение базовой сборки до редизайна (из `docs/redesign/audit.md`) и финальной сборки (`vite build`):

| Метрика | До редизайна (baseline) | После редизайна (финал) | Разница |
| --- | --- | --- | --- |
| `dist/index.html` | `1.21 kB` (`0.60 kB` gzip) | `3.40 kB` (`1.41 kB` gzip) | `+2.19 kB` (`+0.81 kB` gzip) |
| CSS (`dist/assets/index-*.css`) | `19.11 kB` (`4.80 kB` gzip) | `39.22 kB` (`8.89 kB` gzip) | `+20.11 kB` (`+4.09 kB` gzip) |
| JS главный чанк (`index-*.js`) | `515.18 kB` (`160.10 kB` gzip) | `575.62 kB` (`176.94 kB` gzip) | `+60.44 kB` (`+16.84 kB` gzip) |
| Локальные шрифты (`.woff2`) | `0 kB` | `38.88 kB` (`14.35` + `24.53 kB`) | `+38.88 kB` |
| SW precache (`dist/sw.js`) | `19 entries (591.94 KiB)` | `21 entries (710.72 KiB)` | `+2 entries (+118.78 KiB)` |

Профиль рантайм-анимаций: фоновые декоративные элементы используют `transform` и `opacity` без пересчёта геометрии, при `visibilitychange === hidden` тикер паузится, а режим качества (`full` / `balanced` / `static`) и `prefers-reduced-motion` позволяют полностью отключить фоновые анимации. Инструментальный замер FPS/энергопотребления на реальном телефоне не проводился.

## 10. Скриншоты до и после

Все наборы скриншотов были сняты через Playwright и визуально проверены вне дерева репозитория (бинарные PNG-артефакты в репозиторий не коммитятся):

- **До редизайна (baseline из E2E на `360px`):** `now-360-light.png` и `now-360-dark.png`.
- **После редизайна — фазы суток и экран «Сейчас»:** 4 фазы на мобильном вьюпорте (`dawn`, `day`, `sunset`, `night`) + десктопный вид (`day`).
- **После редизайна — экраны 2-го раунда (день и ночь, актуальный билд):** пары дневных и ночных скриншотов для `План`, `Журнал`, `Статистика` и `Настройки`.
- **Полная E2E-матрица:** автоматические снимки `e2e/smoke.mjs` для всех 5 экранов на ширинах `360 / 768 / 1024 / 1440` px в светлой и тёмной темах (`61 passed, 0 failed`).

## 11. Известные ограничения

- Главный JS-бандл (`575.62 kB` минифицированный, `176.94 kB` gzip) превышает стандартное предупреждение Vite `500 kB` (до редизайна уже был `515.18 kB`), так как весь клиент собирается единым чанком без route/screen code splitting.
- Настройки атмосферы («Живая» / «Лёгкая» / «Статичная», источник времени суток, ночной минимальный режим, тактильный отклик) хранятся локально на устройстве в `localStorage` (`rezhim.appearance`) и не синхронизируются между устройствами родителей, чтобы не затрагивать контракт `ChildSettings` / `apps/server`.
- Тактильный отклик (`triggerHaptic`) работает только в браузерах/устройствах с поддержкой `navigator.vibrate`.

## 12. Оставшиеся задачи

1. Просмотр и финальное подтверждение визуала пользователем.
2. При необходимости — точечные правки, коммит в ветку `feature/living-sky-redesign` (по запросу пользователя).
3. При подтверждении — установка Android toolchain (`scripts/install-toolchain.sh`), сборка debug APK (`HOME=$PWD/.home bash scripts/build-apk.sh`) и проверка на реальном телефоне (WebView FPS, будильники, Web Push, 2-device sync).

## 13. Путь к собранному APK

APK на данном этапе **не собирался** (согласовано, что сборка debug APK выполняется после финального приёма визуального редизайна; каталог `.toolchain` не устанавливался).
