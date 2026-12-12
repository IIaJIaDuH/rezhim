import type { Block } from '../../lib/engine.ts'
import { clock } from '../../ui/format.ts'

export function DayOverview({
  blocks,
  anchorStarts,
  nowMin,
}: {
  blocks: readonly Block[]
  anchorStarts: ReadonlySet<number>
  nowMin: number
}) {
  if (blocks.length === 0) return null

  const dayStart = blocks[0]!.start
  const totalSpan = 1440

  // Map nowMin onto the day's [dayStart, dayStart + 1440) axis
  let nowOnAxis = nowMin
  if (nowOnAxis < dayStart) nowOnAxis += 1440
  const showNowPin = nowOnAxis >= dayStart && nowOnAxis <= dayStart + totalSpan
  const nowPct = Math.min(98.5, Math.max(1.5, ((nowOnAxis - dayStart) / totalSpan) * 100))

  const timedBlocks = blocks.filter((b) => b.minutes > 0)
  const feedPoints = blocks.filter((b) => b.kind === 'feed')

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const mins = ((Math.round(dayStart + t * totalSpan) % 1440) + 1440) % 1440
    return { t, label: clock(mins) }
  })

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--muted)]">
        <span>Ритм суток</span>
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[var(--color-sleep)]" aria-hidden="true" />
            факт
          </span>
          <span className="inline-flex items-center gap-1">
            <span
              className="h-2 w-2 rounded-full border border-[var(--color-sleep)] bg-[var(--tint-sleep)]"
              aria-hidden="true"
            />
            прогноз
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[var(--tint-awake)] ring-1 ring-[var(--color-awake)]/40" aria-hidden="true" />
            окно
          </span>
        </div>
      </div>

      {/* Horizontal 24h rhythm ribbon */}
      <div
        className="relative h-9 w-full rounded-2xl border border-[var(--line)] bg-[var(--surface-muted)] p-1"
        style={{ overflow: 'clip' }}
        aria-hidden="true"
      >
        <div className="relative flex h-full w-full gap-[1.5px] overflow-hidden rounded-xl">
          {timedBlocks.map((b, idx) => {
            const widthPct = Math.max(0.5, (b.minutes / totalSpan) * 100)
            const isFact = anchorStarts.has(b.start) && (b.kind === 'nap' || b.kind === 'night')
            const isSleep = b.kind === 'nap' || b.kind === 'night'
            return (
              <div
                key={`${b.kind}-${b.start}-${idx}`}
                style={{ width: `${widthPct}%` }}
                className={
                  isSleep
                    ? isFact
                      ? 'h-full rounded-sm bg-[var(--color-sleep)]'
                      : b.kind === 'night'
                        ? 'h-full rounded-sm bg-[var(--color-sleep)] opacity-60'
                        : 'h-full rounded-sm border border-dashed border-[var(--color-sleep)]/70 bg-[var(--tint-sleep)]'
                    : 'h-full rounded-sm bg-[var(--tint-awake)]'
                }
              />
            )
          })}
        </div>

        {/* Feed dots */}
        {feedPoints.map((f, idx) => {
          const pct = Math.min(98, Math.max(2, ((f.start - dayStart) / totalSpan) * 100))
          return (
            <span
              key={`feed-${f.start}-${idx}`}
              style={{ left: `${pct}%` }}
              className="absolute top-0.5 h-1.5 w-1.5 -translate-x-1/2 rounded-full bg-[var(--color-feed)]"
            />
          )
        })}

        {/* Current time indicator */}
        {showNowPin ? (
          <div
            style={{ left: `${nowPct}%` }}
            className="pointer-events-none absolute inset-y-0 flex -translate-x-1/2 flex-col items-center justify-center"
          >
            <span className="h-2 w-2 rounded-full bg-[var(--accent)] ring-2 ring-[var(--surface-modal)]" />
            <span className="h-full w-[2px] rounded-full bg-[var(--accent)]" />
          </div>
        ) : null}
      </div>

      {/* Hour axis labels */}
      <div className="flex items-center justify-between text-[11px] tabular-nums text-[var(--muted)]">
        {ticks.map((tk) => (
          <span key={tk.t}>{tk.label}</span>
        ))}
      </div>
    </div>
  )
}
