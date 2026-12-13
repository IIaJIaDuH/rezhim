import { useState } from 'react'
import type { Band } from '../lib/bands.ts'
import { statisticsFor, type NormStatus } from '../lib/statistics.ts'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
import { SleepChart } from '../components/statistics/SleepChart.tsx'
import { AppIcon, type AppIconName } from '../components/ui/AppIcon.tsx'
import { AppCard, HeroCard } from '../components/ui/Surface.tsx'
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
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">Статистика</h1>
        <Empty title="Считать пока нечего" hint="Запишите сон, кормление или подгузник — здесь появятся суммы против возрастных норм." />
      </div>
    )
  }

  // Источник правды для суток и норм — src/lib/statistics.ts (DATA).
  const { stat, norms, band } = statisticsFor(snapshot, now, range)

  if (stat.daysWithData === 0) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">Статистика</h1>
        <Ranges range={range} setRange={setRange} />
        <Empty
          title={`За последние ${range} ${plural(range, ['сутки', 'суток', 'суток'])} записей нет`}
          hint="Нормы показаны справочно. Как только появится сон, суммы встанут против них."
        />
        <Norms band={band} />
      </div>
    )
  }

  const today = stat.days[0]
  const todayTotal = today?.sleep ?? 0
  const todayNightPct = todayTotal > 0 ? Math.round(((today?.night ?? 0) / todayTotal) * 100) : 0
  const maxDaySleep = Math.max(1, ...stat.days.map((d) => d.sleep), band.totalMax)

  return (
    <div className="flex flex-col gap-4 sm:gap-5">
      <header className="flex flex-wrap items-center justify-between gap-2.5 px-0.5 pr-16 sm:pr-24">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight text-[var(--ink)]">Статистика</h1>
        <span className="glass-surface rounded-full px-3 py-1 text-[12.5px] font-medium tabular-nums text-[var(--muted)]">
          {stat.daysWithData} {plural(stat.daysWithData, ['сутки', 'суток', 'суток'])} с записями
        </span>
      </header>

      <Ranges range={range} setRange={setRange} />

      {/* График / обзор сна */}
      <HeroCard className="flex flex-col gap-3 !p-4 sm:!p-5">
        {range > 1 ? (
          <SleepChart days={stat.days} band={band} now={now} />
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="eyebrow">Сон сегодня</span>
              <span className="text-[22px] font-bold tabular-nums text-[var(--ink)]">{durationText(todayTotal)}</span>
            </div>
            <div className="flex h-4 w-full overflow-hidden rounded-full bg-[var(--surface-muted)] p-0.5">
              {todayTotal > 0 ? (
                <>
                  <div
                    style={{ width: `${todayNightPct}%` }}
                    className="h-full rounded-l-full bg-[var(--color-sleep)]"
                    aria-hidden="true"
                  />
                  <div
                    style={{ width: `${100 - todayNightPct}%` }}
                    className="h-full rounded-r-full bg-[var(--color-awake)]"
                    aria-hidden="true"
                  />
                </>
              ) : null}
            </div>
            <p className="text-[14px] text-[var(--muted)]">
              {dayLabel(today?.start ?? now, now)}: сон {durationText(today?.sleep ?? 0)}, днём{' '}
              {durationText(today?.day ?? 0)}, ночью {durationText(today?.night ?? 0)}
            </p>
          </div>
        )}
      </HeroCard>

      {/* Карточки ключевых метрик: прямые div внутри dl для E2E */}
      <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
        <Stat
          icon="moon"
          tone="sleep"
          label="сон в сутки"
          value={durationText(stat.avgSleep)}
          norm={`${band.totalMin}–${band.totalMax} мин`}
          status={norms.total}
        />
        <Stat
          icon="sun"
          tone="awake"
          label="сон днём"
          value={durationText(stat.avgDay)}
          norm={`${band.dayMin}–${band.dayMax} мин`}
          status={norms.day}
        />
        <Stat
          icon="stars"
          tone="sleep"
          label="ночь"
          value={durationText(stat.avgNight)}
          norm={`${band.nightMin}–${band.nightMax} мин`}
          status={norms.night}
        />
        <Stat
          icon="barChart"
          tone="sleep"
          label="снов в сутки"
          value={String(stat.avgNaps)}
          norm={`${band.napsMin}–${band.napsMax}`}
          status={norms.naps}
        />
        <Stat
          icon="clock"
          tone="awake"
          label="самое длинное окно"
          value={stat.medianLongestWake ? durationText(stat.medianLongestWake) : '—'}
          norm={`окно ${band.wwMin}–${band.wwMax} мин`}
          status={norms.longestWake}
        />
        <Stat
          icon="sunset"
          tone="sleep"
          label="отбой"
          value={stat.avgBedtime === null ? '—' : clock(stat.avgBedtime)}
          norm="обычно 19:00–21:00"
        />
        <Stat
          icon="bottle"
          tone="feed"
          label="кормлений в сутки"
          value={String(stat.avgFeeds)}
          norm="ориентир по возрасту"
        />
        <Stat
          icon="diaper"
          tone="diaper"
          label="подгузников в сутки"
          value={String(stat.avgDiapers)}
          norm="ориентир"
        />
      </dl>

      {range > 1 ? (
        <AppCard className="flex flex-col gap-2.5 !p-4">
          <h2 className="eyebrow">По суткам</h2>
          <ul className="divide-y divide-[var(--line)]">
            {[...stat.days].reverse().map((d) => {
              const barPct = Math.min(100, Math.round((d.sleep / maxDaySleep) * 100))
              return (
                <li key={d.start} className="flex flex-col gap-1.5 py-2.5 text-[14px]">
                  <div className="flex items-baseline gap-3">
                    <span className="w-[5.5rem] shrink-0 capitalize text-[var(--muted)]">{dayLabel(d.start, now)}</span>
                    <span className="flex-1 font-medium tabular-nums text-[var(--ink)]">сон {durationText(d.sleep)}</span>
                    <span className="shrink-0 tabular-nums text-[13px] text-[var(--muted)]">
                      {d.naps} {plural(d.naps, ['сон', 'сна', 'снов'])} · {d.feeds} кормл.
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]" aria-hidden="true">
                    <div
                      style={{ width: `${barPct}%` }}
                      className="h-full rounded-full bg-[var(--color-sleep)] opacity-75"
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        </AppCard>
      ) : null}

      <Norms band={band} />

      <p className="px-1 text-center text-[13px] text-[var(--muted)]">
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
    <div className="grid grid-cols-3 gap-2" role="group" aria-label="Диапазон">
      {RANGES.map((r) => (
        <button
          key={r.id}
          type="button"
          onClick={() => setRange(r.id)}
          aria-pressed={range === r.id}
          className="tap tile rounded-2xl text-[14px] font-medium text-[var(--muted)] aria-pressed:font-semibold aria-pressed:text-[var(--ink)]"
        >
          {r.label}
        </button>
      ))}
    </div>
  )
}

const STATUS_WORD: Record<NormStatus, string> = {
  below: 'ниже нормы',
  in: 'в норме',
  above: 'выше нормы',
}

function Stat({
  icon,
  tone,
  label,
  value,
  norm,
  status,
}: {
  icon: AppIconName
  tone: 'sleep' | 'awake' | 'feed' | 'diaper'
  label: string
  value: string
  norm: string
  status?: NormStatus
}) {
  const badgeClass =
    tone === 'sleep'
      ? 'bg-[var(--tint-sleep)] text-[var(--color-sleep)]'
      : tone === 'feed'
        ? 'bg-[var(--tint-feed)] text-[var(--color-feed)]'
        : tone === 'diaper'
          ? 'bg-[var(--tint-diaper)] text-[var(--color-diaper)]'
          : 'bg-[var(--tint-awake)] text-[var(--color-awake)]'

  return (
    <div className="glass-surface flex flex-col justify-between gap-1.5 rounded-[20px] p-3.5">
      <div className="flex items-start justify-between gap-2">
        <dt className="min-w-0 [overflow-wrap:anywhere] text-[13px] font-medium leading-snug text-[var(--muted)]">{label}</dt>
        <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${badgeClass}`} aria-hidden="true">
          <AppIcon name={icon} className="h-3.5 w-3.5" />
        </span>
      </div>
      <dd className="text-[22px] font-bold tabular-nums text-[var(--ink)]">{value}</dd>
      <dd className="text-[12px] leading-snug text-[var(--muted)]">
        норма {norm}
        {status ? ` · ${STATUS_WORD[status]}` : ''}
      </dd>
    </div>
  )
}

function Norms({ band }: { band: Band }) {
  return (
    <AppCard className="flex flex-col gap-1.5 !p-4">
      <h2 className="eyebrow">Нормы возраста</h2>
      <p className="text-[13.5px] leading-relaxed text-[var(--muted)]">
        окно {band.wwMin}–{band.wwMax} мин · {band.napsMin}–{band.napsMax} {plural(band.napsMax, ['сон', 'сна', 'снов'])} ·
        днём {band.dayMin}–{band.dayMax} мин · ночь {band.nightMin}–{band.nightMax} мин · всего{' '}
        {band.totalMin}–{band.totalMax} мин
      </p>
    </AppCard>
  )
}
