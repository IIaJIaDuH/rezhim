import { useId } from 'react'
import type { AtmosphereQuality } from '../../lib/appearance/types.ts'

export function CloudLayer({
  visibility,
  quality,
  animated,
}: {
  visibility: number
  quality: AtmosphereQuality
  animated: boolean
}) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  if (visibility <= 0.02) return null

  const animClass = animated ? 'atmosphere-animated' : ''

  return (
    <div
      className="pointer-events-none absolute inset-0 transition-opacity duration-700"
      style={{ opacity: visibility, overflow: 'clip' }}
    >
      {/* Layer 1: High soft horizon veil cloud */}
      <svg
        viewBox="0 0 420 140"
        className={`absolute left-[2%] top-[9%] w-[64%] max-w-[340px] opacity-[0.26] ${animated ? `cloud-drift-a ${animClass}` : ''}`}
      >
        <defs>
          <linearGradient id={`cloud-a-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--cloud-tint)" stopOpacity="0.95" />
            <stop offset="100%" stopColor="var(--cloud-tint)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path
          d="M28 104 C28 74 56 54 90 58 C108 32 146 22 182 36 C206 16 254 20 278 46 C312 42 350 62 356 96 C378 96 394 108 394 120 L14 120 C14 110 20 104 28 104 Z"
          fill={`url(#cloud-a-${uid})`}
        />
      </svg>

      {/* Layer 2: Mid-sky gentle drifted wisp */}
      <svg
        viewBox="0 0 400 120"
        className={`absolute right-[3%] top-[22%] w-[56%] max-w-[300px] opacity-[0.19] ${animated ? `cloud-drift-b ${animClass}` : ''}`}
      >
        <defs>
          <linearGradient id={`cloud-b-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--cloud-tint)" stopOpacity="0.9" />
            <stop offset="100%" stopColor="var(--cloud-tint)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path
          d="M36 96 C38 72 64 56 94 60 C114 38 156 32 186 50 C216 36 258 44 276 68 C306 66 334 80 338 98 L24 98 Z"
          fill={`url(#cloud-b-${uid})`}
        />
      </svg>

      {/* Layer 3: Extra whisper in full quality */}
      {quality === 'full' ? (
        <svg
          viewBox="0 0 360 100"
          className={`absolute left-[18%] top-[36%] w-[48%] max-w-[260px] opacity-[0.13] ${animated ? `cloud-drift-a ${animClass}` : ''}`}
        >
          <defs>
            <linearGradient id={`cloud-c-${uid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--cloud-tint)" stopOpacity="0.85" />
              <stop offset="100%" stopColor="var(--cloud-tint)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path
            d="M24 84 C26 62 56 48 86 52 C110 34 152 36 174 56 C198 48 232 58 242 84 Z"
            fill={`url(#cloud-c-${uid})`}
          />
        </svg>
      ) : null}
    </div>
  )
}
