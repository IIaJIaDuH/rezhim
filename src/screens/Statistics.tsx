import { useState } from 'react'
import type { Band } from '../lib/bands.ts'
import { statisticsFor, type NormStatus } from '../lib/statistics.ts'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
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
        <h1 className="text-[22px] font-medium">Статистика</h1>
        <Empty title="Считать пока нечего" hint="Запишите сон, кормление или подгузник — здесь появятся суммы против возрастных норм." />
      </div>
    )
  }

  // Источник правды для суток и норм — src/lib/statistics.ts (DATA). UI ничего
  // не пересчитывает сам, иначе цифры экрана и экспорта разъедутся.
  const { stat, norms, band } = statisticsFor(snapshot, now, range)

  if (stat.daysWithData === 0) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium">Статистика</h1>
        <Ranges range={range} setRange={setRange} />
        <Empty
          title={`За последние ${range} ${plural(range, ['сутки', 'суток', 'суток'])} записей нет`}
          hint="Нормы показаны справочно. Как только появится сон, суммы встанут против них."
        />
        <Norms band={band} />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-[22px] font-medium">Статистика</h1>
        <p className="text-[14px] text-[var(--muted)]">
          {stat.daysWithData} {plural(stat.daysWithData, ['сутки', 'суток', 'суток'])} с записями
        </p>
      </header>

      <Ranges range={range} setRange={setRange} />

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Stat
          label="сон в сутки"
          value={durationText(stat.avgSleep)}
          norm={`${band.totalMin}–${band.totalMax} мин`}
          status={norms.total}
        />
        <Stat label="сон днём" value={durationText(stat.avgDay)} norm={`${band.dayMin}–${band.dayMax} мин`} status={norms.day} />
        <Stat label="ночь" value={durationText(stat.avgNight)} norm={`${band.nightMin}–${band.nightMax} мин`} status={norms.night} />
        <Stat label="снов в сутки" value={String(stat.avgNaps)} norm={`${band.napsMin}–${band.napsMax}`} status={norms.naps} />
        <Stat
          label="самое длинное бодрствование"
          value={stat.medianLongestWake ? durationText(stat.medianLongestWake) : '—'}
          norm={`окно ${band.wwMin}–${band.wwMax} мин`}
          status={norms.longestWake}
        />
        <Stat label="отбой" value={stat.avgBedtime === null ? '—' : clock(stat.avgBedtime)} norm="обычно 19:00–21:00" />
        <Stat label="кормлений в сутки" value={String(stat.avgFeeds)} norm="ориентир по возрасту" />
        <Stat label="подгузников в сутки" value={String(stat.avgDiapers)} norm="ориентир" />
      </dl>

      {range > 1 ? (
        <section className="flex flex-col gap-1 border-t border-[var(--line)] pt-4">
          <h2 className="text-[16px] font-medium">По суткам</h2>
          <ul className="divide-y divide-[var(--line)]">
            {[...stat.days].reverse().map((d) => (
              <li key={d.start} className="flex items-baseline gap-3 py-2 text-[14px]">
                <span className="w-[6rem] shrink-0 text-[var(--muted)]">{dayLabel(d.start, now)}</span>
                <span className="flex-1 tabular-nums">сон {durationText(d.sleep)}</span>
                <span className="shrink-0 tabular-nums text-[var(--muted)]">
                  {d.naps} {plural(d.naps, ['сон', 'сна', 'снов'])} · {d.feeds} кормл.
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <section className="flex flex-col gap-1 border-t border-[var(--line)] pt-4">
          <h2 className="text-[16px] font-medium">Сегодня</h2>
          <p className="text-[14px] text-[var(--muted)]">
            {dayLabel(stat.days[0]?.start ?? now, now)}: сон {durationText(stat.days[0]?.sleep ?? 0)}, днём{' '}
            {durationText(stat.days[0]?.day ?? 0)}, ночью {durationText(stat.days[0]?.night ?? 0)}
          </p>
        </section>
      )}

      <Norms band={band} />

      <p className="text-[14px] text-[var(--muted)]">
        Ночь через полночь делится между сутками: запись считается по пересечению с каждым днём, поэтому суммы за 7 и 30
        дней не двойные. Нормы — ориентир по возрасту, не цель и не медицинская рекомендация.
      </p>
    </div>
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
    <div className="flex gap-2" role="group" aria-label="Диапазон">
      {RANGES.map((r) => (
        <button
          key={r.id}
          type="button"
          onClick={() => setRange(r.id)}
          aria-pressed={range === r.id}
          className="tap flex-1 rounded-xl border border-[var(--line)] text-[14px] text-[var(--muted)] aria-pressed:border-[var(--accent)] aria-pressed:text-[var(--ink)]"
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

function Stat({ label, value, norm, status }: { label: string; value: string; norm: string; status?: NormStatus }) {
  return (
    <div className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3">
      <dt className="text-[14px] text-[var(--muted)]">{label}</dt>
      <dd className="text-[22px] font-medium tabular-nums">{value}</dd>
      <dd className="text-[14px] text-[var(--muted)]">
        норма {norm}
        {status ? ` · ${STATUS_WORD[status]}` : ''}
      </dd>
    </div>
  )
}

function Norms({ band }: { band: Band }) {
  return (
    <section className="flex flex-col gap-1 border-t border-[var(--line)] pt-4">
      <h2 className="text-[16px] font-medium">Нормы возраста</h2>
      <p className="text-[14px] text-[var(--muted)]">
        окно {band.wwMin}–{band.wwMax} мин · {band.napsMin}–{band.napsMax} {plural(band.napsMax, ['сон', 'сна', 'снов'])} ·
        днём {band.dayMin}–{band.dayMax} мин · ночь {band.nightMin}–{band.nightMax} мин · всего{' '}
        {band.totalMin}–{band.totalMax} мин
      </p>
    </section>
  )
}
