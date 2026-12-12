export type HapticKind = 'light' | 'medium' | 'warn'

const PATTERN: Record<HapticKind, number | number[]> = {
  light: 12,
  medium: 22,
  warn: [16, 40, 16],
}

export function triggerHaptic(kind: HapticKind, enabled: boolean): void {
  if (!enabled) return
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(PATTERN[kind])
    }
  } catch {
    /* haptics are strictly progressive enhancement */
  }
}
