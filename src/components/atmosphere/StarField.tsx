import type { CSSProperties } from 'react'
import type { AtmosphereQuality } from '../../lib/appearance/types.ts'

interface StarSpec {
  id: number
  xPct: number
  yPct: number
  sizePx: number
  kind: 'dot' | 'soft' | 'sparkle'
  minOpacity: number
  maxOpacity: number
  durationSec: number
  delaySec: number
  twinkle: boolean
}

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALL_STARS: readonly StarSpec[] = (() => {
  const rand = mulberry32(20261212)
  const stars: StarSpec[] = []
  let attempts = 0
  while (stars.length < 36 && attempts < 200) {
    attempts++
    const yPct = 3 + Math.pow(rand(), 1.3) * 55
    const xPct = 4 + rand() * 90
    // Keep the top-left header text clean without stars overlapping typography
    if (xPct < 58 && yPct < 18) continue

    const i = stars.length
    const isSparkle = i < 4
    const isSoft = !isSparkle && i % 4 === 0
    const minOpacity = isSparkle ? 0.5 : 0.26 + rand() * 0.24
    const maxOpacity = Math.min(0.95, minOpacity + 0.35 + rand() * 0.22)
    stars.push({
      id: i,
      xPct: Number(xPct.toFixed(2)),
      yPct: Number(yPct.toFixed(2)),
      sizePx: isSparkle ? 8 + Math.round(rand() * 3) : isSoft ? 2.6 : 1.3 + rand() * 1.1,
      kind: isSparkle ? 'sparkle' : isSoft ? 'soft' : 'dot',
      minOpacity: Number(minOpacity.toFixed(2)),
      maxOpacity: Number(maxOpacity.toFixed(2)),
      durationSec: Number((4.6 + rand() * 6.4).toFixed(2)),
      delaySec: Number((-rand() * 9).toFixed(2)),
      twinkle: i % 3 !== 2,
    })
  }
  return stars
})()

const COUNT_BY_QUALITY: Record<AtmosphereQuality, number> = {
  full: 36,
  balanced: 22,
  static: 14,
}

export function StarField({
  visibility,
  quality,
  animated,
}: {
  visibility: number
  quality: AtmosphereQuality
  animated: boolean
}) {
  if (visibility <= 0.01) return null

  const count = COUNT_BY_QUALITY[quality]
  const stars = ALL_STARS.slice(0, count)

  return (
    <div
      className="pointer-events-none absolute inset-0 text-[#F2F5FF] transition-opacity duration-700"
      style={{ opacity: visibility, overflow: 'clip' }}
    >
      {stars.map((s) => {
        const canTwinkle = animated && s.twinkle
        const style: CSSProperties = {
          left: `${s.xPct}%`,
          top: `${s.yPct}%`,
          opacity: canTwinkle ? undefined : s.maxOpacity * 0.85,
          '--star-min-opacity': s.minOpacity,
          '--star-max-opacity': s.maxOpacity,
          '--star-duration': `${s.durationSec}s`,
          '--star-delay': `${s.delaySec}s`,
        } as CSSProperties

        if (s.kind === 'sparkle') {
          return (
            <svg
              key={s.id}
              viewBox="0 0 16 16"
              className={`absolute ${canTwinkle ? 'atmosphere-animated star-twinkle' : ''}`}
              style={{ ...style, width: `${s.sizePx}px`, height: `${s.sizePx}px` }}
            >
              <path
                d="M8 0 L9.4 6.6 L16 8 L9.4 9.4 L8 16 L6.6 9.4 L0 8 L6.6 6.6 Z"
                fill="currentColor"
              />
            </svg>
          )
        }

        return (
          <span
            key={s.id}
            className={`absolute rounded-full bg-current ${canTwinkle ? 'atmosphere-animated star-twinkle' : ''}`}
            style={{
              ...style,
              width: `${s.sizePx}px`,
              height: `${s.sizePx}px`,
              boxShadow:
                s.kind === 'soft'
                  ? '0 0 6px rgba(226, 234, 255, 0.55)'
                  : undefined,
            }}
          />
        )
      })}
    </div>
  )
}
