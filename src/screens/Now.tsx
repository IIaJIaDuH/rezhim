import { useMemo, useState } from 'react'
import type { FeedRow } from '../lib/model.ts'
import { isIso } from '../lib/model.ts'
import { correctedAgeDays } from '../lib/age.ts'
import { bandFor } from '../lib/bands.ts'
import { cycleMode, nextSleep, windowFor, type Entry } from '../lib/engine.ts'
import { deleteEntry, saveDiaper, saveFeed, startSleep, stopSleep } from '../lib/repository.ts'
import { dayWindows } from '../lib/statistics.ts'
import { triggerHaptic } from '../lib/appearance/haptics.ts'
import { useAtmosphere } from '../hooks/useAtmosphere.ts'
import { FamilyHandoff } from '../components/FamilyHandoff.tsx'
import { useFamily } from '../components/FamilyContext.tsx'
import { PastEntryButton } from '../components/PastEntryButton.tsx'
import { Arc } from '../components/Arc.tsx'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
import { usePlanBlocks } from '../components/NotificationRuntime.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { AppIcon, type AppIconName } from '../components/ui/AppIcon.tsx'
import { AppCard, HeroCard, StatusPill } from '../components/ui/Surface.tsx'
import {
  DIAPER_KIND_LABEL,
  FEED_KIND_LABEL,
  SLEEP_KIND_LABEL,
  ageText,
  clipMinutes,
  clock,
  durationText,
  elapsed,
  errorMessage,
  hhmm,
  isFutureDay,
  minutesOfDayLocal,
  minutesOnTodayAxis,
  parseHHMM,
  plural,
  ruDate,
} from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'

/* Незавершённое кормление — состояние интерфейса, не запись: живёт в
 * localStorage и переживает перезагрузку страницы (docs/DESIGN.md §9). */
const TIMER_KEY = 'rezhim.feedTimer'
/** Прежний ключ-заглушка: таймер, начатый до переименования, подхватываем. */
const LEGACY_TIMER_KEY = '***'
type FeedSide = 'breast_l' | 'breast_r'
type FeedTimer = { side: FeedSide; startedAt: string }

function readTimer(): FeedTimer | null {
  try {
    const raw = localStorage.getItem(TIMER_KEY) ?? localStorage.getItem(LEGACY_TIMER_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<FeedTimer>
    if ((parsed.side === 'breast_l' || parsed.side === 'breast_r') && isIso(parsed.startedAt)) {
      const timer = { side: parsed.side, startedAt: parsed.startedAt } as FeedTimer
      if (localStorage.getItem(TIMER_KEY) === null) localStorage.setItem(TIMER_KEY, JSON.stringify(timer))
      return timer
    }
  } catch {
    /* нет localStorage или битая запись — таймера просто нет */
  }
  return null
}

function writeTimer(timer: FeedTimer | null): void {
  try {
    if (timer) localStorage.setItem(TIMER_KEY, JSON.stringify(timer))
    else {
      localStorage.removeItem(TIMER_KEY)
      localStorage.removeItem(LEGACY_TIMER_KEY)
    }
  } catch {
    /* приватный режим: таймер проживёт до перезагрузки вкладки */
  }
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s
}

function phaseIconName(phase: string): AppIconName {
  switch (phase) {
    case 'dawn':
      return 'sunrise'
    case 'sunset':
      return 'sunset'
    case 'evening':
    case 'deep-night':
      return 'moon'
    default:
      return 'sun'
  }
}

export default function Now({ data, now, undo, onNavigate }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const family = useFamily()
  const { state: atmosphere, preferences } = useAtmosphere()
  const planBlocks = usePlanBlocks()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [timer, setTimer] = useState<FeedTimer | null>(() => readTimer())
  const [kindChoice, setKindChoice] = useState<'nap' | 'night' | null>(null)
  const [feedDialog, setFeedDialog] = useState<'bottle' | 'solid' | null>(null)

  const child = snapshot?.child ?? null
  const sleeps = useMemo(() => (snapshot?.sleeps ?? []).filter((s) => s.deletedAt === null), [snapshot])
  const feeds = useMemo(() => (snapshot?.feeds ?? []).filter((f) => f.deletedAt === null), [snapshot])
  const diapers = useMemo(() => (snapshot?.diapers ?? []).filter((d) => d.deletedAt === null), [snapshot])
  const running = useMemo(() => sleeps.find((s) => s.endAt === null) ?? null, [sleeps])
  const history = useMemo<Entry[]>(
    () => sleeps.filter((s) => s.endAt !== null).map((s) => ({ startAt: s.startAt, endAt: s.endAt as string, kind: s.kind })),
    [sleeps],
  )
  const lastFeed = useMemo(
    () => feeds.reduce<FeedRow | null>((acc, f) => (!acc || Date.parse(f.at) > Date.parse(acc.at) ? f : acc), null),
    [feeds],
  )
  const lastWakeMs = useMemo(() => {
    let best = Number.NaN
    for (const s of sleeps) {
      if (s.endAt === null) continue
      const ms = Date.parse(s.endAt)
      if (Number.isFinite(ms) && ms <= now && (!Number.isFinite(best) || ms > best)) best = ms
    }
    return Number.isFinite(best) ? best : now
  }, [sleeps, now])

  // Единый источник правды по локальным суткам — dayWindows из statistics.ts.
  const todaySummary = useMemo(() => {
    const win = dayWindows(now, 1)[0]
    if (!win) return { sleepMin: 0, feeds: 0, diapers: 0 }
    let sleepMin = 0
    for (const s of sleeps) {
      const start = Date.parse(s.startAt)
      const end = s.endAt === null ? now : Date.parse(s.endAt)
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
      sleepMin += clipMinutes(start, end, win.start, win.end)
    }
    const feedCount = feeds.filter((f) => {
      const t = Date.parse(f.at)
      return Number.isFinite(t) && t >= win.start && t < win.end
    }).length
    const diaperCount = diapers.filter((d) => {
      const t = Date.parse(d.at)
      return Number.isFinite(t) && t >= win.start && t < win.end
    }).length
    return { sleepMin: Math.round(sleepMin), feeds: feedCount, diapers: diaperCount }
  }, [sleeps, feeds, diapers, now])

  const recentEvents = useMemo(() => {
    if (family.selfId) return []
    type RecentItem = {
      key: string
      kind: 'sleep' | 'feed' | 'diaper'
      atMs: number
      time: string
      title: string
      detail: string | null
    }
    const items: RecentItem[] = []
    for (const s of sleeps) {
      const ms = Date.parse(s.startAt)
      if (!Number.isFinite(ms)) continue
      const detail =
        s.endAt === null
          ? 'идёт сейчас'
          : durationText(Math.max(0, Math.round((Date.parse(s.endAt) - ms) / 60_000)))
      items.push({
        key: `sleep-${s.id}`,
        kind: 'sleep',
        atMs: ms,
        time: hhmm(s.startAt),
        title: capitalize(SLEEP_KIND_LABEL[s.kind]),
        detail,
      })
    }
    for (const f of feeds) {
      const ms = Date.parse(f.at)
      if (!Number.isFinite(ms)) continue
      const parts: string[] = []
      if (f.durationSec) parts.push(durationText(Math.round(f.durationSec / 60)))
      if (f.amountMl) parts.push(`${f.amountMl} мл`)
      items.push({
        key: `feed-${f.id}`,
        kind: 'feed',
        atMs: ms,
        time: hhmm(f.at),
        title: capitalize(FEED_KIND_LABEL[f.kind]),
        detail: parts.length ? parts.join(' · ') : null,
      })
    }
    for (const d of diapers) {
      const ms = Date.parse(d.at)
      if (!Number.isFinite(ms)) continue
      items.push({
        key: `diaper-${d.id}`,
        kind: 'diaper',
        atMs: ms,
        time: hhmm(d.at),
        title: `Подгузник · ${DIAPER_KIND_LABEL[d.kind]}`,
        detail: null,
      })
    }
    return items.sort((a, b) => b.atMs - a.atMs).slice(0, 3)
  }, [sleeps, feeds, diapers, family.selfId])

  if (loading && !snapshot) return <Loading />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot || !child) {
    return (
      <div className="flex flex-col gap-4">
        <HeaderBlock greeting={atmosphere.greeting} now={now} phase={atmosphere.currentPhase} minimalNight={atmosphere.minimalNightMode} />
        <Empty title="Данных ещё нет" hint="Заполните «Настройки»: имя, дату родов, подъём и отбой. Тогда здесь появится состояние дня." />
      </div>
    )
  }

  if (!child.birthAt) {
    return (
      <div className="flex flex-col gap-4">
        <HeaderBlock greeting={atmosphere.greeting} now={now} phase={atmosphere.currentPhase} minimalNight={atmosphere.minimalNightMode} />
        <Empty title="Нужен профиль" hint="Заполните «Настройки»: дату родов, подъём и отбой. Тогда здесь появится состояние дня." />
      </div>
    )
  }

  if (isFutureDay(child.birthAt, now)) {
    return (
      <div className="flex flex-col gap-4">
        <HeaderBlock
          greeting={atmosphere.greeting}
          now={now}
          phase={atmosphere.currentPhase}
          minimalNight={atmosphere.minimalNightMode}
          childName={child.name}
          age={ageText(child.birthAt, now)}
        />
        <Empty title="Режим ещё не считается" hint="Дата родов ещё не наступила (она в будущем) — окна и план считать не от чего." />
      </div>
    )
  }

  const planWake = (() => {
    if (!running || !planBlocks) return null
    const startMin = minutesOnTodayAxis(now, Date.parse(running.startAt))
    const block = planBlocks.find((b) => (b.kind === 'nap' || b.kind === 'night') && Math.abs(b.start - startMin) <= 5)
    return block ? block.start + block.minutes : null
  })()

  const newborn = cycleMode(child, now)
  const windowMin = windowFor(child, now, history)
  const band = bandFor(correctedAgeDays(child, now))
  const sinceMs = running ? Date.parse(running.startAt) : lastWakeMs
  const settle = nextSleep(minutesOfDayLocal(now), minutesOnTodayAxis(now, sinceMs), child, history, now)

  const autoNight = (() => {
    const minutes = minutesOfDayLocal(now)
    const bed = parseHHMM(child.bedtime)
    const rise = parseHHMM(child.riseTime)
    return Number.isFinite(bed) && Number.isFinite(rise) ? minutes >= bed || minutes < rise : false
  })()
  const kind = kindChoice ?? (autoNight ? 'night' : 'nap')

  async function toggleSleep() {
    setBusy(true)
    setNote(null)
    try {
      if (running) await stopSleep(running.id)
      else await startSleep(kind)
      triggerHaptic('light', preferences.haptics)
    } catch (e) {
      triggerHaptic('warn', preferences.haptics)
      setNote(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  async function quickDiaper(diaperKind: 'wet' | 'dirty' | 'mixed') {
    setBusy(true)
    setNote(null)
    try {
      const id = await saveDiaper({ at: new Date().toISOString(), kind: diaperKind })
      triggerHaptic('light', preferences.haptics)
      undo.push('подгузник записан', 'Отменить', () => deleteEntry('diaper', id))
    } catch (e) {
      triggerHaptic('warn', preferences.haptics)
      setNote(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  function startFeedTimer(side: FeedSide) {
    const startedAt = new Date().toISOString()
    writeTimer({ side, startedAt })
    setTimer({ side, startedAt })
    triggerHaptic('light', preferences.haptics)
  }

  async function stopFeedTimer() {
    if (!timer) return
    const durationSec = Math.max(0, Math.round((Date.now() - Date.parse(timer.startedAt)) / 1000))
    setBusy(true)
    setNote(null)
    try {
      await saveFeed({ at: timer.startedAt, kind: timer.side, amountMl: null, durationSec, note: '' })
      writeTimer(null)
      setTimer(null)
      triggerHaptic('light', preferences.haptics)
      setNote('кормление записано')
    } catch (e) {
      triggerHaptic('warn', preferences.haptics)
      setNote(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const elapsedMin = Math.max(0, (now - sinceMs) / 60_000)
  const wakeProgress = windowMin > 0 ? elapsedMin / windowMin : 0
  const wakeStatus: 'calm' | 'approaching' | 'overdue' =
    wakeProgress >= 1 ? 'overdue' : wakeProgress >= 0.75 ? 'approaching' : 'calm'

  const sleepArcProgress = (() => {
    if (!running) return 0
    if (planWake !== null) {
      const startMin = minutesOnTodayAxis(now, Date.parse(running.startAt))
      const plannedTotal = Math.max(20, planWake - startMin)
      return Math.min(0.95, Math.max(0.14, elapsedMin / plannedTotal))
    }
    const targetMin = running.kind === 'night' ? 540 : 90
    return Math.min(0.88, Math.max(0.18, elapsedMin / targetMin))
  })()

  const hasAnyRecordedEvents = sleeps.length > 0 || feeds.length > 0 || diapers.length > 0

  return (
    <div className="flex flex-col gap-4 sm:gap-5">
      <HeaderBlock
        greeting={atmosphere.greeting}
        now={now}
        phase={atmosphere.currentPhase}
        minimalNight={atmosphere.minimalNightMode}
        childName={child.name}
        age={ageText(child.birthAt, now)}
      />

      {family.selfId && <FamilyHandoff snapshot={snapshot} now={now} onNavigate={onNavigate} />}

      {/* Главная Hero-карточка состояния и управления сном */}
      <HeroCard className="flex flex-col gap-3 !p-4 sm:!p-5">
        {newborn ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <StatusPill tone="awake">
                <AppIcon name="sparkles" className="h-3.5 w-3.5" />
                Ритм первых недель
              </StatusPill>
              <span className="text-[12px] font-medium text-[var(--muted)]">окно ~{clock(windowMin)}</span>
            </div>
            <p className="text-[15px] leading-snug text-[var(--ink)]">
              До 8 недель расписания нет: цикл <span className="font-semibold">поел → пободрствовал → засыпает</span>.
            </p>
            <ol className="flex flex-wrap gap-2 text-[13px] text-[var(--muted)]">
              {['поел', 'бодрствует', 'засыпает'].map((step, i) => (
                <li key={step} className="rounded-full border border-[var(--line)] bg-[var(--surface-muted)] px-3 py-1.5 font-medium">
                  {i + 1}. {step}
                </li>
              ))}
            </ol>
            <div className="py-1 text-center">
              <p className={lastFeed ? 'state time-value' : 'state time-value text-[var(--muted)]'}>
                {lastFeed ? elapsed(Date.parse(lastFeed.at), now) : '—'}
              </p>
              <p className="mt-1 text-[14px] text-[var(--muted)]">
                {lastFeed ? 'с последнего кормления' : 'кормлений ещё нет'}
              </p>
            </div>
            <p className="text-[13px] text-[var(--muted)]">
              окно бодрствования по возрасту — около {clock(windowMin)}; считаем его, но не превращаем в часы
            </p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2">
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              {running ? (
                <StatusPill tone="sleep">
                  <AppIcon name="moon" className="h-3.5 w-3.5" />
                  Малыш спит
                </StatusPill>
              ) : wakeStatus === 'overdue' ? (
                <StatusPill tone="sleep">
                  <AppIcon name="moon" className="h-3.5 w-3.5" />
                  Окно сна уже началось
                </StatusPill>
              ) : wakeStatus === 'approaching' ? (
                <StatusPill tone="warn">
                  <AppIcon name="sunset" className="h-3.5 w-3.5" />
                  Скоро время сна
                </StatusPill>
              ) : (
                <StatusPill tone="awake">
                  <AppIcon name="sun" className="h-3.5 w-3.5" />
                  Сейчас бодрствует
                </StatusPill>
              )}

              {!running ? (
                <span className="rounded-full bg-[var(--surface-muted)] px-2.5 py-1 text-[12px] font-medium tabular-nums text-[var(--muted)]">
                  окно {clock(windowMin)}
                </span>
              ) : (
                <span className="rounded-full bg-[var(--tint-sleep)] px-2.5 py-1 text-[12px] font-medium tabular-nums text-[var(--color-sleep)]">
                  с {hhmm(running.startAt)}
                </span>
              )}
            </div>

            <Arc
              progress={running ? sleepArcProgress : wakeProgress}
              mode={running ? 'sleep' : 'awake'}
              status={wakeStatus}
              ariaLabel={`${running ? 'Спит' : 'Бодрствует'} ${elapsed(sinceMs, now)}`}
            >
              <p className="state time-value flex flex-col items-center gap-0.5">
                <span className="text-[13px] font-medium tracking-normal text-[var(--muted)]">
                  {running ? 'Спит' : 'Бодрствует'}
                </span>{' '}
                <span className="tabular-nums">{elapsed(sinceMs, now)}</span>
              </p>
            </Arc>

            {/* Прогноз и подсказка вынесены ниже дуги для идеальной читаемости */}
            {running ? (
              planWake !== null ? (
                <p className="-mt-1 text-center text-[14px] text-[var(--muted)]">
                  план этого сна — подъём около <span className="font-medium tabular-nums text-[var(--ink)]">{clock(planWake)}</span>
                </p>
              ) : (
                <p className="-mt-1 text-center text-[13px] text-[var(--muted)]">
                  {running.kind === 'night' ? 'Спокойный ночной сон' : 'Дневной сон в процессе'}
                </p>
              )
            ) : (
              <div className="-mt-1 flex flex-col items-center gap-0.5 text-center text-[14px] text-[var(--muted)]">
                <p className="text-[var(--ink)]">
                  пора укладывать около <span className="font-semibold tabular-nums">{clock(settle.ideal)}</span>{' '}
                  <span className="tabular-nums text-[var(--muted)]">
                    ({clock(settle.earliest)}–{clock(settle.latest)})
                  </span>
                </p>
                {wakeStatus === 'approaching' ? (
                  <p className="text-[12.5px] text-[var(--warn)]">Можно начать спокойную подготовку ко сну</p>
                ) : wakeStatus === 'overdue' ? (
                  <p className="text-[12.5px] text-[var(--muted)]">Можно уложить малыша, когда будете готовы</p>
                ) : null}
              </div>
            )}

            {settle.regression ? (
              <p className="rounded-xl bg-[var(--surface-muted)] px-3 py-1.5 text-center text-[13px] text-[var(--muted)]">
                возраст частых пробуждений — окна короче, это норма этапа
              </p>
            ) : null}
          </div>
        )}

        {/* Главное действие одной рукой: тип сна + кнопка Заснул / Проснулся */}
        <div className="mx-auto flex w-full max-w-[420px] flex-col gap-2 pt-1">
          <div className="grid grid-cols-2 gap-2" role="group" aria-label="Тип сна">
            {(['nap', 'night'] as const).map((k) => {
              const active = kind === k
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKindChoice(k)}
                  aria-pressed={active}
                  className="tap tile flex items-center justify-center gap-2 rounded-2xl px-3 text-[14px] aria-pressed:font-semibold"
                >
                  <AppIcon name={k === 'nap' ? 'sun' : 'moon'} className="h-4 w-4 shrink-0" />
                  <span>{k === 'nap' ? 'дневной сон' : 'ночной сон'}</span>
                </button>
              )
            })}
          </div>
          <button
            type="button"
            onClick={() => void toggleSleep()}
            disabled={busy}
            className="tap primary flex h-[60px] w-full items-center justify-center gap-2.5 rounded-[20px] disabled:opacity-60"
          >
            <AppIcon name={running ? 'sunrise' : 'moon'} className="h-5 w-5 shrink-0" />
            <span>{busy ? 'записываем…' : running ? 'Проснулся' : 'Заснул'}</span>
          </button>
          <p className="text-center text-[12.5px] text-[var(--muted)]">
            по возрасту {band.napsMin}–{band.napsMax} {plural(band.napsMax, ['сон', 'сна', 'снов'])} днём — ориентир, не цель
          </p>
        </div>
      </HeroCard>

      <PastEntryButton now={now} birthAt={child.birthAt} undo={undo.push} />

      {/* Быстрая запись: кормление и подгузник */}
      <div className="grid gap-4 md:grid-cols-2">
        <AppCard variant="accent" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="eyebrow flex items-center gap-1.5">
              <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--tint-feed)] text-[var(--color-feed)]" aria-hidden="true">
                <AppIcon name="bottle" className="h-3.5 w-3.5" />
              </span>
              Кормление
            </h2>
            {lastFeed ? (
              <span className="text-[12.5px] tabular-nums text-[var(--muted)]">в {hhmm(lastFeed.at)}</span>
            ) : null}
          </div>

          {timer ? (
            <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--line)] bg-[var(--surface-muted)] p-3">
              <p className="min-w-[8rem] flex-1 text-[15px] font-medium">
                {FEED_KIND_LABEL[timer.side]} · <span className="tabular-nums">{elapsed(Date.parse(timer.startedAt), now)}</span>
              </p>
              <button
                type="button"
                onClick={() => void stopFeedTimer()}
                disabled={busy}
                className="tap rounded-xl primary px-4 text-[15px] disabled:opacity-60"
              >
                Записать
              </button>
              <button
                type="button"
                onClick={() => {
                  writeTimer(null)
                  setTimer(null)
                }}
                className="tap rounded-xl px-3.5 text-[15px] text-[var(--muted)]"
              >
                Отмена
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => startFeedTimer('breast_l')} className="tap tile flex items-center justify-center gap-2 rounded-2xl px-2.5 text-[15px] font-medium">
                <AppIcon name="breast" className="h-4 w-4 shrink-0 text-[var(--color-feed)]" />
                <span>ГВ слева</span>
              </button>
              <button type="button" onClick={() => startFeedTimer('breast_r')} className="tap tile flex items-center justify-center gap-2 rounded-2xl px-2.5 text-[15px] font-medium">
                <AppIcon name="breast" className="h-4 w-4 shrink-0 text-[var(--color-feed)]" />
                <span>ГВ справа</span>
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setFeedDialog('bottle')} className="tap tile flex items-center justify-center gap-2 rounded-2xl px-2.5 text-[15px] font-medium">
              <AppIcon name="bottle" className="h-4 w-4 shrink-0 text-[var(--color-feed)]" />
              <span>Бутылка</span>
            </button>
            <button type="button" onClick={() => setFeedDialog('solid')} className="tap tile flex items-center justify-center gap-2 rounded-2xl px-2.5 text-[15px] font-medium">
              <AppIcon name="bowl" className="h-4 w-4 shrink-0 text-[var(--color-feed)]" />
              <span>Прикорм</span>
            </button>
          </div>

          {lastFeed ? (
            <p className="text-[13px] text-[var(--muted)]">
              последнее кормление в {hhmm(lastFeed.at)}
              {lastFeed.durationSec ? ` · ${durationText(Math.round(lastFeed.durationSec / 60))}` : ''}
              {lastFeed.amountMl ? ` · ${lastFeed.amountMl} мл` : ''}
            </p>
          ) : null}
        </AppCard>

        <AppCard variant="accent" className="flex flex-col justify-between gap-3">
          <h2 className="eyebrow flex items-center gap-1.5">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--tint-diaper)] text-[var(--color-diaper)]" aria-hidden="true">
              <AppIcon name="diaper" className="h-3.5 w-3.5" />
            </span>
            Подгузник
          </h2>

          <div className="grid grid-cols-3 gap-2">
            {(['wet', 'dirty', 'mixed'] as const).map((k) => (
              <button
                key={k}
                type="button"
                disabled={busy}
                onClick={() => void quickDiaper(k)}
                className="tap tile flex min-h-[72px] flex-col items-center justify-center gap-1.5 rounded-2xl px-1.5 py-2 text-[13.5px] font-medium disabled:opacity-60"
              >
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--tint-diaper)] text-[var(--color-diaper)]" aria-hidden="true">
                  <AppIcon name="diaper" className="h-4 w-4" />
                </span>
                <span>{DIAPER_KIND_LABEL[k]}</span>
              </button>
            ))}
          </div>

          <p className="text-[13px] text-[var(--muted)]">Запись в одно касание · отмена доступна 10 секунд</p>
        </AppCard>
      </div>

      {/* Сводка дня и последние события — только при наличии реальных записей */}
      {hasAnyRecordedEvents ? (
        <div className={family.selfId ? 'grid gap-4' : 'grid gap-4 md:grid-cols-2'}>
          <AppCard className="flex flex-col gap-3">
            <h2 className="eyebrow">Сегодня</h2>
            <dl className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-2xl bg-[var(--surface-muted)] px-2 py-2.5">
                <dt className="text-[12px] text-[var(--muted)]">Сон</dt>
                <dd className="mt-0.5 text-[18px] font-semibold tabular-nums text-[var(--ink)]">
                  {clock(todaySummary.sleepMin)}
                </dd>
              </div>
              <div className="rounded-2xl bg-[var(--surface-muted)] px-2 py-2.5">
                <dt className="text-[12px] text-[var(--muted)]">Кормления</dt>
                <dd className="mt-0.5 text-[18px] font-semibold tabular-nums text-[var(--ink)]">
                  {todaySummary.feeds}
                </dd>
              </div>
              <div className="rounded-2xl bg-[var(--surface-muted)] px-2 py-2.5">
                <dt className="text-[12px] text-[var(--muted)]">Подгузники</dt>
                <dd className="mt-0.5 text-[18px] font-semibold tabular-nums text-[var(--ink)]">
                  {todaySummary.diapers}
                </dd>
              </div>
            </dl>
          </AppCard>

          {!family.selfId && <AppCard className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="eyebrow">Последние события</h2>
              {onNavigate ? (
                <button
                  type="button"
                  onClick={() => onNavigate('journal')}
                  className="tap inline-flex items-center gap-1 rounded-xl px-3 text-[13.5px] font-medium text-[var(--accent)]"
                >
                  <span>Все</span>
                  <AppIcon name="chevronRight" className="h-4 w-4" />
                </button>
              ) : null}
            </div>
            <ul className="divide-y divide-[var(--line)]">
              {recentEvents.map((ev) => (
                <li key={ev.key} className="flex items-center gap-2.5 py-2 text-[14px]">
                  <span
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-xl ${
                      ev.kind === 'sleep'
                        ? 'bg-[var(--tint-sleep)] text-[var(--color-sleep)]'
                        : ev.kind === 'feed'
                          ? 'bg-[var(--tint-feed)] text-[var(--color-feed)]'
                          : 'bg-[var(--tint-diaper)] text-[var(--color-diaper)]'
                    }`}
                    aria-hidden="true"
                  >
                    <AppIcon name={ev.kind === 'sleep' ? 'moon' : ev.kind === 'feed' ? 'bottle' : 'diaper'} className="h-3.5 w-3.5" />
                  </span>
                  <span className="shrink-0 tabular-nums text-[13px] font-medium text-[var(--muted)]">{ev.time}</span>
                  <span className="min-w-0 flex-1 truncate font-medium text-[var(--ink)]">{ev.title}</span>
                  {ev.detail ? <span className="shrink-0 text-[13px] tabular-nums text-[var(--muted)]">{ev.detail}</span> : null}
                </li>
              ))}
            </ul>
          </AppCard>}
        </div>
      ) : null}

      {note ? (
        <p className="glass-surface rounded-2xl px-4 py-3 text-[14px] font-medium text-[var(--ink)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="px-1 text-center text-[13px] text-[var(--muted)]">
        Окна и нормы — ориентир, не цель и не медицинская рекомендация.
      </p>

      {feedDialog ? (
        <FeedDialog
          kind={feedDialog}
          onClose={() => setFeedDialog(null)}
          onSave={async (amountMl, noteText) => {
            await saveFeed({ at: new Date().toISOString(), kind: feedDialog, amountMl, durationSec: null, note: noteText })
            triggerHaptic('light', preferences.haptics)
            setFeedDialog(null)
            setNote('кормление записано')
          }}
        />
      ) : null}
    </div>
  )
}

function HeaderBlock({
  greeting,
  now,
  phase,
  minimalNight,
  childName,
  age,
}: {
  greeting: string
  now: number
  phase: string
  minimalNight: boolean
  childName?: string
  age?: string
}) {
  return (
    <header className="flex flex-col items-start gap-2 px-0.5 pr-24 sm:pr-32">
      <div className="flex flex-col gap-0.5">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight text-[var(--ink)]">Сейчас</h1>
        {!minimalNight ? (
          <p className="flex items-center gap-1.5 text-[13.5px] font-medium text-[var(--muted)]">
            <AppIcon name={phaseIconName(phase)} className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>
              {greeting} · {ruDate(now)}
            </span>
          </p>
        ) : null}
      </div>

      {age ? (
        <p className="glass-surface inline-flex max-w-full flex-wrap items-center gap-1 break-words rounded-full px-3 py-1 text-[12.5px] font-medium leading-tight text-[var(--ink)]">
          {childName || 'ребёнок'} · <span className="tabular-nums text-[var(--muted)]">{age}</span>
        </p>
      ) : null}
    </header>
  )
}

function FeedDialog({
  kind,
  onClose,
  onSave,
}: {
  kind: 'bottle' | 'solid'
  onClose: () => void
  onSave: (amountMl: number | null, note: string) => Promise<void>
}) {
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const parsed = amount.trim() === '' ? null : Number(amount.replace(',', '.'))
  const notWhole = parsed !== null && Number.isFinite(parsed) && !Number.isInteger(parsed)
  const outOfRange = parsed !== null && Number.isFinite(parsed) && (parsed < 0 || parsed > 5000)
  const invalid = notWhole || outOfRange || (parsed !== null && !Number.isFinite(parsed))

  return (
    <Modal title={kind === 'bottle' ? 'Бутылка' : 'Прикорм'} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (invalid) return
          setFailure(null)
          setSaving(true)
          void onSave(parsed === null ? null : Math.round(parsed), note)
            .catch((e: unknown) => setFailure(errorMessage(e)))
            .finally(() => setSaving(false))
        }}
      >
        {kind === 'bottle' ? (
          <Field label="Объём, мл" htmlFor="feed-amount" hint="Например, 120">
            <input id="feed-amount" className={inputClass} inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
        ) : null}
        <Field label="Заметка" htmlFor="feed-note">
          <input id="feed-note" className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        {notWhole ? (
          <p className="text-[14px] text-[var(--warn)]" role="alert">
            объём — целое число миллилитров
          </p>
        ) : outOfRange ? (
          <p className="text-[14px] text-[var(--warn)]" role="alert">
            объём должен быть от 0 до 5000 мл
          </p>
        ) : null}
        {failure ? (
          <p className="text-[14px] text-[var(--warn)]" role="alert">
            {failure}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={saving || invalid}
          className="tap rounded-2xl primary text-[16px] disabled:opacity-60"
        >
          {saving ? 'записываем…' : 'Записать'}
        </button>
      </form>
    </Modal>
  )
}
