import { useId, type ReactNode } from 'react'

const START_DEG = 184
const SWEEP_DEG = 188
const CX = 140
const CY = 128
const RADIUS = 102

function pointOnArc(progress: number): { x: number; y: number } {
  const p = Math.min(1, Math.max(0, progress))
  const rad = ((START_DEG - p * SWEEP_DEG) * Math.PI) / 180
  return {
    x: CX + RADIUS * Math.cos(rad),
    y: CY - RADIUS * Math.sin(rad),
  }
}

/**
 * Фирменная солнечно-лунная дуга вокруг главного таймера.
 * В бодрствовании по дуге движется светящееся солнышко; во сне дуга мягко
 * превращается в лунную со спокойным ночным свечением.
 */
export function Arc({
  progress,
  tickAt = 0.75,
  mode = 'awake',
  status = 'calm',
  ariaLabel,
  children,
}: {
  progress: number
  tickAt?: number
  mode?: 'awake' | 'sleep'
  status?: 'calm' | 'approaching' | 'overdue'
  ariaLabel: string
  children?: ReactNode
}) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const p = Math.min(1, Math.max(0, progress))
  const len = (SWEEP_DEG / 360) * 2 * Math.PI * RADIUS

  const start = pointOnArc(0)
  const end = pointOnArc(1)
  const tick = pointOnArc(tickAt)
  const orb = pointOnArc(p)
  const arcPath = `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${RADIUS} ${RADIUS} 0 1 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`

  const ticks = Array.from({ length: 9 }, (_, i) => {
    const t = i / 8
    const rad = ((START_DEG - t * SWEEP_DEG) * Math.PI) / 180
    return {
      x: CX + (RADIUS + 11) * Math.cos(rad),
      y: CY - (RADIUS + 11) * Math.sin(rad),
      active: t <= p + 0.02,
    }
  })

  const isSleep = mode === 'sleep'
  const gradStart = isSleep
    ? '#6864D8'
    : status === 'overdue'
      ? '#EE9B54'
      : '#F5B856'
  const gradMid = isSleep
    ? '#9AA8F8'
    : status === 'approaching' || status === 'overdue'
      ? '#D98670'
      : '#F09048'
  const gradEnd = isSleep
    ? '#DCE5FF'
    : status === 'approaching' || status === 'overdue'
      ? '#857BE8'
      : '#E67E45'

  return (
    <div className="relative mx-auto flex w-full max-w-[280px] flex-col items-center pt-[56px] pb-1" style={{ overflow: 'clip' }}>
      <svg
        viewBox="0 0 280 156"
        className="pointer-events-none absolute inset-x-0 top-0 h-auto w-full"
        role="img"
        aria-label={ariaLabel}
      >
        <defs>
          <linearGradient id={`arc-grad-${uid}`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor={gradStart} />
            <stop offset="55%" stopColor={gradMid} />
            <stop offset="100%" stopColor={gradEnd} />
          </linearGradient>

          <radialGradient id={`sun-orb-glow-${uid}`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#FFF7DA" stopOpacity="0.95" />
            <stop offset="45%" stopColor="#FFB85C" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#FFB85C" stopOpacity="0" />
          </radialGradient>

          <radialGradient id={`moon-orb-glow-${uid}`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#EEF3FF" stopOpacity="0.85" />
            <stop offset="50%" stopColor="#8E9FF5" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#8E9FF5" stopOpacity="0" />
          </radialGradient>

          <mask id={`arc-moon-mask-${uid}`}>
            <rect x="-12" y="-12" width="24" height="24" fill="black" />
            <circle cx="0" cy="0" r="6.8" fill="white" />
            <circle cx="3.3" cy="-2.2" r="5.6" fill="black" />
          </mask>
        </defs>

        {/* Subtle instrument ticks along outer perimeter */}
        {ticks.map((pt, i) => (
          <circle
            key={i}
            cx={pt.x}
            cy={pt.y}
            r={pt.active ? 1.5 : 1.1}
            fill={isSleep ? '#A8B7F8' : 'var(--muted)'}
            opacity={pt.active ? 0.55 : 0.22}
          />
        ))}

        {/* Base track */}
        <path
          d={arcPath}
          fill="none"
          stroke="var(--line)"
          strokeWidth="8.5"
          strokeLinecap="round"
        />

        {/* Progress arc */}
        {p > 0.005 ? (
          <path
            d={arcPath}
            fill="none"
            stroke={`url(#arc-grad-${uid})`}
            strokeWidth="8.5"
            strokeLinecap="round"
            strokeDasharray={`${(len * p).toFixed(2)} ${len.toFixed(2)}`}
          />
        ) : null}

        {/* 75% sleep-prep threshold marker in awake mode */}
        {!isSleep ? (
          <g>
            <circle
              cx={tick.x}
              cy={tick.y}
              r="4.5"
              fill="var(--surface-modal)"
              stroke={p >= tickAt ? '#857BE8' : 'var(--muted)'}
              strokeWidth="2"
            />
            <circle
              cx={tick.x}
              cy={tick.y}
              r="1.6"
              fill={p >= tickAt ? '#857BE8' : 'var(--muted)'}
            />
          </g>
        ) : (
          /* Quiet celestial glints along lunar arch during sleep */
          <g fill="#DCE5FF">
            <circle cx="72" cy="52" r="1.4" opacity="0.65" />
            <circle cx="114" cy="28" r="1.1" opacity="0.45" />
            <circle cx="176" cy="32" r="1.5" opacity="0.7" />
            <circle cx="212" cy="54" r="1.2" opacity="0.5" />
          </g>
        )}

        {/* Celestial Orb gliding smoothly along the arc */}
        <g transform={`translate(${orb.x.toFixed(2)} ${orb.y.toFixed(2)})`}>
          {isSleep ? (
            <>
              <circle cx="0" cy="0" r="17" fill={`url(#moon-orb-glow-${uid})`} />
              <g mask={`url(#arc-moon-mask-${uid})`}>
                <circle cx="0" cy="0" r="6.8" fill="#F4F7FF" />
              </g>
            </>
          ) : (
            <>
              <circle cx="0" cy="0" r="17.5" fill={`url(#sun-orb-glow-${uid})`} />
              <circle
                cx="0"
                cy="0"
                r="6.6"
                fill={status === 'overdue' ? '#FFB96D' : '#FFD36E'}
                stroke="#FFF8E2"
                strokeWidth="1.5"
              />
              <circle cx="0" cy="0" r="3" fill="#FFFFFF" opacity="0.92" />
            </>
          )}
        </g>
      </svg>

      {/* Central timer inside the arch */}
      {children ? <div className="relative z-10 flex w-full flex-col items-center text-center">{children}</div> : null}
    </div>
  )
}
