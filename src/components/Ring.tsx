import { useId, type ReactNode } from 'react'

/**
 * Кольцо окна — главный образ экрана «Сейчас». Светящийся след нарастает по
 * часовой стрелке от верхней точки; риска на 75 % — за ней окно на исходе.
 * Во сне кольцо окрашено в цвет сна и тихо «дышит», если цель сна неизвестна.
 */
export function Ring({
  progress,
  tickAt = 0.75,
  tone,
  breathing = false,
  ariaLabel,
  children,
}: {
  progress: number
  tickAt?: number | null
  tone: 'wake' | 'sleep'
  breathing?: boolean
  ariaLabel: string
  children?: ReactNode
}) {
  // Свои id градиента и фильтра: колец на странице может оказаться больше одного.
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const gradId = `ring-grad-${uid}`
  const glowId = `ring-glow-${uid}`
  const size = 280
  const c = size / 2
  const r = 116
  const len = 2 * Math.PI * r
  const p = Math.min(1, Math.max(0, progress))
  const shown = breathing ? 1 : p
  const angle = (deg: number) => ((deg - 90) * Math.PI) / 180
  const at = (fraction: number, radius = r) => ({
    x: c + radius * Math.cos(angle(fraction * 360)),
    y: c + radius * Math.sin(angle(fraction * 360)),
  })
  const knob = at(p)
  const tick = tickAt === null ? null : at(tickAt)
  const hot = tickAt !== null && p >= tickAt && !breathing
  const color = tone === 'sleep' ? 'var(--sleep)' : 'var(--accent-1)'
  const color2 = tone === 'sleep' ? 'var(--sleep-2)' : 'var(--accent-2)'

  return (
    <div className="relative mx-auto aspect-square w-full max-w-[300px]">
      {/* мягкий ореол за кольцом */}
      <div
        className="absolute inset-[12%] rounded-full blur-2xl transition-colors duration-700"
        style={{
          background: tone === 'sleep' ? 'rgb(var(--sleep-glow) / 22%)' : 'rgb(var(--glow) / 18%)',
          animation: breathing || tone === 'sleep' ? 'breathe 5s ease-in-out infinite' : undefined,
        }}
        aria-hidden="true"
      />
      <svg viewBox={`0 0 ${size} ${size}`} className="relative w-full overflow-visible" role="img" aria-label={ariaLabel}>
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" style={{ stopColor: color }} />
            <stop offset="1" style={{ stopColor: color2 }} />
          </linearGradient>
          <filter id={glowId} x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="7" />
          </filter>
        </defs>

        {/* часовые деления: 48 штрихов, как у циферблата */}
        <g stroke="var(--muted)" strokeLinecap="round" opacity="0.28">
          {Array.from({ length: 48 }, (_, i) => {
            const major = i % 4 === 0
            const a = at(i / 48, r - 20)
            const b = at(i / 48, r - (major ? 28 : 24))
            return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={major ? 1.6 : 1} />
          })}
        </g>

        <circle cx={c} cy={c} r={r} fill="none" stroke="var(--track)" strokeWidth="14" />

        {shown > 0 ? (
          <g
            transform={`rotate(-90 ${c} ${c})`}
            style={breathing ? { animation: 'breathe 5s ease-in-out infinite', transformOrigin: 'center' } : undefined}
            opacity={breathing ? 0.5 : 1}
          >
            <circle
              cx={c}
              cy={c}
              r={r}
              fill="none"
              stroke={`url(#${gradId})`}
              strokeWidth="14"
              strokeLinecap="round"
              strokeDasharray={`${len * shown} ${len}`}
              filter={`url(#${glowId})`}
              opacity="0.55"
              style={{ transition: 'stroke-dasharray 0.9s cubic-bezier(0.2, 0.8, 0.2, 1)' }}
            />
            <circle
              cx={c}
              cy={c}
              r={r}
              fill="none"
              stroke={`url(#${gradId})`}
              strokeWidth="14"
              strokeLinecap="round"
              strokeDasharray={`${len * shown} ${len}`}
              style={{ transition: 'stroke-dasharray 0.9s cubic-bezier(0.2, 0.8, 0.2, 1)' }}
            />
          </g>
        ) : null}

        {/* риска перегула: за ней окно уже истекает */}
        {tick ? (
          <circle cx={tick.x} cy={tick.y} r="5" fill="var(--bg)" stroke="var(--muted)" strokeWidth="2" opacity="0.9" />
        ) : null}

        {/* бегунок на конце следа */}
        {!breathing && p > 0 ? (
          <g style={{ transition: 'transform 0.9s cubic-bezier(0.2, 0.8, 0.2, 1)' }}>
            {hot ? (
              <circle cx={knob.x} cy={knob.y} r="15" fill={color} opacity="0.25">
                <animate attributeName="r" values="11;19;11" dur="2s" repeatCount="indefinite" />
                <animate attributeName="opacity" values="0.35;0;0.35" dur="2s" repeatCount="indefinite" />
              </circle>
            ) : null}
            <circle cx={knob.x} cy={knob.y} r="10" fill="var(--surface)" stroke={color} strokeWidth="4" />
          </g>
        ) : null}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center px-10 text-center">{children}</div>
    </div>
  )
}
