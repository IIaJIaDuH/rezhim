import { useId, useMemo, useState } from 'react'
import type { Band } from '../../lib/bands.ts'
import type { DayStat } from '../../lib/statistics.ts'
import { dayLabel, durationText, plural } from '../../ui/format.ts'

const WEEKDAYS = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб']

function shortDayTick(ms: number, count: number, index: number): string {
  const d = new Date(ms)
  if (count <= 7) return WEEKDAYS[d.getDay()] ?? ''
  if (index === 0 || index === count - 1 || index % 7 === 0) return String(d.getDate())
  return ''
}

export function SleepChart({
  days,
  band,
  now,
}: {
  days: readonly DayStat[]
  band: Band
  now: number
}) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const defaultIdx = useMemo(() => {
    for (let i = days.length - 1; i >= 0; i--) {
      const d = days[i]!
      if (d.sleep > 0 || d.feeds > 0 || d.diapers > 0) return i
    }
    return Math.max(0, days.length - 1)
  }, [days])

  const [selectedIdx, setSelectedIdx] = useState<number | null>(null)
  const activeIdx = selectedIdx !== null && selectedIdx < days.length ? selectedIdx : defaultIdx
  const active = days[activeIdx]

  const width = 320
  const height = 148
  const padX = 10
  const padTop = 14
  const padBottom = 22
  const chartH = height - padTop - padBottom
  const chartW = width - padX * 2

  const maxMinutes = Math.max(
    band.totalMax * 1.08,
    ...days.map((d) => d.sleep),
    600,
  )

  const yFor = (min: number) => padTop + chartH - (Math.min(maxMinutes, Math.max(0, min)) / maxMinutes) * chartH
  const normTop = yFor(band.totalMax)
  const normBottom = yFor(band.totalMin)

  const step = chartW / Math.max(1, days.length)
  const barW = days.length <= 7 ? Math.min(26, step * 0.56) : Math.max(4.5, step * 0.65)

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="eyebrow">Продолжительность сна</span>
        <div className="flex items-center gap-3 text-[11.5px] font-medium text-[var(--muted)]">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[var(--color-sleep)]" aria-hidden="true" />
            ночь
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[var(--color-awake)]" aria-hidden="true" />
            день
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 rounded-sm bg-[var(--accent-soft)]" aria-hidden="true" />
            норма
          </span>
        </div>
      </div>

      {active ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--surface-muted)] px-3.5 py-2 text-[13px]">
          <span className="font-semibold capitalize text-[var(--ink)]">{dayLabel(active.start, now)}</span>
          {active.sleep === 0 && active.feeds === 0 && active.diapers === 0 ? (
            <span className="text-[var(--muted)]">записей за этот день нет</span>
          ) : (
            <span className="tabular-nums text-[var(--muted)]">
              <strong className="font-semibold text-[var(--ink)]">{durationText(active.sleep)}</strong> · ночь{' '}
              {durationText(active.night)} · день {durationText(active.day)} · {active.naps}{' '}
              {plural(active.naps, ['сон', 'сна', 'снов'])}
            </span>
          )}
        </div>
      ) : null}

      <div className="w-full" style={{ overflow: 'clip' }}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-auto w-full select-none"
          role="img"
          aria-label={`График длительности сна за ${days.length} суток`}
        >
          <defs>
            <linearGradient id={`sleep-night-${uid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-sleep)" stopOpacity="0.95" />
              <stop offset="100%" stopColor="var(--color-sleep)" stopOpacity="0.72" />
            </linearGradient>
            <linearGradient id={`sleep-day-${uid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-awake)" stopOpacity="0.9" />
              <stop offset="100%" stopColor="var(--color-awake)" stopOpacity="0.65" />
            </linearGradient>
          </defs>

          {/* Soft age-norm corridor band */}
          <rect
            x={padX}
            y={normTop}
            width={chartW}
            height={Math.max(2, normBottom - normTop)}
            rx="4"
            fill="var(--accent)"
            opacity="0.09"
          />
          <line
            x1={padX}
            y1={normTop}
            x2={padX + chartW}
            y2={normTop}
            stroke="var(--accent)"
            strokeWidth="0.75"
            strokeDasharray="3 3"
            opacity="0.35"
          />
          <line
            x1={padX}
            y1={padTop + chartH}
            x2={padX + chartW}
            y2={padTop + chartH}
            stroke="var(--line)"
            strokeWidth="1"
          />

          {days.map((d, i) => {
            const cx = padX + step * (i + 0.5)
            const x = cx - barW / 2
            const hasEntries = d.sleep > 0 || d.feeds > 0 || d.diapers > 0
            const selected = i === activeIdx
            const totalH = (Math.min(maxMinutes, d.sleep) / maxMinutes) * chartH
            const nightH = d.sleep > 0 ? (d.night / d.sleep) * totalH : 0
            const dayH = Math.max(0, totalH - nightH)
            const baseBottom = padTop + chartH
            const nightY = baseBottom - nightH
            const dayY = nightY - dayH
            const tick = shortDayTick(d.start, days.length, i)

            return (
              <g
                key={d.start}
                onClick={() => setSelectedIdx(i)}
                className="cursor-pointer"
              >
                {/* Invisible wider tap target */}
                <rect x={padX + step * i} y={padTop} width={step} height={chartH + padBottom} fill="transparent" />

                {selected ? (
                  <rect
                    x={x - 3}
                    y={padTop}
                    width={barW + 6}
                    height={chartH}
                    rx={Math.min(8, (barW + 6) / 2)}
                    fill="var(--accent)"
                    opacity="0.08"
                  />
                ) : null}

                {!hasEntries ? (
                  <circle cx={cx} cy={baseBottom - 4} r={days.length <= 7 ? 2.4 : 1.6} fill="var(--muted)" opacity="0.35" />
                ) : d.sleep === 0 ? (
                  <rect x={x} y={baseBottom - 2} width={barW} height={2} rx={1} fill="var(--muted)" opacity="0.5" />
                ) : (
                  <g opacity={selected ? 1 : 0.84}>
                    {nightH > 0 ? (
                      <rect
                        x={x}
                        y={nightY}
                        width={barW}
                        height={Math.max(2, nightH)}
                        rx={dayH <= 0.5 ? Math.min(6, barW / 2) : 2}
                        fill={`url(#sleep-night-${uid})`}
                      />
                    ) : null}
                    {dayH > 0.5 ? (
                      <rect
                        x={x}
                        y={dayY}
                        width={barW}
                        height={Math.max(2, dayH)}
                        rx={Math.min(6, barW / 2)}
                        fill={`url(#sleep-day-${uid})`}
                      />
                    ) : null}
                  </g>
                )}

                {tick ? (
                  <text
                    x={cx}
                    y={height - 5}
                    textAnchor="middle"
                    fontSize="10"
                    fontWeight={selected ? '700' : '500'}
                    fill={selected ? 'var(--ink)' : 'var(--muted)'}
                  >
                    {tick}
                  </text>
                ) : null}
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}
