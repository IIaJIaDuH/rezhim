import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveAtmosphere } from './atmosphere.ts'
import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE } from './defaults.ts'
import { PALETTES } from './palettes.ts'
import { normalizeAppearance, readAppearancePreferences, writeAppearancePreferences } from './preferences.ts'
import { getDayPhase, getPhaseTransition } from './timeOfDay.ts'

const localDate = (hh: number, mm: number): Date => new Date(2026, 11, 12, hh, mm, 0)
const mins = (hh: number, mm: number): number => hh * 60 + mm

describe('appearance: timeOfDay boundaries', () => {
  const cases: Array<[number, number, string]> = [
    [0, 0, 'deep-night'],
    [4, 59, 'deep-night'],
    [5, 0, 'dawn'],
    [6, 59, 'dawn'],
    [7, 0, 'morning'],
    [9, 59, 'morning'],
    [10, 0, 'day'],
    [16, 59, 'day'],
    [17, 0, 'sunset'],
    [19, 59, 'sunset'],
    [20, 0, 'evening'],
    [23, 59, 'evening'],
  ]

  it.each(cases)('%02d:%02d -> %s', (hh, mm, expected) => {
    expect(getDayPhase(mins(hh, mm))).toBe(expected)
  })

  it('normalizes negative and >1440 minute offsets cleanly', () => {
    expect(getDayPhase(-60)).toBe('evening')
    expect(getDayPhase(1440 + 305)).toBe('dawn')
  })
})

describe('appearance: smooth transitions and midnight wrap', () => {
  it('interpolates day -> sunset across 16:40..17:20', () => {
    const start = getPhaseTransition(mins(16, 40))
    expect(start.fromPhase).toBe('day')
    expect(start.toPhase).toBe('sunset')
    expect(start.transitionProgress).toBe(0)

    const mid = getPhaseTransition(mins(17, 0))
    expect(mid.fromPhase).toBe('day')
    expect(mid.toPhase).toBe('sunset')
    expect(mid.transitionProgress).toBeCloseTo(0.5, 4)

    const end = getPhaseTransition(mins(17, 20))
    expect(end.transitionProgress).toBe(0)
    expect(end.currentPhase).toBe('sunset')

    const justBeforeEnd = getPhaseTransition(mins(17, 19))
    expect(justBeforeEnd.fromPhase).toBe('day')
    expect(justBeforeEnd.toPhase).toBe('sunset')
    expect(justBeforeEnd.transitionProgress).toBeCloseTo(39 / 40, 4)
  })

  it('crosses midnight seamlessly from evening to deep-night', () => {
    const before = getPhaseTransition(mins(23, 50))
    expect(before.currentPhase).toBe('evening')
    expect(before.fromPhase).toBe('evening')
    expect(before.toPhase).toBe('deep-night')
    expect(before.transitionProgress).toBeCloseTo(0.25, 4)

    const midnight = getPhaseTransition(mins(0, 0))
    expect(midnight.currentPhase).toBe('deep-night')
    expect(midnight.fromPhase).toBe('evening')
    expect(midnight.toPhase).toBe('deep-night')
    expect(midnight.transitionProgress).toBeCloseTo(0.5, 4)

    const after = getPhaseTransition(mins(0, 10))
    expect(after.currentPhase).toBe('deep-night')
    expect(after.fromPhase).toBe('evening')
    expect(after.toPhase).toBe('deep-night')
    expect(after.transitionProgress).toBeCloseTo(0.75, 4)
  })
})

describe('appearance: resolveAtmosphere precedence & presets', () => {
  it('honors manual light override via childTheme even at 02:30', () => {
    const state = resolveAtmosphere(localDate(2, 30), DEFAULT_APPEARANCE, 'light', true, false)
    expect(state.isDark).toBe(false)
    expect(state.palette.skyTop).toBe(PALETTES.day.skyTop)
    expect(state.sunVisibility).toBe(1)
    expect(state.moonVisibility).toBe(0)
  })

  it('honors manual dark override via childTheme even at 13:00', () => {
    const state = resolveAtmosphere(localDate(13, 0), DEFAULT_APPEARANCE, 'dark', false, false)
    expect(state.isDark).toBe(true)
    expect(state.palette.skyTop).toBe(PALETTES['deep-night'].skyTop)
    expect(state.moonVisibility).toBe(1)
    expect(state.starsVisibility).toBe(1)
    expect(state.sunVisibility).toBe(0)
  })

  it('supports system theme mode when childTheme is auto', () => {
    const prefs = { ...DEFAULT_APPEARANCE, themeMode: 'system' as const }
    const darkState = resolveAtmosphere(localDate(13, 0), prefs, 'auto', true, false)
    expect(darkState.isDark).toBe(true)
    const lightState = resolveAtmosphere(localDate(1, 0), prefs, 'auto', false, false)
    expect(lightState.isDark).toBe(false)
  })

  it('forces static quality when reducedMotion or animations=false', () => {
    const sysReduced = resolveAtmosphere(localDate(13, 0), { ...DEFAULT_APPEARANCE, atmosphere: 'full' }, 'auto', false, true)
    expect(sysReduced.quality).toBe('static')
    expect(sysReduced.reducedMotion).toBe(true)

    const userOff = resolveAtmosphere(
      localDate(13, 0),
      { ...DEFAULT_APPEARANCE, atmosphere: 'full', animations: false },
      'auto',
      false,
      false,
    )
    expect(userOff.quality).toBe('static')
    expect(userOff.reducedMotion).toBe(true)
  })

  it('applies minimal night mode only on dark theme', () => {
    const prefs = { ...DEFAULT_APPEARANCE, atmosphere: 'full' as const, minimalNightMode: true }
    const night = resolveAtmosphere(localDate(2, 0), prefs, 'auto', false, false)
    expect(night.isDark).toBe(true)
    expect(night.minimalNightMode).toBe(true)
    expect(night.quality).toBe('static')
    expect(night.cloudVisibility).toBe(0)

    const day = resolveAtmosphere(localDate(13, 0), prefs, 'auto', false, false)
    expect(day.isDark).toBe(false)
    expect(day.minimalNightMode).toBe(false)
    expect(day.quality).toBe('full')
  })

  it('shows subtle twilight stars and golden sun during 18:30 sunset', () => {
    const sunset = resolveAtmosphere(localDate(18, 30), DEFAULT_APPEARANCE, 'auto', false, false)
    expect(sunset.currentPhase).toBe('sunset')
    expect(sunset.isDark).toBe(false)
    expect(sunset.sunVisibility).toBe(1)
    expect(sunset.starsVisibility).toBeGreaterThan(0.15)
    expect(sunset.starsVisibility).toBeLessThan(0.6)
  })
})

describe('appearance: preferences persistence & corruption handling', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('returns defaults when nothing is stored or storage has malformed JSON', () => {
    expect(readAppearancePreferences()).toEqual(DEFAULT_APPEARANCE)
    localStorage.setItem(APPEARANCE_STORAGE_KEY, '{broken json')
    expect(readAppearancePreferences()).toEqual(DEFAULT_APPEARANCE)
  })

  it('sanitizes invalid fields and persists valid ones', () => {
    expect(normalizeAppearance({ themeMode: 'neon', atmosphere: 'ultra', animations: 'yes', minimalNightMode: true })).toEqual({
      ...DEFAULT_APPEARANCE,
      minimalNightMode: true,
    })

    writeAppearancePreferences({
      version: 1,
      themeMode: 'system',
      atmosphere: 'full',
      animations: false,
      haptics: false,
      minimalNightMode: true,
    })
    expect(readAppearancePreferences()).toEqual({
      version: 1,
      themeMode: 'system',
      atmosphere: 'full',
      animations: false,
      haptics: false,
      minimalNightMode: true,
    })
  })
})
