# Redesign Audit & Baseline (Living Sky v0.2.0)

Date: 2026-12-12  
Branch: `feature/living-sky-redesign` (branched from `main` @ `a8c2cbe`)

## 1. Existing Stack & Architecture
- **Frontend:** React `19.3.1`, TypeScript `5.9.3`, Vite `7.3.8`, Tailwind CSS `@tailwindcss/vite` `4.3.5`, Dexie `4.4.7`, Capacitor `9.1.0` (`@capacitor/core`, `@capacitor/android`, `@capacitor/local-notifications`).
- **PWA:** `vite-plugin-pwa` `1.3.0` (Workbox `generateSW`, offline `navigateFallback: '/index.html'`, `public/push-worker.js` via `importScripts`). Updated `workbox.globPatterns` to include `woff2` for offline local font precaching.
- **Fonts added:** `@fontsource-variable/manrope` (`5.3.2`, OFL-1.1), subsetted to Cyrillic + Latin (`39 KB` total in `src/assets/fonts/`).
- **Routing / Shell:** Single-page 5-tab layout in `src/App.tsx` (`Сейчас`, `План`, `Журнал`, `Статистика`, `Настройки`), wrapped in `FamilyContext.Provider` and `NotificationRuntime`.
- **Android Shell:** `MainActivity.java` enables `EdgeToEdge.enable(this)`. `index.html` syncs `meta[name="theme-color"]`.

## 2. Protected Modules (Untouched)
- `src/lib/engine.ts` (`buildPlan`, `nextSleep`, `compensate`, `travelShift`, `windowFor`, `cycleMode`, 1440-minute invariant)
- `src/lib/norms.json` (14 age bands, regression rules)
- `src/lib/repository.ts` (sole Dexie mutation path)
- `src/lib/model.ts` (DB schema, validation, `ChildSettings`)
- `src/lib/sync/**`, `apps/server/**`, `deploy/**`

## 3. Baseline Verification & Build Metrics
- `pnpm typecheck`: PASS (`0` errors)
- `pnpm test`: PASS (`16` test files, `338` tests)
- `pnpm build` (before UI redesign):
  - `dist/index.html`: `1.21 kB` (`0.60 kB` gzip)
  - `dist/assets/index-*.css`: `19.11 kB` (`4.80 kB` gzip)
  - `dist/assets/index-*.js`: `515.18 kB` (`160.10 kB` gzip)
  - `dist/assets/web-*.js`: `4.54 kB` (`1.35 kB` gzip)
  - Precached SW entries: `19` (`591.94 KiB`)
- E2E smoke spot check (`visual: now 360 light|dark`): PASS (`2` passed, `0` failed)

## 4. Phase 1 Verification (Design System, Living Sky Engine, Shell, Signature Arc & «Сейчас»)
- `pnpm typecheck`: PASS (`0` errors)
- `pnpm test`: PASS (`17` test files, `361` tests — including `23` new atmospheric engine unit tests)
- `pnpm build` (Phase 1):
  - `dist/index.html`: `3.40 kB` (`1.41 kB` gzip)
  - `dist/assets/manrope-cyrillic-wght-normal-*.woff2`: `14.35 kB`
  - `dist/assets/manrope-latin-wght-normal-*.woff2`: `24.53 kB`
  - `dist/assets/index-*.css`: `32.10 kB` (`7.77 kB` gzip)
  - `dist/assets/index-*.js`: `552.78 kB` (`171.49 kB` gzip)
  - `dist/assets/web-*.js`: `4.54 kB` (`1.35 kB` gzip)
  - Precached SW entries: `21` (`681.45 KiB`)
- Full Playwright E2E suite (`node e2e/smoke.mjs`): **PASS (`61 passed, 0 failed, 0 skipped`)** — covering offline SW cache, profile/newborn, sleep concurrency, feeding timer, diaper CRUD/undo, journal/statistics, JSON/CSV roundtrip, plan invariants, keyboard navigation, WCAG AA primary contrast (`light` & `dark`), zero runtime errors, and layout/48px target checks across `360 / 768 / 1024 / 1440` in light & dark themes.

## 5. UI & QA Contracts Preserved
- Minimum interactive target size: `48 x 48` CSS px (`e2e/smoke.mjs`).
- Zero horizontal overflow (`scrollWidth <= clientWidth + 1`) across all containers and `360 / 768 / 1024 / 1440` viewports (`overflow: clip` on sky layers).
- Native `<dialog>` via `Modal.tsx` with `aria-labelledby` pointing to heading (`Modal.test.ts`).
- `UndoBar.tsx` 10-second soft-delete rollback & error resilience (`UndoBar.test.ts`).
- Exact Playwright selectors and accessible names in `e2e/ui.mjs` & `e2e/scenarios.mjs`, plus `Now.test.ts` assertions (no `\b\d+ ч\b` when empty, zero `[role="status"]` when no status toast is shown, `"Спит HH:MM"` text adjacency, primary CTA WCAG AA contrast >= 4.5:1).
