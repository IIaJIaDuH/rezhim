# Rezhim (Режим)

[Русская версия](README.md) · MIT license · **not a medical device**

An open replacement for the paid NapCoach app: log sleep, feeds and diapers with one tap, get
age-based wake windows, settling times and a live plan for the day. Fully offline, no
subscription, no cloud by default. Two parents see each other's entries.

Platforms: **Android APK** and **PWA** — one codebase, two shells.

- Spec (Russian): [docs/TZ.md](docs/TZ.md) · plan: [docs/PLAN.md](docs/PLAN.md)
- MIT license; attribution of reused MIT code lives in [NOTICE](NOTICE)

## Application map

What lives where: the directory first, then the files.

```
rezhim/
├── src/                          client: the whole PWA
│   ├── App.tsx                   shell: five tabs, theme, runtime mount
│   ├── main.tsx                  React entry point
│   ├── index.css                 day/night theme tokens, cascade, 48 px targets
│   ├── screens/                  ← SCREENS
│   │   ├── Now.tsx               "Now": sleep timer, feeding, diaper, window arc
│   │   ├── Plan.tsx              "Plan": day timeline, compensations, trip, "did not sleep"
│   │   ├── Journal.tsx           "Journal": list, edit, soft delete, undo
│   │   ├── Statistics.tsx        "Statistics": today/7/30 against norms
│   │   └── Settings.tsx          "Settings": child, family, notifications, transfer
│   ├── components/               ← REUSABLE PARTS
│   │   ├── Ring.tsx              window ring with the 75 % mark and a knob
│   │   ├── Gauge.tsx             "value vs norm" scale
│   │   ├── Icons.tsx             inline SVG icons (decorative, aria-hidden)
│   │   ├── Modal.tsx             native <dialog>, accessible name, field label
│   │   ├── States.tsx            empty / loading / error, screen header
│   │   ├── UndoBar.tsx           10-second "Undo" bar, failed-undo error
│   │   ├── FamilyContext.tsx     member names, entry author label
│   │   ├── FamilySyncPanel.tsx   create a family, join by invite code
│   │   └── NotificationRuntime.tsx  global notification runtime and settings widget
│   ├── hooks/                    ← STATE SUBSCRIPTIONS
│   │   ├── useData.ts            reactive snapshot from IndexedDB (liveQuery)
│   │   ├── useDayPlan.ts         shared day plan: parent's decision and rebuild
│   │   ├── useFamilySync.ts      sync state and family commands
│   │   └── useNotifications.ts   alarm queue and explicit permission requests
│   ├── lib/                      ← LOGIC AND STORAGE
│   │   ├── engine.ts             ENGINE: windows, plan, compensations, trip, skip
│   │   ├── age.ts                age, prematurity, due date
│   │   ├── bands.ts              age bands (reads norms.json)
│   │   ├── norms.json            DATA: bands, nights, sleep goals, regressions
│   │   ├── model.ts              contract types and strict validators
│   │   ├── db.ts                 Dexie schema, v1→v2 migration, audit, metadata hooks
│   │   ├── repository.ts         the only write path: sleeps, feeds, diapers
│   │   ├── transfer.ts           JSON/CSV export, atomic import
│   │   ├── statistics.ts         range totals, comparison against norms
│   │   ├── dayPlan.ts            persisted plan decision for a local day
│   │   ├── notifications.ts      Android alarm planner
│   │   ├── webPush.ts            Web Push subscription and server jobs
│   │   └── sync/                 ← SYNC (client)
│   │       ├── client.ts         queue engine: generations, lease, retries
│   │       ├── localAdapter.ts   change journal, remote apply without echo
│   │       ├── rezhimTransport.ts  server HTTP contract and response decoding
│   │       ├── storage.ts        separate DB for tokens, outbox, cursors
│   │       ├── security.ts       error codes, API URL validation
│   │       └── ...
│   └── ui/                       formatters: local dates, age in words, theme
├── apps/server/                  two-parent server (own package, migrations, tests)
│   ├── src/
│   │   ├── app.ts                /v1/* routes, CORS, error mapping
│   │   ├── auth.ts               per-device JWT, invites, throttling
│   │   ├── config.ts             REZHIM_* environment variables
│   │   ├── sync/                 merge, conflicts, cursor, validators
│   │   ├── push/                 Web Push: SSRF guard, subscriptions, jobs, worker
│   │   └── db/                   Drizzle schema and SQLite client
│   ├── drizzle/                  migrations 0000–0002
│   └── test/                     API tests on a temporary database, no network
├── android/                      Capacitor shell: manifest, permissions, icons
├── public/                       PWA icons and push-worker.js (push listener)
├── deploy/                       nginx, systemd, .env.example, packer, packaging tests
├── e2e/                          browser run: 5 screens × 4 widths × 2 themes
├── integration/                  two devices against a live server
├── docs/                         spec, plan, engine, data, sync, deploy, QA, APK
├── research/                     market and source review
├── scripts/                      toolchain install and APK build
├── build-android.sh              debug/release APK build (toolchain inside the repo)
├── package-release.sh            release archive by strict allowlist
└── vite.config.ts                PWA manifest, service worker, test config
```

Data flow in short: screen → `lib/repository.ts` → Dexie → `liveQuery` in `hooks/useData.ts` →
every screen at once. Sync watches the revision journal and queues changes in `lib/sync/*`; the
server accepts them over HTTP and sends other parents' edits back. The `lib/engine.ts` engine is
pure: no DB, no network, so it is easy to test.

Subsystem details: [docs/ENGINE.md](docs/ENGINE.md), [docs/DATA.md](docs/DATA.md),
[docs/SYNC.md](docs/SYNC.md), [docs/CLIENT-SYNC.md](docs/CLIENT-SYNC.md),
[docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md), [docs/DESIGN.md](docs/DESIGN.md) — all in Russian.

## What the app does

Five screens: **Now**, **Plan**, **Journal**, **Statistics**, **Settings**.

- **Now** — the state in large type ("asleep 03:12" / "awake 01:10 of 01:45"), a window arc with a
  75 % mark, one big start/stop button, sleep kind, breastfeeding left/right with a timer, bottle,
  solids, diapers. Below 8 weeks the schedule is replaced by the "fed → awake → falls asleep" cycle
  and a timer since the last feed.
- **Plan** — the day built from actual history: a recorded sleep becomes an anchor. A short nap
  (< 45 min) yields exactly two compensations. "Trip" places a sleep at the needed time, "did not
  sleep" removes a refused nap. All times snap to 5 minutes, the day sums to 1440.
- **Journal** — entries by day, filters, editing in a dialog, soft delete with a 10-second undo.
- **Statistics** — today / 7 / 30 days against the age band; a night across midnight is split
  between days, so totals are not doubled.
- **Settings** — child, rise and bedtime, manual window, soft mode, regressions, quiet hours, four
  notification toggles, family and sync, AI assistant, export/import.
- **Video nanny** (button on Now) — a second phone by the crib becomes a camera: video and sound go
  directly between the phones over WebRTC, and an on-device cry detector wakes the parent with a push
  notification. See [docs/NANNY.md](docs/NANNY.md) (Russian).
- **AI assistant** — Meta Muse or any MCP client connects to the family with a one-time code: it
  answers "how long has the baby been awake", shows the plan and statistics, and logs sleep, feeds
  and diapers by voice. See [docs/ASSISTANT.md](docs/ASSISTANT.md) (Russian).

Night mode switches itself from 22:00 to 07:00 and can be overridden. Windows and norms are a guide,
not a goal and not medical advice; a mismatch between fact and plan is not painted red.

## Running

```bash
pnpm install
pnpm dev        # http://localhost:5173
pnpm test
pnpm build
```

If `pnpm run` fails with "unable to open database file", this repository wants its own directories
inside itself — call the binaries directly:

```bash
./node_modules/.bin/vitest run
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/vite build
```

Server:

```bash
cd apps/server
npm ci
cp ../deploy/.env.example .env   # set REZHIM_SETUP_TOKEN and REZHIM_JWT_SECRET
npm run db:migrate
npm start                        # 127.0.0.1:8787
```

The APK is built with a local toolchain kept inside the repository: `./build-android.sh`, see
[docs/ANDROID.md](docs/ANDROID.md).

## Verified and not verified

Verified on this machine:

- 338 client and 252 server tests, `tsc` clean in both packages;
- browser run of the built PWA: 61 scenarios, 42 screenshots across widths and themes, offline
  reload from the service worker, zero console and network errors;
- a real two-device exchange against a live server — `node integration/run.mjs` (`integration/two-parent.mjs`), 11/11;
- a cold server start from the release archive: migrations apply, `/health` answers.

Not verified:

- installing on a physical phone, alarms with the screen off, reboot, Doze;
- two real phones in two browsers;
- live Web Push delivery (needs VAPID keys and an HTTPS domain);
- deploying to a domain: `deploy/` templates are ready but never ran on a live host.

Spec §12 acceptance items: 3, 4, 7, 8 pass by tests; 6 passes against a live server but not between
two phones; 1, 2, 5 need real devices.

## Not in v1

Accounts and cloud by default, an LLM built into the app (the external agent does the thinking), native iOS, app stores, an
observer role, several families per instance.
