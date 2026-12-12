import type { SkyPalette } from './types.ts'

export type Rgb = readonly [number, number, number]

export const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v)

export function smoothstep(t: number): number {
  const x = clamp01(t)
  return x * x * (3 - 2 * x)
}

export function lerpNumber(a: number, b: number, t: number): number {
  return a + (b - a) * clamp01(t)
}

export function parseHex(hex: string): Rgb {
  const clean = hex.replace('#', '').trim()
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16)
    const g = Number.parseInt(clean[1]! + clean[1]!, 16)
    const b = Number.parseInt(clean[2]! + clean[2]!, 16)
    return [r, g, b]
  }
  const n = Number.parseInt(clean.slice(0, 6), 16)
  if (!Number.isFinite(n)) return [0, 0, 0]
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function formatHex([r, g, b]: Rgb): string {
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase()
  return `#${ch(r)}${ch(g)}${ch(b)}`
}

export function lerpHex(a: string, b: string, t: number): string {
  const x = clamp01(t)
  if (x <= 0) return a
  if (x >= 1) return b
  const ra = parseHex(a)
  const rb = parseHex(b)
  return formatHex([
    lerpNumber(ra[0], rb[0], x),
    lerpNumber(ra[1], rb[1], x),
    lerpNumber(ra[2], rb[2], x),
  ])
}

export function lerpRgbTriple(a: string, b: string, t: number): string {
  const mixed = parseHex(lerpHex(a, b, t))
  return `${mixed[0]} ${mixed[1]} ${mixed[2]}`
}

/**
 * Interpolates sky colors smoothly while preserving `isDark` from the current
 * phase so text polarity never flips ambiguously in the middle of a gradient.
 */
export function interpolatePalette(from: SkyPalette, to: SkyPalette, progress: number, isDark: boolean): SkyPalette {
  const t = smoothstep(progress)
  if (t <= 0) return { ...from, isDark }
  if (t >= 1) return { ...to, isDark }
  const glow = lerpHex(from.glow, to.glow, t)
  const skyTop = lerpHex(from.skyTop, to.skyTop, t)
  return {
    skyTop,
    skyMid: lerpHex(from.skyMid, to.skyMid, t),
    skyHorizon: lerpHex(from.skyHorizon, to.skyHorizon, t),
    skyBottom: lerpHex(from.skyBottom, to.skyBottom, t),
    glow,
    glowRgb: lerpRgbTriple(from.glow, to.glow, t),
    sunCore: lerpHex(from.sunCore, to.sunCore, t),
    sunHalo: lerpHex(from.sunHalo, to.sunHalo, t),
    moonCore: lerpHex(from.moonCore, to.moonCore, t),
    moonHalo: lerpHex(from.moonHalo, to.moonHalo, t),
    cloudTint: lerpHex(from.cloudTint, to.cloudTint, t),
    isDark,
    themeColor: skyTop,
  }
}
