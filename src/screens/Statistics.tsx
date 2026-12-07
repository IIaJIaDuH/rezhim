import { useState } from 'react'
import type { Band } from '@rezhim/core/bands.ts'
import { statisticsFor, type DayStat, type NormStatus } from '@rezhim/core/statistics.ts'
import { Empty, ErrorView, Loading, ScreenHeader } from '../components/States.tsx'
import { NormGauge } from '../components/Gauge.tsx'
import { MoonIcon, SunIcon } from '../components/Icons.tsx'
import { clock, durationText, dayLabel, plural } from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'

const RANGES = [
  { id: 1, label: 'сегодня' },
  { id: 7, label: '7 дней' },
  { id: 30, label: '30 дней' },
] as const

export default function Statistics({ data, now }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const [range, setRange] = useState<(typeof RANGES)[number]['id']>(7)

  if (loading && !snapshot) return <Loading rows={5} />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot || !snapshot.child) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenHeader title="Статистика" />
        <Empty title="Считать пока нечего" hint="Запишите сон, кормление или подгузник — здесь появятся суммы против возрастных норм." />
      </div>
    )
  }

  // Источник правды для суток и норм — src/lib/statistics.ts (DATA). UI ничего
  // не пересчитывает сам, иначе цифры экрана и экспорта разъедутся.
  const { stat, norms, band } = statisticsFor(snapshot, now, range)
  const kicker = snapshot.child.name ? `Как спит ${snapshot.child.name}` : 'Сон против возрастных норм'

  if (stat.daysWithData === 0) {
    return (
      <div className="flex flex-col gap-5">
        <ScreenHeader title="Статистика" kicker={kicker} />
        <Ranges range={range} setRange={setRange} />
        <Empty
          title={`За последние ${range} ${plural(range, ['сутки', 'суток', 'суток'])} записей нет`}
          hint="Нормы показаны справочно. Как только появится сон, суммы встанут против них."
        />
        <Norms band={band} />
      </div>
    )
  }

  const today = stat.days[stat.days.length - 1]

  return (
    <div className="flex flex-col gap-6">
      <ScreenHeader
        title="Статистика"
        kicker={kicker}
        aside={
          <p className="pill text-[14px]">
            {stat.daysWithData} {plural(stat.daysWithData, ['сутки', 'суток', 'суток'])} с записями
          </p>
        }
      />

      <Ranges range={range} setRange={setRange} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:gap-8">
        <div className="flex flex-col gap-6">
          <section className="card flex flex-col gap-4 p-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="eyebrow">{range === 1 ? 'Сон сегодня' : 'Сон в среднем за сутки'}</p>
                <p className="num mt-1 whitespace-nowrap text-[36px] font-semibold leading-none">{durationText(stat.avgSleep)}</p>
              </div>
              <StatusBadge status={norms.total} />
            </div>
            {range > 1 ? (
              <SleepBars days={stat.days} min={band.totalMin} max={band.totalMax} now={now} />
            ) : (
              <>
                <DaySplit day={today?.day ?? 0} night={today?.night ?? 0} />
                <p className="text-[14px] text-[var(--muted)]">
                  {dayLabel(stat.days[0]?.start ?? now, now)}: сон {durationText(stat.days[0]?.sleep ?? 0)}, днём{' '}
                  {durationText(stat.days[0]?.day ?? 0)}, ночью {durationText(stat.days[0]?.night ?? 0)}
                </p>
              </>
            )}
          </section>

          <dl className="grid grid-cols-2 gap-3">
            <Stat label="сон в сутки" value={durationText(stat.avgSleep)} norm={`${band.totalMin}–${band.totalMax} мин`} status={norms.total} gauge={[stat.avgSleep, band.totalMin, band.totalMax]} />
            <Stat label="сон днём" value={durationText(stat.avgDay)} norm={`${band.dayMin}–${band.dayMax} мин`} status={norms.day} gauge={[stat.avgDay, band.dayMin, band.dayMax]} />
            <Stat label="ночь" value={durationText(stat.avgNight)} norm={`${band.nightMin}–${band.nightMax} мин`} status={norms.night} gauge={[stat.avgNight, band.nightMin, band.nightMax]} />
            <Stat label="снов в сутки" value={String(stat.avgNaps)} norm={`${band.napsMin}–${band.napsMax}`} status={norms.naps} gauge={[stat.avgNaps, band.napsMin, band.napsMax]} />
            <Stat
              label="самое длинное бодрствование"
              value={stat.medianLongestWake ? durationText(stat.medianLongestWake) : '—'}
              norm={`окно ${band.wwMin}–${band.wwMax} мин`}
              status={norms.longestWake}
              gauge={stat.medianLongestWake ? [stat.medianLongestWake, band.wwMin, band.wwMax] : undefined}
            />
            <Stat label="отбой" value={stat.avgBedtime === null ? '—' : clock(stat.avgBedtime)} norm="обычно 19:00–21:00" />
            <Stat label="кормлений в сутки" value={String(stat.avgFeeds)} norm="ориентир по возрасту" />
            <Stat label="подгузников в сутки" value={String(stat.avgDiapers)} norm="ориентир" />
          </dl>
        </div>

        <div className="flex flex-col gap-6">
          {range > 1 ? (
            <section className="card flex flex-col p-4 pb-2">
              <h2 className="pl-1 text-[17px] font-semibold tracking-tight">По суткам</h2>
              <ul className="divide-y divide-[var(--card-line)]">
                {[...stat.days].reverse().map((d) => (
                  <li key={d.start} className="flex items-center gap-3 px-1 py-2.5 text-[14px]">
                    <span className="w-[4.9rem] shrink-0 text-[13px] text-[var(--muted)]">{dayLabel(d.start, now)}</span>
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="whitespace-nowrap tabular-nums font-medium">сон {durationText(d.sleep)}</span>
                      <span className="flex h-1.5 overflow-hidden rounded-full bg-[var(--track)]" aria-hidden="true">
                        <span className="bg-[var(--sleep-2)]" style={{ width: `${Math.min(100, (d.night / Math.max(band.totalMax, 1)) * 100)}%` }} />
                        <span className="bg-[var(--sleep)]" style={{ width: `${Math.min(100, (d.day / Math.max(band.totalMax, 1)) * 100)}%` }} />
                      </span>
                    </span>
                    <span className="shrink-0 text-right tabular-nums text-[12px] text-[var(--muted)]">
                      {d.naps} {plural(d.naps, ['сон', 'сна', 'снов'])} · {d.feeds} кормл.
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <Norms band={band} />

          <p className="text-[13px] leading-relaxed text-[var(--muted)]">
            Ночь через полночь делится между сутками: запись считается по пересечению с каждым днём, поэтому суммы за 7 и 30
            дней не двойные. Нормы — ориентир по возрасту, не цель и не медицинская рекомендация.
          </p>
        </div>
      </div>
    </div>
  )
}

const WEEKDAY = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб']

/**
 * Столбцы сна по суткам: ночь снизу, день сверху, коридор нормы полосой.
 * Только образ — те же суммы текстом в «По суткам».
 */
function SleepBars({ days, min, max, now }: { days: DayStat[]; min: number; max: number; now: number }) {
  const top = Math.max(max * 1.15, ...days.map((d) => d.sleep), 1)
  const pct = (m: number) => `${Math.min(100, (m / top) * 100)}%`
  const dense = days.length > 10
  const todayKey = new Date(now).toDateString()
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      <div className="relative h-44">
        {/* коридор нормы */}
        <div
          className="absolute inset-x-0 rounded-md border-y border-dashed border-[color-mix(in_srgb,var(--ok)_55%,transparent)] bg-[color-mix(in_srgb,var(--ok)_10%,transparent)]"
          style={{ bottom: pct(min), height: `calc(${pct(max)} - ${pct(min)})` }}
        />
        <div className={`relative flex h-full items-end ${dense ? 'gap-[3px]' : 'gap-2.5'}`}>
          {days.map((d, i) => {
            const isToday = new Date(d.start).toDateString() === todayKey
            return (
              <div key={d.start} className="flex h-full flex-1 flex-col justify-end">
                <div
                  className="flex flex-col overflow-hidden rounded-t-lg rounded-b-sm [animation:rise_0.6s_cubic-bezier(0.2,0.8,0.2,1)_both]"
                  style={{ height: pct(d.sleep), animationDelay: `${i * (dense ? 15 : 45)}ms`, opacity: isToday ? 1 : 0.88 }}
                >
                  <span className="bg-gradient-to-b from-[var(--sleep)] to-[color-mix(in_srgb,var(--sleep)_80%,var(--sleep-2))]" style={{ flex: d.day || 0.0001 }} />
                  <span className="bg-[var(--sleep-2)]" style={{ flex: d.night || 0.0001 }} />
                </div>
              </div>
            )
          })}
        </div>
      </div>
      <div className={`flex text-[11px] tabular-nums text-[var(--muted)] ${dense ? 'gap-[3px]' : 'gap-2.5'}`}>
        {days.map((d, i) => {
          const date = new Date(d.start)
          const label = dense ? (i % 5 === 0 || i === days.length - 1 ? String(date.getDate()) : '') : WEEKDAY[date.getDay()]
          return (
            <span key={d.start} className="flex-1 text-center">
              {label}
            </span>
          )
        })}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-[var(--muted)]">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--sleep)]" /> днём
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--sleep-2)]" /> ночью
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-3.5 rounded-sm border border-dashed border-[var(--ok)]" /> норма {min}–{max} мин
        </span>
      </div>
    </div>
  )
}

/** День и ночь одной полосой — пропорция сна за сегодня. */
function DaySplit({ day, night }: { day: number; night: number }) {
  const total = day + night
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      <div className="flex h-4 gap-1 overflow-hidden rounded-full bg-[var(--track)]">
        {total > 0 ? (
          <>
            <span className="rounded-full bg-[var(--sleep-2)]" style={{ flex: night || 0.0001 }} />
            <span className="rounded-full bg-[var(--sleep)]" style={{ flex: day || 0.0001 }} />
          </>
        ) : null}
      </div>
      <div className="flex justify-between text-[13px] text-[var(--muted)]">
        <span className="flex items-center gap-1.5">
          <MoonIcon size={15} className="text-[var(--sleep-2)]" /> ночью
        </span>
        <span className="flex items-center gap-1.5">
          днём <SunIcon size={15} className="text-[var(--sleep)]" />
        </span>
      </div>
    </div>
  )
}

function StatusBadge({ status }: { status: NormStatus }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-medium ${
        status === 'in' ? 'bg-[color-mix(in_srgb,var(--ok)_14%,transparent)]' : 'bg-[var(--accent-soft)]'
      }`}
    >
      <span className="h-2 w-2 rounded-full" style={{ background: status === 'in' ? 'var(--ok)' : 'var(--accent-1)' }} aria-hidden="true" />
      {STATUS_WORD[status]}
    </span>
  )
}

function Ranges({
  range,
  setRange,
}: {
  range: (typeof RANGES)[number]['id']
  setRange: (value: (typeof RANGES)[number]['id']) => void
}) {
  return (
    <div className="seg" role="group" aria-label="Диапазон">
      {RANGES.map((r) => (
        <button
          key={r.id}
          type="button"
          onClick={() => setRange(r.id)}
          aria-pressed={range === r.id}
          className="tap"
        >
          {r.label}
        </button>
      ))}
    </div>
  )
}

/** Статус против нормы — слово, а не цвет: расхождение не считается ошибкой
 *  (ТЗ §5.3), поэтому никакой красной подсветки. */
const STATUS_WORD: Record<NormStatus, string> = {
  below: 'ниже нормы',
  in: 'в норме',
  above: 'выше нормы',
}

function Stat({
  label,
  value,
  norm,
  status,
  gauge,
}: {
  label: string
  value: string
  norm: string
  status?: NormStatus
  gauge?: [number, number, number]
}) {
  return (
    <div className="card flex flex-col p-4">
      <dt className="flex items-start justify-between gap-2 text-[13px] leading-snug text-[var(--muted)]">
        {label}
        {status ? (
          <span
            className="mt-1 h-2 w-2 shrink-0 rounded-full"
            style={{ background: status === 'in' ? 'var(--ok)' : 'var(--accent-1)' }}
            aria-hidden="true"
          />
        ) : null}
      </dt>
      <dd className="num mt-1 whitespace-nowrap text-[21px] font-semibold">{value}</dd>
      <dd className="mt-auto text-[12px] leading-snug text-[var(--muted)]">
        {gauge ? <NormGauge value={gauge[0]} min={gauge[1]} max={gauge[2]} /> : null}
        норма {norm}
        {status ? ` · ${STATUS_WORD[status]}` : ''}
      </dd>
    </div>
  )
}

function Norms({ band }: { band: Band }) {
  const items = [
    `окно ${band.wwMin}–${band.wwMax} мин`,
    `${band.napsMin}–${band.napsMax} ${plural(band.napsMax, ['сон', 'сна', 'снов'])}`,
    `днём ${band.dayMin}–${band.dayMax} мин`,
    `ночь ${band.nightMin}–${band.nightMax} мин`,
    `всего ${band.totalMin}–${band.totalMax} мин`,
  ]
  return (
    <section className="flex flex-col gap-3">
      <h2 className="eyebrow">Нормы возраста</h2>
      <p className="flex flex-wrap gap-2 text-[14px] text-[var(--muted)]">
        {items.map((item, i) => (
          <span key={item} className="pill tabular-nums">
            {item}
            {i < items.length - 1 ? <span className="sr-only"> · </span> : null}
          </span>
        ))}
      </p>
    </section>
  )
}
