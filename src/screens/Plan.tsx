import { useMemo, useState } from 'react'
import { correctedAgeDays } from '../lib/age.ts'
import { SHORT_NAP_MIN, bandFor } from '../lib/bands.ts'
import { bedtimeBounds, compensate, cycleMode, dayAnchors, planWarnings, type Block, type Entry, type PlanInput } from '../lib/engine.ts'
import { historyOf } from '../lib/dayPlan.ts'
import { dayWindows } from '../lib/statistics.ts'
import { useNotificationRuntime } from '../components/NotificationRuntime.tsx'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { clockOnAxis, durationText, errorMessage, parseHHMM, plural, toHHMM } from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'

const LABEL = { wake: 'бодрствование', nap: 'сон', feed: 'кормление', night: 'ночь' } as const
const buttonClass = 'tap min-h-[48px] rounded-xl border border-[var(--line)] bg-[var(--surface)] px-4 text-[16px]'

export default function Plan({ data, now }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const { dayPlan } = useNotificationRuntime()
  const [travelOpen, setTravelOpen] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const child = snapshot?.child ?? null
  const sleeps = useMemo(() => (snapshot?.sleeps ?? []).filter((s) => s.deletedAt === null), [snapshot])
  const history = useMemo<Entry[]>(() => historyOf(sleeps), [sleeps])

  if (loading && !snapshot) return <Loading />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot || !child) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium">План</h1>
        <Empty title="Плана ещё нет" hint="Заполните «Настройки»: дата родов, подъём и отбой. План строится по ним и по записанному сну." />
      </div>
    )
  }

  const age = correctedAgeDays(child, now)
  const band = bandFor(age)
  const bounds = bedtimeBounds(age)

  // Новорождённый (< 8 недель): часового расписания нет — только цикл.
  // Возвращаемся ДО почасовой ленты и кнопок плана (U3), порядок хуков выше
  // не меняется, поэтому правила хуков не нарушены.
  if (cycleMode(child, now)) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium">План</h1>
        <Empty
          title="До 8 недель плана по часам нет"
          hint="Цикл «поел → пободрствовал → засыпает». Следите за окном на экране «Сейчас»; почасовой план появится после 8 недель."
        />
        <p className="text-[14px] text-[var(--muted)]">
          окно бодрствования по возрасту — около {durationText(band.wwMin)}–{durationText(band.wwMax)}; это ориентир, не расписание.
        </p>
      </div>
    )
  }

  if (dayPlan.error) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium">План</h1>
        <Empty title="План этих суток не построить" hint={`${dayPlan.error}. Поправьте «Настройки» или запишите сон.`} />
      </div>
    )
  }
  const resolved = dayPlan.plan
  if (resolved === null) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium">План</h1>
        <Loading rows={3} />
      </div>
    )
  }

  const { blocks, base, choice } = resolved
  const input: PlanInput = {
    riseAt: parseHHMM(child.riseTime),
    bedtime: parseHHMM(child.bedtime),
    child,
    history,
    softMode: child.softMode,
    at: now,
  }
  const anchors = dayAnchors(history, now)
  const warnings = planWarnings(input)

  // Индекс короткого сна — по базовому плану: compensate() ждёт индекс среди
  // снов именно того плана, который ему передали.
  const baseNaps = base.filter((b) => b.kind === 'nap' && b.minutes > 0)
  const shortIndex = baseNaps.findIndex((n) => n.minutes < SHORT_NAP_MIN)

  const nowMin = new Date(now).getHours() * 60 + new Date(now).getMinutes()
  // «Не спал» предлагается только для ещё НЕ случившегося планового сна.
  const skippable = new Set(
    base.filter((b) => b.kind === 'nap' && b.minutes > 0 && b.start > nowMin && !anchors.blocks.some((a) => a.start === b.start)).map((b) => b.start),
  )

  const actual = actualToday(snapshot.sleeps, now)

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-[22px] font-medium">План</h1>
        <p className="min-w-0 text-[14px] text-[var(--muted)]">
          подъём {Number.isFinite(anchors.riseAt) ? clockOnAxis(anchors.riseAt) : toHHMM(parseHHMM(child.riseTime))} · отбой{' '}
          {clockOnAxis(blocks.find((b) => b.kind === 'night')?.start ?? parseHHMM(child.bedtime))}
        </p>
      </header>

      <p className="text-[14px] text-[var(--muted)]">
        Факт суток стал якорем: {anchors.blocks.length} {plural(anchors.blocks.length, ['сон', 'сна', 'снов'])} уже в плане,
        остаток подстроен под них. Все времена кратны 5 мин.
      </p>

      {warnings.length > 0 ? (
        <ul className="flex flex-col gap-1 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-3 text-[14px] text-[var(--muted)]">
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}

      {choice !== null ? (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-3">
          <p className="min-w-[10rem] flex-1 text-[14px]">применено: {choice.label}</p>
          <button type="button" onClick={() => void dayPlan.reset().catch((e) => setNote(errorMessage(e)))} className={buttonClass}>
            Вернуть план
          </button>
        </div>
      ) : null}

      {shortIndex !== -1 && choice?.kind !== 'compensation' ? (
        <CompensationSection
          base={base}
          input={input}
          shortIndex={shortIndex}
          onPick={async (reason, label) => {
            await dayPlan.choose({ kind: 'compensation', reason, shortNapIndex: shortIndex, label })
          }}
          onError={setNote}
        />
      ) : null}

      <section className="flex flex-col gap-2 border-t border-[var(--line)] pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[16px] font-medium">Сутки</h2>
          <button type="button" onClick={() => setTravelOpen(true)} className={buttonClass}>
            Выезд
          </button>
        </div>
        <ol className="divide-y divide-[var(--line)]">
          {blocks.map((b, i) => {
            const canSkip = b.kind === 'nap' && b.minutes > 0 && skippable.has(b.start) && choice?.kind !== 'skip-nap'
            return (
              <li key={`${b.kind}-${b.start}-${i}`} className="grid grid-cols-[minmax(0,5.5rem)_minmax(0,1fr)_auto] items-baseline gap-x-3 py-2 text-[16px]">
                <span className="tabular-nums text-[14px] text-[var(--muted)]">
                  {b.kind === 'feed' ? clockOnAxis(b.start) : `${clockOnAxis(b.start)}–${clockOnAxis(b.start + b.minutes)}`}
                </span>
                <span className="min-w-0 break-words">
                  {LABEL[b.kind]}
                  {b.regression ? <span className="text-[14px] text-[var(--muted)]"> · окна короче</span> : null}
                  {anchors.blocks.some((a) => a.start === b.start && a.kind === 'nap') ? (
                    <span className="text-[14px] text-[var(--muted)]"> · факт</span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-2 tabular-nums text-[14px] text-[var(--muted)]">
                  {b.minutes > 0 ? durationText(b.minutes) : '·'}
                  {canSkip ? (
                    <button
                      type="button"
                      className="tap min-h-[48px] rounded-lg border border-[var(--line)] px-2 text-[14px] text-[var(--accent)]"
                      onClick={() => void dayPlan.choose({ kind: 'skip-nap', at: b.start, label: `не спал в ${clockOnAxis(b.start)}` }).catch((e) => setNote(errorMessage(e)))}
                    >
                      не спал
                    </button>
                  ) : null}
                </span>
              </li>
            )
          })}
        </ol>
      </section>

      <section className="flex flex-col gap-2 border-t border-[var(--line)] pt-4">
        <h2 className="text-[16px] font-medium">Факт сегодня</h2>
        <dl className="grid grid-cols-2 gap-2 text-[14px] sm:grid-cols-4">
          <Stat label="сон всего" value={durationText(actual.total)} norm={`${band.totalMin}–${band.totalMax} мин`} />
          <Stat label="сон днём" value={durationText(actual.day)} norm={`${band.dayMin}–${band.dayMax} мин`} />
          <Stat label="ночь" value={durationText(actual.night)} norm={`${band.nightMin}–${band.nightMax} мин`} />
          <Stat label="снов днём" value={String(actual.naps)} norm={`${band.napsMin}–${band.napsMax}`} />
        </dl>
        <p className="text-[14px] text-[var(--muted)]">
          расхождение факта с планом — не ошибка. Коридор отбоя по возрасту: {clockOnAxis(bounds.earliest)}–{clockOnAxis(bounds.latest)}.
        </p>
      </section>

      {note ? (
        <p className="text-[14px] text-[var(--muted)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="text-[14px] text-[var(--muted)]">План — подсказка: он пересобирается после каждого записанного сна и не считает расхождение ошибкой.</p>

      {travelOpen ? (
        <TravelDialog
          onClose={() => setTravelOpen(false)}
          onApply={(atMinutes, minutes) => {
            void dayPlan
              .choose({ kind: 'travel', from: atMinutes, minutes, label: `сон с ${clockOnAxis(atMinutes)} на ${minutes} мин` })
              .then(() => {
                setTravelOpen(false)
                setNote(null)
              })
              .catch((e) => setNote(errorMessage(e)))
          }}
        />
      ) : null}
    </div>
  )
}

function CompensationSection({
  base,
  input,
  shortIndex,
  onPick,
  onError,
}: {
  base: Block[]
  input: PlanInput
  shortIndex: number
  onPick: (reason: 'sooner-nap' | 'earlier-bedtime', label: string) => Promise<void>
  onError: (message: string) => void
}): React.ReactNode {
  // Варианты считает движок по текущему базовому плану — тот же список, что
  // увидит dayPlan при применении решения. `compensate` чистая и синхронная.
  const options = compensate(input, base, shortIndex)
  if (options.length === 0) return null
  return (
    <section className="flex flex-col gap-2 border-t border-[var(--line)] pt-4">
      <h2 className="text-[16px] font-medium">Короткий сон — два выхода</h2>
      <p className="text-[14px] text-[var(--muted)]">
        сон {durationText(base.filter((b) => b.kind === 'nap')[shortIndex]?.minutes ?? 0)} — короче {SHORT_NAP_MIN} мин. Оба варианта пересобирают остаток дня.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <button key={option.reason} type="button" className={buttonClass} onClick={() => void onPick(option.reason, option.label).catch((e) => onError(errorMessage(e)))}>
            {option.label}
          </button>
        ))}
      </div>
    </section>
  )
}

function Stat({ label, value, norm }: { label: string; value: string; norm: string }) {
  return (
    <div className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3">
      <dt className="text-[14px] text-[var(--muted)]">{label}</dt>
      <dd className="text-[22px] font-medium tabular-nums">{value}</dd>
      <dd className="text-[14px] text-[var(--muted)]">норма {norm}</dd>
    </div>
  )
}

function TravelDialog({
  onClose,
  onApply,
}: {
  onClose: () => void
  onApply: (atMinutes: number, minutes: number) => void
}): React.ReactNode {
  const [at, setAt] = useState('12:00')
  const [minutes, setMinutes] = useState('120')
  const atMinutes = parseHHMM(at)
  const duration = Number(minutes)
  const invalid = !Number.isFinite(atMinutes) || !Number.isFinite(duration) || duration < 5 || duration > 480

  return (
    <Modal title="Выезд" onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (invalid) return
          onApply(atMinutes, Math.round(duration))
        }}
      >
        <Field label="Во сколько выезд" htmlFor="travel-at" hint="Сон поставим на это время, остаток дня пересоберём">
          <input id="travel-at" type="time" step={300} className={inputClass} value={at} onChange={(e) => setAt(e.target.value)} />
        </Field>
        <Field label="Сколько минут ребёнок спит на выезде" htmlFor="travel-min" hint="Кратно 5 мин, от 5 до 480">
          <input id="travel-min" className={inputClass} inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </Field>
        {invalid ? <p className="text-[14px] text-[var(--warn)]">проверьте время и длительность</p> : null}
        <button type="submit" disabled={invalid} className="tap min-h-[48px] rounded-xl bg-[var(--accent)] text-[16px] text-[var(--accent-ink)] disabled:opacity-60">
          Пересобрать день
        </button>
      </form>
    </Modal>
  )
}

/** Факт локальных суток — по тем же календарным окнам, что и статистика
 *  (DATA `dayWindows`, DST-безопасно). Раньше здесь был свой `полночь +
 *  86400000`, и на переходе часового пояса план расходился со статистикой (U7). */
function actualToday(sleeps: { startAt: string; endAt: string | null; kind: 'nap' | 'night' }[], now: number) {
  const first = dayWindows(now, 1)[0]
  const dayStart = first?.start ?? now
  const dayEnd = first?.end ?? now
  let total = 0
  let day = 0
  let night = 0
  let naps = 0
  for (const s of sleeps) {
    const start = Date.parse(s.startAt)
    const end = s.endAt === null ? now : Date.parse(s.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const from = Math.max(start, dayStart)
    const to = Math.min(end, dayEnd)
    const clipped = Math.max(0, Math.round((to - from) / 60_000))
    if (clipped <= 0) continue
    total += clipped
    if (s.kind === 'night') night += clipped
    else {
      day += clipped
      if (start >= dayStart && start < dayEnd) naps += 1
    }
  }
  return { total, day, night, naps }
}
