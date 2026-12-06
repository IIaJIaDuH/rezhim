import { useId } from 'react'

/** Дуга окна: главный образ экрана «Сейчас». Тёплый след нарастает к риске 75 %. */
export function Arc({
  progress,
  tickAt = 0.75,
  ariaLabel,
}: {
  progress: number
  tickAt?: number
  ariaLabel: string
}) {
  // Свой id у каждого градиента: дуг на странице может оказаться больше одной.
  const fadeId = `arc-fade-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`
  const r = 92
  const cx = 100
  const cy = 106
  const len = Math.PI * r
  const p = Math.min(1, Math.max(0, progress))
  const angle = Math.PI * tickAt
  const tx = cx - r * Math.cos(angle)
  const ty = cy - r * Math.sin(angle)
  const hot = p >= tickAt

  return (
    <div className="w-full max-w-[300px]">
      <svg viewBox="0 0 200 118" className="w-full" role="img" aria-label={ariaLabel}>
        <defs>
          <linearGradient id={fadeId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" style={{ stopColor: 'var(--accent)', stopOpacity: 0.65 }} />
            <stop offset="1" style={{ stopColor: 'var(--accent)', stopOpacity: 1 }} />
          </linearGradient>
        </defs>
        <path
          d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`}
          fill="none"
          stroke="var(--line)"
          strokeWidth="8"
          strokeLinecap="round"
        />
        <path
          d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`}
          fill="none"
          stroke={`url(#${fadeId})`}
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={`${len * p} ${len}`}
        />
        {/* риска перегула: за ней окно уже истекло */}
        <line x1={tx} y1={ty} x2={cx} y2={cy} stroke="var(--muted)" strokeWidth="1" strokeDasharray="2 4" opacity="0.7" />
        <circle cx={tx} cy={ty} r="4" fill="var(--bg)" stroke="var(--muted)" strokeWidth="1.5" />
        {hot ? <circle cx={cx} cy={cy} r="4" fill="var(--accent)" /> : null}
      </svg>
    </div>
  )
}
