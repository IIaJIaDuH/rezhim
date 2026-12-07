import { useMemo, useState } from 'react'
import type { DiaperRow, FeedRow } from '../lib/model.ts'
import { isIso } from '../lib/model.ts'
import { correctedAgeDays } from '../lib/age.ts'
import { bandFor } from '../lib/bands.ts'
import { cycleMode, nextSleep, windowFor, type Entry } from '../lib/engine.ts'
import { deleteEntry, saveDiaper, saveFeed, startSleep, stopSleep } from '../lib/repository.ts'
import { Ring } from '../components/Ring.tsx'
import { Empty, ErrorView, Loading, ScreenHeader } from '../components/States.tsx'
import {
  BlobIcon,
  BottleIcon,
  BreastIcon,
  DiaperIcon,
  DropIcon,
  MixedIcon,
  MoonIcon,
  SpoonIcon,
  SunIcon,
} from '../components/Icons.tsx'
import { usePlanBlocks } from '../components/NotificationRuntime.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import {
  DIAPER_KIND_LABEL,
  FEED_KIND_LABEL,
  clock,
  ageText,
  durationText,
  elapsed,
  errorMessage,
  hhmm,
  isFutureDay,
  minutesOfDayLocal,
  minutesOnTodayAxis,
  plural,
  parseHHMM,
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
    // Прежний ключ-заглушка ('***') подхватывается, чтобы начатый таймер не терялся.
    const raw = localStorage.getItem(TIMER_KEY) ?? localStorage.getItem(LEGACY_TIMER_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<FeedTimer>
    if ((parsed.side === 'breast_l' || parsed.side === 'breast_r') && isIso(parsed.startedAt)) {
      const timer = { side: parsed.side, startedAt: parsed.startedAt } as FeedTimer
      // Подхваченный старый таймер сразу переносим на актуальный ключ.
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

/** Приветствие по часу суток — тёплая подпись над заголовком. */
function greeting(now: number): string {
  const h = new Date(now).getHours()
  if (h >= 5 && h < 12) return 'Доброе утро'
  if (h >= 12 && h < 17) return 'Добрый день'
  if (h >= 17 && h < 22) return 'Добрый вечер'
  return 'Доброй ночи'
}

const DIAPER_ICON = { wet: DropIcon, dirty: BlobIcon, mixed: MixedIcon } as const

export default function Now({ data, now, undo }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [timer, setTimer] = useState<FeedTimer | null>(() => readTimer())
  const [kindChoice, setKindChoice] = useState<'nap' | 'night' | null>(null)
  const [feedDialog, setFeedDialog] = useState<'bottle' | 'solid' | null>(null)
  // Хук вызывается всегда и до ранних return: раньше он жил в условной
  // ветке и менял порядок хуков при переходе «бодрствует ↔ спит».
  const planBlocks = usePlanBlocks()

  const child = snapshot?.child ?? null
  const sleeps = useMemo(() => (snapshot?.sleeps ?? []).filter((s) => s.deletedAt === null), [snapshot])
  const feeds = useMemo(() => (snapshot?.feeds ?? []).filter((f) => f.deletedAt === null), [snapshot])
  const running = useMemo(() => sleeps.find((s) => s.endAt === null) ?? null, [sleeps])
  const history = useMemo<Entry[]>(
    () => sleeps.filter((s) => s.endAt !== null).map((s) => ({ startAt: s.startAt, endAt: s.endAt as string, kind: s.kind })),
    [sleeps],
  )
  const lastFeed = useMemo(
    () => feeds.reduce<FeedRow | null>((acc, f) => (!acc || Date.parse(f.at) > Date.parse(acc.at) ? f : acc), null),
    [feeds],
  )
  const lastDiaper = useMemo(
    () =>
      (snapshot?.diapers ?? [])
        .filter((d) => d.deletedAt === null)
        .reduce<DiaperRow | null>((acc, d) => (!acc || Date.parse(d.at) > Date.parse(acc.at) ? d : acc), null),
    [snapshot],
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

  if (loading && !snapshot) return <Loading />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot || !child) {
    return (
      <div className="flex flex-col gap-5">
        <ScreenHeader title="Сейчас" kicker={greeting(now)} />
        <Empty title="Данных ещё нет" hint="Заполните «Настройки»: имя, дату родов, подъём и отбой. Тогда здесь появится состояние дня." />
      </div>
    )
  }

  if (!child.birthAt) {
    return (
      <div className="flex flex-col gap-5">
        <ScreenHeader title="Сейчас" kicker={greeting(now)} />
        <Empty title="Нужен профиль" hint="Заполните «Настройки»: дату родов, подъём и отбой. Тогда здесь появится состояние дня." />
      </div>
    )
  }

  if (isFutureDay(child.birthAt, now)) {
    return (
      <div className="flex flex-col gap-5">
        <ScreenHeader title="Сейчас" kicker={greeting(now)} />
        <Empty title="Режим ещё не считается" hint="Дата родов ещё не наступила (она в будущем) — окна и план считать не от чего." />
      </div>
    )
  }

  // Окно бодрствования отвечает на другой вопрос, чем «когда будить»:
  // конец сна берём из общего плана, когда он посчитан.
  const sleepStartMin = running ? minutesOnTodayAxis(now, Date.parse(running.startAt)) : null
  const planWake = (() => {
    if (sleepStartMin === null) return null
    const block = planBlocks?.find((b) => (b.kind === 'nap' || b.kind === 'night') && Math.abs(b.start - sleepStartMin) <= 5)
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
    } catch (e) {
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
      undo.push('подгузник записан', 'Отменить', () => deleteEntry('diaper', id))
    } catch (e) {
      setNote(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  function startFeedTimer(side: FeedSide) {
    const startedAt = new Date().toISOString()
    writeTimer({ side, startedAt })
    setTimer({ side, startedAt })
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
      setNote('кормление записано')
    } catch (e) {
      setNote(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const awakeMin = (now - sinceMs) / 60_000
  const progress = windowMin > 0 ? awakeMin / windowMin : 0
  // Во сне кольцо идёт к плановому подъёму, если план его знает; иначе «дышит».
  const sleepProgress =
    sleepStartMin !== null && planWake !== null && planWake > sleepStartMin
      ? (minutesOnTodayAxis(now, now) - sleepStartMin) / (planWake - sleepStartMin)
      : null
  const initial = (child.name || 'ребёнок').trim().charAt(0).toUpperCase()

  return (
    <div className="flex flex-col gap-6">
      <ScreenHeader
        title="Сейчас"
        kicker={greeting(now)}
        aside={
          <div className="pill max-w-full !py-1.5 !pl-1.5">
            <span
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-[var(--accent-1)] to-[var(--accent-2)] text-[14px] font-semibold text-[var(--accent-ink)]"
              aria-hidden="true"
            >
              {initial}
            </span>
            <span className="min-w-0 break-words text-[14px] leading-tight">
              {child.name || 'ребёнок'} · <span className="tabular-nums">{ageText(child.birthAt, now)}</span>
            </span>
          </div>
        }
      />

      <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:gap-8">
        {newborn ? (
          <section className="card stagger flex flex-col gap-4 p-5">
            <p className="text-[16px] leading-relaxed">
              До 8 недель расписания нет: цикл <span className="font-semibold">поел → пободрствовал → засыпает</span>.
            </p>
            <ol className="grid grid-cols-3 gap-2 text-[14px]">
              {(
                [
                  ['поел', BottleIcon, 't-feed'],
                  ['бодрствует', SunIcon, 't-wake'],
                  ['засыпает', MoonIcon, 't-sleep'],
                ] as const
              ).map(([step, Icon, tone], i) => (
                <li key={step} className="flex flex-col items-center gap-2 rounded-2xl bg-[var(--track)] px-2 py-3 text-center">
                  <span className={`bubble ${tone}`}>
                    <Icon size={20} />
                  </span>
                  <span>
                    {i + 1}. {step}
                  </span>
                </li>
              ))}
            </ol>
            <div className="flex flex-col items-center gap-1 py-3">
              {/* Нет кормлений — нет и счёта: прочерк не притворяется идущим таймером. */}
              <p className={lastFeed ? 'state' : 'state text-[var(--muted)]'}>
                {lastFeed ? elapsed(Date.parse(lastFeed.at), now) : '—'}
              </p>
              <p className="text-[14px] text-[var(--muted)]">{lastFeed ? 'с последнего кормления' : 'кормлений ещё нет'}</p>
            </div>
            <p className="text-[14px] text-[var(--muted)]">
              окно бодрствования по возрасту — около {clock(windowMin)}; считаем его, но не превращаем в часы
            </p>
          </section>
        ) : (
          <section className="flex flex-col items-center gap-4">
            <Ring
              tone={running ? 'sleep' : 'wake'}
              progress={running ? (sleepProgress ?? 0) : progress}
              tickAt={running ? null : 0.75}
              breathing={running !== null && sleepProgress === null}
              ariaLabel={`${running ? 'Спит' : 'Бодрствует'} ${elapsed(sinceMs, now)}`}
            >
              <span className={`bubble mb-2 ${running ? 't-sleep' : 't-wake'}`} aria-hidden="true">
                {running ? <MoonIcon size={22} /> : <SunIcon size={22} />}
              </span>
              <p className="flex flex-col items-center gap-1.5">
                <span className="text-[15px] font-medium text-[var(--muted)]">{running ? 'Спит' : 'Бодрствует'}</span>{' '}
                <span className="state">{elapsed(sinceMs, now)}</span>
              </p>
              {running ? (
                planWake !== null ? (
                  <p className="mt-2 text-[13px] leading-snug text-[var(--muted)]">
                    план этого сна — подъём около <span className="tabular-nums font-semibold text-[var(--ink)]">{clock(planWake)}</span>
                  </p>
                ) : (
                  <p className="mt-2 text-[13px] text-[var(--muted)]">тише, малыш спит</p>
                )
              ) : (
                <p className="mt-2 text-[14px] text-[var(--muted)]">
                  из <span className="tabular-nums font-semibold text-[var(--ink)]">{clock(windowMin)}</span>
                </p>
              )}
            </Ring>
            {running ? null : (
              <div className="card flex w-full items-center gap-3 px-4 py-3">
                <span className="bubble t-sleep" aria-hidden="true">
                  <MoonIcon size={20} />
                </span>
                <p className="min-w-0 flex-1 text-[15px] leading-snug">
                  пора укладывать около <span className="num text-[18px] font-semibold">{clock(settle.ideal)}</span>{' '}
                  <span className="tabular-nums text-[14px] text-[var(--muted)]">
                    ({clock(settle.earliest)}–{clock(settle.latest)})
                  </span>
                </p>
              </div>
            )}
            {settle.regression ? (
              <p className="pill text-center">возраст частых пробуждений — окна короче, это норма этапа</p>
            ) : null}
          </section>
        )}

        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <div className="seg" role="group" aria-label="Тип сна">
              {(['nap', 'night'] as const).map((k) => (
                <button key={k} type="button" onClick={() => setKindChoice(k)} aria-pressed={kind === k} className="tap">
                  {k === 'nap' ? <SunIcon size={18} /> : <MoonIcon size={18} />}
                  {k === 'nap' ? 'дневной сон' : 'ночной сон'}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void toggleSleep()}
              disabled={busy}
              className={`tap primary shine flex h-[80px] w-full items-center justify-center gap-3 rounded-[26px] text-[21px] disabled:opacity-60 ${running ? 'sleepy' : ''}`}
            >
              {busy ? null : running ? <SunIcon size={26} /> : <MoonIcon size={26} />}
              {busy ? 'записываем…' : running ? 'Проснулся' : 'Заснул'}
            </button>
            <p className="text-center text-[13px] text-[var(--muted)]">
              по возрасту {band.napsMin}–{band.napsMax} {plural(band.napsMax, ['сон', 'сна', 'снов'])} днём — ориентир, не цель
            </p>
          </section>

          <section className="card flex flex-col gap-3 p-4">
            <div className="flex items-center gap-3">
              <span className="bubble t-feed" aria-hidden="true">
                <BottleIcon size={20} />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="text-[17px] font-semibold tracking-tight">Кормление</h2>
                {lastFeed ? (
                  <p className="text-[13px] text-[var(--muted)]">
                    последнее кормление в {hhmm(lastFeed.at)}
                    {lastFeed.durationSec ? ` · ${durationText(Math.round(lastFeed.durationSec / 60))}` : ''}
                    {lastFeed.amountMl ? ` · ${lastFeed.amountMl} мл` : ''}
                  </p>
                ) : (
                  <p className="text-[13px] text-[var(--muted)]">кормлений сегодня ещё нет</p>
                )}
              </div>
            </div>
            {timer ? (
              <div className="rise flex flex-col gap-3 rounded-[20px] bg-[var(--feed-soft)] p-3 text-[var(--feed)]">
                <div className="flex items-center gap-3 px-1">
                  <span className="live-dot shrink-0" aria-hidden="true" />
                  <p className="min-w-0 flex-1 text-[16px] font-medium text-[var(--ink)]">
                    {FEED_KIND_LABEL[timer.side]} · <span className="num text-[24px] font-semibold">{elapsed(Date.parse(timer.startedAt), now)}</span>
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void stopFeedTimer()}
                    disabled={busy}
                    className="tap primary flex-1 rounded-2xl px-5 text-[16px] disabled:opacity-60"
                  >
                    Записать
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      writeTimer(null)
                      setTimer(null)
                    }}
                    className="tap btn rounded-2xl text-[16px] text-[var(--muted)]"
                  >
                    Отмена
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {(['breast_l', 'breast_r'] as const).map((side) => (
                  <button
                    key={side}
                    type="button"
                    onClick={() => startFeedTimer(side)}
                    className="tap tile flex items-center justify-center gap-2 rounded-[18px] text-[16px] font-medium"
                  >
                    <BreastIcon size={20} className={`text-[var(--feed)] ${side === 'breast_r' ? '-scale-x-100' : ''}`} />
                    {side === 'breast_l' ? 'ГВ слева' : 'ГВ справа'}
                  </button>
                ))}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setFeedDialog('bottle')}
                className="tap tile flex items-center justify-center gap-2 rounded-[18px] text-[16px] font-medium"
              >
                <BottleIcon size={20} className="text-[var(--feed)]" />
                Бутылка
              </button>
              <button
                type="button"
                onClick={() => setFeedDialog('solid')}
                className="tap tile flex items-center justify-center gap-2 rounded-[18px] text-[16px] font-medium"
              >
                <SpoonIcon size={20} className="text-[var(--feed)]" />
                Прикорм
              </button>
            </div>
          </section>

          <section className="card flex flex-col gap-3 p-4">
            <div className="flex items-center gap-3">
              <span className="bubble t-diaper" aria-hidden="true">
                <DiaperIcon size={20} />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="text-[17px] font-semibold tracking-tight">Подгузник</h2>
                <p className="text-[13px] text-[var(--muted)]">
                  {lastDiaper ? `последний в ${hhmm(lastDiaper.at)} · ${DIAPER_KIND_LABEL[lastDiaper.kind]}` : 'одно касание — и записано'}
                </p>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {(['wet', 'dirty', 'mixed'] as const).map((k) => {
                const Icon = DIAPER_ICON[k]
                return (
                  <button
                    key={k}
                    type="button"
                    disabled={busy}
                    onClick={() => void quickDiaper(k)}
                    className="tap tile flex h-[76px] flex-col items-center justify-center gap-1.5 rounded-[18px] text-[14px] font-medium disabled:opacity-60"
                  >
                    <Icon size={22} className="text-[var(--diaper)]" />
                    {DIAPER_KIND_LABEL[k]}
                  </button>
                )
              })}
            </div>
          </section>

          {note ? (
            <p className="rise pill self-start" role="status" aria-live="polite">
              {note}
            </p>
          ) : null}
        </div>
      </div>

      <p className="text-center text-[13px] text-[var(--muted)]">Окна и нормы — ориентир, не цель и не медицинская рекомендация.</p>

      {feedDialog ? (
        <FeedDialog
          kind={feedDialog}
          onClose={() => setFeedDialog(null)}
          onSave={async (amountMl, noteText) => {
            // Ошибку показывает сам диалог (он открыт и перекрывает фон);
            // удачный исход закрывает его.
            await saveFeed({ at: new Date().toISOString(), kind: feedDialog, amountMl, durationSec: null, note: noteText })
            setFeedDialog(null)
            setNote('кормление записано')
          }}
        />
      ) : null}
    </div>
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
          className="tap primary rounded-2xl text-[17px] disabled:opacity-60"
        >
          {saving ? 'записываем…' : 'Записать'}
        </button>
      </form>
    </Modal>
  )
}
