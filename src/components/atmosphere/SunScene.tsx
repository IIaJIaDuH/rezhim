import type { AtmosphereQuality } from '../../lib/appearance/types.ts'

export function SunScene({
  visibility,
  arcProgress,
  quality,
  animated,
}: {
  visibility: number
  arcProgress: number
  quality: AtmosphereQuality
  animated: boolean
}) {
  if (visibility <= 0.01) return null

  const arcElevation = Math.sin(Math.min(1, Math.max(0, arcProgress)) * Math.PI)
  const topPx = Math.round(18 - arcElevation * 12)
  const rightPx = Math.round(10 + (1 - arcProgress) * 14)
  const animClass = animated ? 'atmosphere-animated' : ''

  return (
    <div
      className="pointer-events-none absolute inset-0 transition-opacity duration-700"
      style={{ opacity: visibility, overflow: 'clip' }}
    >
      <div
        className={`absolute ${animated ? `sun-drift-anim ${animClass}` : ''}`}
        style={{
          top: `${topPx}px`,
          right: `${rightPx}px`,
          width: 'clamp(140px, 38vw, 192px)',
          height: 'clamp(140px, 38vw, 192px)',
        }}
      >
        {/* Outer atmospheric light wash */}
        <div
          className={`absolute inset-0 rounded-full ${animated ? `sun-glow-anim ${animClass}` : ''}`}
          style={{
            background:
              'radial-gradient(circle, color-mix(in srgb, var(--sun-halo) 62%, transparent) 0%, color-mix(in srgb, var(--sun-halo) 22%, transparent) 48%, transparent 74%)',
          }}
        />

        {/* Delicate subtle rotating rays in full quality */}
        {quality === 'full' ? (
          <svg
            viewBox="0 0 200 200"
            className={`absolute inset-[10%] h-[80%] w-[80%] opacity-40 ${animated ? `sun-rays-anim ${animClass}` : ''}`}
          >
            <g stroke="var(--sun-core)" strokeWidth="1.4" strokeLinecap="round">
              {Array.from({ length: 12 }, (_, i) => {
                const a = (i * 30 * Math.PI) / 180
                const x1 = 100 + Math.cos(a) * 52
                const y1 = 100 + Math.sin(a) * 52
                const x2 = 100 + Math.cos(a) * 86
                const y2 = 100 + Math.sin(a) * 86
                return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} strokeDasharray="3 6" />
              })}
            </g>
          </svg>
        ) : null}

        {/* Inner radiant halo */}
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full"
          style={{
            width: 'clamp(96px, 26vw, 128px)',
            height: 'clamp(96px, 26vw, 128px)',
            background:
              'radial-gradient(circle, color-mix(in srgb, var(--sun-core) 88%, transparent) 0%, color-mix(in srgb, var(--sun-halo) 52%, transparent) 54%, transparent 76%)',
          }}
        />

        {/* Central luminous solar disc */}
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full"
          style={{
            width: 'clamp(56px, 15.5vw, 74px)',
            height: 'clamp(56px, 15.5vw, 74px)',
            background:
              'radial-gradient(circle at 38% 36%, #FFFFFF 0%, var(--sun-core) 46%, var(--sun-halo) 100%)',
            boxShadow: '0 0 28px color-mix(in srgb, var(--sun-halo) 78%, transparent)',
          }}
        />
      </div>
    </div>
  )
}
