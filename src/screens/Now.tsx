import { useMemo, useState } from 'react'
import type { FeedRow } from '../lib/model.ts'
import { isIso } from '../lib/model.ts'
import { correctedAgeDays } from '../lib/age.ts'
import { bandFor } from '../lib/bands.ts'
import { cycleMode, nextSleep, windowFor, type Entry } from '../lib/engine.ts'
import { deleteEntry, saveDiaper, saveFeed, startSleep, stopSleep } from '../lib/repository.ts'
import { Arc } from '../components/Arc.tsx'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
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

export default function Now({ data, now, undo }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [timer, setTimer] = useState<FeedTimer | null>(() => readTimer())
  const [kindChoice, setKindChoice] = useState<'nap' | 'night' | null>(null)
  const [feedDialog, setFeedDialog] = useState<'bottle' | 'solid' | null>(null)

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
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium leading-tight">Сейчас</h1>
        <Empty title="Данных ещё нет" hint="Заполните «Настройки»: имя, дату родов, подъём и отбой. Тогда здесь появится состояние дня." />
      </div>
    )
  }

  if (!child.birthAt) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium leading-tight">Сейчас</h1>
        <Empty title="Нужен профиль" hint="Заполните «Настройки»: дату родов, подъём и отбой. Тогда здесь появится состояние дня." />
      </div>
    )
  }

  if (isFutureDay(child.birthAt, now)) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium leading-tight">Сейчас</h1>
        <Empty title="Режим ещё не считается" hint="Дата родов ещё не наступила (она в будущем) — окна и план считать не от чего." />
      </div>
    )
  }

  // Окно бодрствования отвечает на другой вопрос, чем «когда будить»:
  // конец сна берём из общего плана, когда он посчитан.
  const planWake = (() => {
    if (!running) return null
    const blocks = usePlanBlocks()
    const startMin = minutesOnTodayAxis(now, Date.parse(running.startAt))
    const block = blocks?.find((b) => (b.kind === 'nap' || b.kind === 'night') && Math.abs(b.start - startMin) <= 5)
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

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-[22px] font-medium leading-tight">Сейчас</h1>
        <p className="min-w-0 break-words text-right text-[14px] leading-tight text-[var(--muted)]">
          {child.name || 'ребёнок'} · <span className="tabular-nums">{ageText(child.birthAt, now)}</span>
        </p>
      </header>

      {newborn ? (
        <section className="flex flex-col gap-3">
          <p className="text-[16px]">
            До 8 недель расписания нет: цикл <span className="font-medium">поел → пободрствовал → засыпает</span>.
          </p>
          <ol className="flex flex-wrap gap-2 text-[14px] text-[var(--muted)]">
            {['поел', 'бодрствует', 'засыпает'].map((step, i) => (
              <li key={step} className="rounded-full border border-[var(--line)] px-3 py-2">
                {i + 1}. {step}
              </li>
            ))}
          </ol>
          {/* Нет кормлений — нет и счёта: прочерк не притворяется идущим таймером. */}
          <p className={lastFeed ? 'state' : 'state text-[var(--muted)]'}>
            {lastFeed ? elapsed(Date.parse(lastFeed.at), now) : '—'}
          </p>
          <p className="-mt-2 text-[14px] text-[var(--muted)]">
            {lastFeed ? 'с последнего кормления' : 'кормлений ещё нет'}
          </p>
          <p className="text-[14px] text-[var(--muted)]">
            окно бодрствования по возрасту — около {clock(windowMin)}; считаем его, но не превращаем в часы
          </p>
        </section>
      ) : (
        <section className="flex flex-col items-center gap-4">
          <Arc
            progress={running ? 0 : progress}
            ariaLabel={`${running ? 'Спит' : 'Бодрствует'} ${elapsed(sinceMs, now)}`}
          />
          <p className="state text-balance">
            <span className="mr-1 align-baseline text-[15px] font-normal tracking-normal text-[var(--muted)]">
              {running ? 'Спит' : 'Бодрствует'}
            </span>{' '}
            <span className="tabular-nums">{elapsed(sinceMs, now)}</span>
          </p>
          {running ? (
            planWake !== null ? (
              <p className="-mt-2 text-[14px] text-[var(--muted)]">
                план этого сна — подъём около <span className="tabular-nums">{clock(planWake)}</span>
              </p>
            ) : null
          ) : (
            <div className="-mt-2 flex flex-col items-center gap-1 text-[14px] text-[var(--muted)]">
              <p>
                из <span className="tabular-nums">{clock(windowMin)}</span>
              </p>
              <p>
                пора укладывать около <span className="tabular-nums">{clock(settle.ideal)}</span>{' '}
                <span className="tabular-nums">
                  ({clock(settle.earliest)}–{clock(settle.latest)})
                </span>
              </p>
            </div>
          )}
          {settle.regression ? (
            <p className="text-[14px] text-[var(--muted)]">возраст частых пробуждений — окна короче, это норма этапа</p>
          ) : null}
        </section>
      )}

      <section className="flex flex-col gap-2">
        <div className="flex gap-2" role="group" aria-label="Тип сна">
          {(['nap', 'night'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setKindChoice(k)}
              aria-pressed={kind === k}
              className="tap tile flex-1 rounded-xl text-[14px] aria-pressed:font-medium"
            >
              {k === 'nap' ? 'дневной сон' : 'ночной сон'}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void toggleSleep()}
          disabled={busy}
          className="tap primary h-[76px] w-full rounded-2xl disabled:opacity-60"
        >
          {busy ? 'записываем…' : running ? 'Проснулся' : 'Заснул'}
        </button>
        <p className="text-[14px] text-[var(--muted)]">
          по возрасту {band.napsMin}–{band.napsMax} {plural(band.napsMax, ['сон', 'сна', 'снов'])} днём — ориентир, не цель
        </p>
      </section>

      <section className="flex flex-col gap-2 border-t border-[var(--line)] pt-4">
        <h2 className="eyebrow">Кормление</h2>
        {timer ? (
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-3">
            <p className="min-w-[8rem] flex-1 text-[16px]">
              {FEED_KIND_LABEL[timer.side]} · <span className="tabular-nums">{elapsed(Date.parse(timer.startedAt), now)}</span>
            </p>
            <button
              type="button"
              onClick={() => void stopFeedTimer()}
              disabled={busy}
              className="tap rounded-xl primary px-4 text-[16px] disabled:opacity-60"
            >
              Записать
            </button>
            <button
              type="button"
              onClick={() => {
                writeTimer(null)
                setTimer(null)
              }}
              className="tap rounded-xl px-4 text-[16px] text-[var(--muted)]"
            >
              Отмена
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => startFeedTimer('breast_l')} className="tap tile rounded-xl text-[16px]">
              ГВ слева
            </button>
            <button type="button" onClick={() => startFeedTimer('breast_r')} className="tap tile rounded-xl text-[16px]">
              ГВ справа
            </button>
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setFeedDialog('bottle')} className="tap tile rounded-xl text-[16px]">
            Бутылка
          </button>
          <button type="button" onClick={() => setFeedDialog('solid')} className="tap tile rounded-xl text-[16px]">
            Прикорм
          </button>
        </div>
        {lastFeed ? (
          <p className="text-[14px] text-[var(--muted)]">
            последнее кормление в {hhmm(lastFeed.at)}
            {lastFeed.durationSec ? ` · ${durationText(Math.round(lastFeed.durationSec / 60))}` : ''}
            {lastFeed.amountMl ? ` · ${lastFeed.amountMl} мл` : ''}
          </p>
        ) : null}
      </section>

      <section className="flex flex-col gap-2 border-t border-[var(--line)] pt-4">
        <h2 className="eyebrow">Подгузник</h2>
        <div className="grid grid-cols-3 gap-2">
          {(['wet', 'dirty', 'mixed'] as const).map((k) => (
            <button
              key={k}
              type="button"
              disabled={busy}
              onClick={() => void quickDiaper(k)}
              className="tap tile rounded-xl text-[14px] disabled:opacity-60"
            >
              {DIAPER_KIND_LABEL[k]}
            </button>
          ))}
        </div>
      </section>

      {note ? (
        <p className="text-[14px] text-[var(--muted)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="text-[14px] text-[var(--muted)]">Окна и нормы — ориентир, не цель и не медицинская рекомендация.</p>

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
          className="tap rounded-xl primary text-[16px] disabled:opacity-60"
        >
          {saving ? 'записываем…' : 'Записать'}
        </button>
      </form>
    </Modal>
  )
}
