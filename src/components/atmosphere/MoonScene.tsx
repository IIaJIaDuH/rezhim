import { useId } from 'react'

export function MoonScene({
  visibility,
  arcProgress,
  animated,
  minimalNight,
}: {
  visibility: number
  arcProgress: number
  animated: boolean
  minimalNight: boolean
}) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  if (visibility <= 0.01) return null

  const arcElevation = Math.sin(Math.min(1, Math.max(0, arcProgress)) * Math.PI)
  const topPx = Math.round(16 - arcElevation * 10)
  const rightPx = Math.round(12 + (1 - arcProgress) * 14)
  const animClass = animated ? 'atmosphere-animated' : ''

  return (
    <div
      className="pointer-events-none absolute inset-0 transition-opacity duration-700"
      style={{ opacity: visibility, overflow: 'clip' }}
    >
      <div
        className={`absolute ${animated ? `moon-float-anim ${animClass}` : ''}`}
        style={{
          top: `${topPx}px`,
          right: `${rightPx}px`,
          width: 'clamp(132px, 36vw, 176px)',
          height: 'clamp(132px, 36vw, 176px)',
        }}
      >
        {/* Cool atmospheric lunar halo */}
        {!minimalNight ? (
          <div
            className={`absolute inset-0 rounded-full ${animated ? `moon-glow-anim ${animClass}` : ''}`}
            style={{
              background:
                'radial-gradient(circle, color-mix(in srgb, var(--moon-halo) 42%, transparent) 0%, color-mix(in srgb, var(--moon-halo) 14%, transparent) 48%, transparent 74%)',
            }}
          />
        ) : null}

        {/* Inner soft sheen */}
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full"
          style={{
            width: 'clamp(92px, 25vw, 120px)',
            height: 'clamp(92px, 25vw, 120px)',
            background: minimalNight
              ? 'radial-gradient(circle, color-mix(in srgb, var(--moon-halo) 18%, transparent) 0%, transparent 70%)'
              : 'radial-gradient(circle, color-mix(in srgb, var(--moon-core) 36%, transparent) 0%, color-mix(in srgb, var(--moon-halo) 20%, transparent) 52%, transparent 76%)',
          }}
        />

        {/* Sculpted crescent moon SVG */}
        <svg
          viewBox="0 0 100 100"
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
          style={{
            width: 'clamp(56px, 15.5vw, 74px)',
            height: 'clamp(56px, 15.5vw, 74px)',
          }}
        >
          <defs>
            <radialGradient id={`moon-grad-${uid}`} cx="34%" cy="32%" r="72%">
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="50%" stopColor="var(--moon-core)" />
              <stop offset="100%" stopColor="var(--moon-halo)" />
            </radialGradient>
            <mask id={`moon-mask-${uid}`}>
              <rect width="100" height="100" fill="black" />
              <circle cx="50" cy="50" r="34" fill="white" />
              <circle cx="64" cy="40" r="28" fill="black" />
            </mask>
          </defs>
          <g mask={`url(#moon-mask-${uid})`}>
            <circle cx="50" cy="50" r="34" fill={`url(#moon-grad-${uid})`} />
            <circle cx="35" cy="44" r="6" fill="var(--moon-halo)" opacity="0.22" />
            <circle cx="42" cy="64" r="4.5" fill="var(--moon-halo)" opacity="0.18" />
            <circle cx="29" cy="56" r="2.8" fill="var(--moon-halo)" opacity="0.16" />
          </g>
        </svg>
      </div>
    </div>
  )
}
