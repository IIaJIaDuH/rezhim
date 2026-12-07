import { useMemo, useState } from 'react'
import { correctedAgeDays } from '@rezhim/core/age.ts'
import { SHORT_NAP_MIN, bandFor } from '@rezhim/core/bands.ts'
import { bedtimeBounds, compensate, cycleMode, dayAnchors, planWarnings, type Block, type Entry, type PlanInput } from '@rezhim/core/engine.ts'
import { historyOf } from '../lib/dayPlan.ts'
import { dayWindows } from '@rezhim/core/statistics.ts'
import { useNotificationRuntime } from '../components/NotificationRuntime.tsx'
import { Empty, ErrorView, Loading, ScreenHeader } from '../components/States.tsx'
import { NormGauge } from '../components/Gauge.tsx'
import { CarIcon, MoonIcon, SparkIcon, SunIcon } from '../components/Icons.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { clock, clockOnAxis, durationText, errorMessage, parseHHMM, plural, ruDate, toHHMM } from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'

const LABEL = { wake: 'бодрствование', nap: 'сон', feed: 'кормление', night: 'ночь' } as const
const TONE = { wake: 't-wake', nap: 't-sleep', feed: 't-feed', night: 't-sleep' } as const
const buttonClass = 'tap btn text-[16px]'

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
      <div className="flex flex-col gap-5">
        <ScreenHeader title="План" kicker={`Сегодня, ${ruDate(now)}`} />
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
      <div className="flex flex-col gap-5">
        <ScreenHeader title="План" kicker={`Сегодня, ${ruDate(now)}`} />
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
      <div className="flex flex-col gap-5">
        <ScreenHeader title="План" kicker={`Сегодня, ${ruDate(now)}`} />
        <Empty title="План этих суток не построить" hint={`${dayPlan.error}. Поправьте «Настройки» или запишите сон.`} />
      </div>
    )
  }
  const resolved = dayPlan.plan
  if (resolved === null) {
    return (
      <div className="flex flex-col gap-5">
        <ScreenHeader title="План" kicker={`Сегодня, ${ruDate(now)}`} />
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

  const nightStart = blocks.find((b) => b.kind === 'night')?.start ?? parseHHMM(child.bedtime)
  const dayNaps = blocks.filter((b) => b.kind === 'nap' && b.minutes > 0)
  const dayNapMinutes = dayNaps.reduce((sum, b) => sum + b.minutes, 0)

  return (
    <div className="flex flex-col gap-6">
      <ScreenHeader
        title="План"
        kicker={`Сегодня, ${ruDate(now)}`}
        aside={
          <p className="pill min-w-0 text-[14px]">
            <SunIcon size={16} className="text-[var(--accent)]" />
            подъём {Number.isFinite(anchors.riseAt) ? clockOnAxis(anchors.riseAt) : toHHMM(parseHHMM(child.riseTime))} · отбой{' '}
            {clockOnAxis(nightStart)}
            <MoonIcon size={16} className="text-[var(--sleep)]" />
          </p>
        }
      />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:gap-8">
        <div className="flex flex-col gap-6">
          <section className="card flex flex-col gap-4 p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="eyebrow">Ваш день</p>
                <p className="mt-1 text-[20px] font-semibold tracking-tight">
                  {dayNaps.length} {plural(dayNaps.length, ['сон', 'сна', 'снов'])} · {durationText(dayNapMinutes)} днём
                </p>
              </div>
              <span className="bubble t-sleep" aria-hidden="true">
                <SparkIcon size={20} />
              </span>
            </div>
            <DayStrip blocks={blocks} nowMin={nowMin} nightStart={nightStart} />
            <p className="text-[13px] leading-relaxed text-[var(--muted)]">
              Факт суток стал якорем: {anchors.blocks.length} {plural(anchors.blocks.length, ['сон', 'сна', 'снов'])} уже в плане,
              остаток подстроен под них. Все времена кратны 5 мин.
            </p>
          </section>

          {warnings.length > 0 ? (
            <ul className="card flex flex-col gap-1.5 p-4 text-[14px] text-[var(--muted)]">
              {warnings.map((warning) => (
                <li key={warning} className="flex gap-2">
                  <span aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
                  {warning}
                </li>
              ))}
            </ul>
          ) : null}

          {choice !== null ? (
            <div className="card rise flex flex-wrap items-center gap-3 p-3 pl-4">
              <span className="bubble t-wake" aria-hidden="true">
                <SparkIcon size={18} />
              </span>
              <p className="min-w-[10rem] flex-1 text-[15px]">применено: {choice.label}</p>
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

          <section className="flex flex-col gap-3">
            <h2 className="eyebrow">Факт сегодня</h2>
            <dl className="grid grid-cols-2 gap-3">
              <Stat label="сон всего" value={durationText(actual.total)} minutes={actual.total} min={band.totalMin} max={band.totalMax} norm={`${band.totalMin}–${band.totalMax} мин`} />
              <Stat label="сон днём" value={durationText(actual.day)} minutes={actual.day} min={band.dayMin} max={band.dayMax} norm={`${band.dayMin}–${band.dayMax} мин`} />
              <Stat label="ночь" value={durationText(actual.night)} minutes={actual.night} min={band.nightMin} max={band.nightMax} norm={`${band.nightMin}–${band.nightMax} мин`} />
              <Stat label="снов днём" value={String(actual.naps)} minutes={actual.naps} min={band.napsMin} max={band.napsMax} norm={`${band.napsMin}–${band.napsMax}`} />
            </dl>
            <p className="text-[13px] text-[var(--muted)]">
              расхождение факта с планом — не ошибка. Коридор отбоя по возрасту: {clockOnAxis(bounds.earliest)}–{clockOnAxis(bounds.latest)}.
            </p>
          </section>
        </div>

        <section className="card flex flex-col gap-2 p-4 pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2 pl-1">
            <h2 className="text-[17px] font-semibold tracking-tight">Сутки</h2>
            <button type="button" onClick={() => setTravelOpen(true)} className={`${buttonClass} !rounded-full !px-4`}>
              <CarIcon size={18} className="text-[var(--accent)]" />
              Выезд
            </button>
          </div>
          <ol className="timeline">
            {blocks.map((b, i) => {
              const canSkip = b.kind === 'nap' && b.minutes > 0 && skippable.has(b.start) && choice?.kind !== 'skip-nap'
              const end = b.start + b.minutes
              const isNow = b.kind !== 'feed' && b.start <= nowMin && nowMin < end
              const isPast = !isNow && (b.kind === 'feed' ? b.start < nowMin : end <= nowMin)
              const isFact = anchors.blocks.some((a) => a.start === b.start && a.kind === 'nap')
              return (
                <li
                  key={`${b.kind}-${b.start}-${i}`}
                  className={`${TONE[b.kind]} ${isNow ? 'is-now' : ''} ${isPast ? 'is-past' : ''} grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 sm:gap-x-3 ${b.kind === 'feed' ? 'py-1.5' : 'py-2.5'}`}
                >
                  <span className={`w-[3.4rem] tabular-nums text-[13px] leading-tight ${isNow ? 'font-semibold text-[var(--ink)]' : 'text-[var(--muted)]'}`}>
                    {b.kind === 'feed' ? (
                      clockOnAxis(b.start)
                    ) : (
                      <>
                        {clockOnAxis(b.start)}–<wbr />
                        <span className="opacity-75">{clockOnAxis(end)}</span>
                      </>
                    )}
                  </span>
                  <span
                    className={`min-w-0 break-words ${b.kind === 'feed' ? 'text-[14px] text-[var(--muted)]' : 'text-[14px] sm:text-[15px]'} ${isNow ? 'text-[var(--accent)]' : ''} ${b.kind === 'nap' || b.kind === 'night' ? 'font-medium' : ''}`}
                  >
                    {LABEL[b.kind]}
                    {b.regression ? <span className="text-[13px] font-normal text-[var(--muted)]"> · окна короче</span> : null}
                    {isFact ? <span className="text-[13px] font-normal text-[var(--sleep)]"> · факт</span> : null}
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1 tabular-nums text-[12.5px] text-[var(--muted)]">
                    {b.minutes > 0 ? durationText(b.minutes) : '·'}
                    {canSkip ? (
                      <button
                        type="button"
                        className="tap rounded-full bg-[var(--accent-soft)] px-3 text-[13px] font-medium text-[var(--accent)] transition-transform active:scale-95"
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
      </div>

      {note ? (
        <p className="pill self-start text-[var(--warn)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="text-center text-[13px] text-[var(--muted)]">План — подсказка: он пересобирается после каждого записанного сна и не считает расхождение ошибкой.</p>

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

/**
 * Полоса дня: от подъёма до часа после отбоя. Сны — цветом сна, кормления —
 * точками сверху, «сейчас» — вертикальная нить. Только образ: тот же план
 * текстом — в списке «Сутки».
 */
function DayStrip({ blocks, nowMin, nightStart }: { blocks: Block[]; nowMin: number; nightStart: number }) {
  const from = blocks[0]?.start ?? 0
  const to = Math.max(from + 60, nightStart + 60)
  const span = to - from
  const pct = (m: number) => `${((Math.min(to, Math.max(from, m)) - from) / span) * 100}%`
  const hours: number[] = []
  for (let h = Math.ceil(from / 180) * 180; h <= to; h += 180) hours.push(h)
  const showNow = nowMin >= from && nowMin <= to

  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      <div className="relative h-3">
        {blocks
          .filter((b) => b.kind === 'feed' && b.start >= from && b.start <= to)
          .map((b) => (
            <span
              key={`f-${b.start}`}
              className="absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--feed)]"
              style={{ left: pct(b.start) }}
            />
          ))}
      </div>
      <div className="relative h-11 overflow-hidden rounded-2xl bg-[var(--track)]">
        {blocks
          .filter((b) => (b.kind === 'nap' || b.kind === 'night') && b.minutes > 0 && b.start < to)
          .map((b) => (
            <span
              key={`s-${b.start}`}
              className="absolute inset-y-1 rounded-xl"
              style={{
                left: pct(b.start),
                width: `calc(${pct(b.start + b.minutes)} - ${pct(b.start)})`,
                background:
                  b.kind === 'night'
                    ? 'linear-gradient(90deg, var(--sleep-2), color-mix(in srgb, var(--sleep-2) 30%, transparent))'
                    : 'linear-gradient(135deg, var(--sleep), var(--sleep-2))',
                opacity: b.start + b.minutes <= nowMin ? 0.55 : 1,
              }}
            />
          ))}
        {showNow ? (
          <>
            <span className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-[var(--ink)]" style={{ left: pct(nowMin) }} />
            <span className="absolute top-0 h-2 w-2 -translate-x-1/2 rounded-full bg-[var(--ink)]" style={{ left: pct(nowMin) }} />
          </>
        ) : null}
      </div>
      <div className="relative h-4 text-[11px] tabular-nums text-[var(--muted)]">
        {hours.filter((h) => h - from > span * 0.05 && to - h > span * 0.05).map((h) => (
          <span key={h} className="absolute -translate-x-1/2" style={{ left: pct(h) }}>
            {clock(h % 1440)}
          </span>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-[var(--muted)]">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--sleep)]" /> сон
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--track)] ring-1 ring-[var(--card-line)]" /> бодрствование
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-[var(--feed)]" /> кормление
        </span>
        {showNow ? (
          <span className="flex items-center gap-1.5">
            <span className="h-2.5 w-0.5 bg-[var(--ink)]" /> сейчас
          </span>
        ) : null}
      </div>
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
    <section className="card rise flex flex-col gap-3 border-[color-mix(in_srgb,var(--accent)_30%,var(--card-line))] p-4">
      <div className="flex items-center gap-3">
        <span className="bubble t-wake" aria-hidden="true">
          <SparkIcon size={20} />
        </span>
        <h2 className="text-[17px] font-semibold tracking-tight">Короткий сон — два выхода</h2>
      </div>
      <p className="text-[14px] text-[var(--muted)]">
        сон {durationText(base.filter((b) => b.kind === 'nap')[shortIndex]?.minutes ?? 0)} — короче {SHORT_NAP_MIN} мин. Оба варианта пересобирают остаток дня.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <button key={option.reason} type="button" className="tap tile rounded-2xl px-4 text-[16px] font-medium" onClick={() => void onPick(option.reason, option.label).catch((e) => onError(errorMessage(e)))}>
            {option.label}
          </button>
        ))}
      </div>
    </section>
  )
}

function Stat({ label, value, norm, minutes, min, max }: { label: string; value: string; norm: string; minutes: number; min: number; max: number }) {
  return (
    <div className="card p-4">
      <dt className="text-[13px] text-[var(--muted)]">{label}</dt>
      <dd className="num mt-1 whitespace-nowrap text-[21px] font-semibold">{value}</dd>
      <dd className="text-[12px] text-[var(--muted)]">
        <NormGauge value={minutes} min={min} max={max} />
        норма {norm}
      </dd>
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
        <button type="submit" disabled={invalid} className="tap primary rounded-2xl text-[17px] disabled:opacity-60">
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
