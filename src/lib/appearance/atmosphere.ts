import { clamp01, interpolatePalette, lerpNumber, smoothstep } from './interpolate.ts'
import { MINIMAL_NIGHT_PALETTE, PALETTES } from './palettes.ts'
import { MINUTES_IN_DAY, getGreeting, getPhaseTransition, normalizeMinutes } from './timeOfDay.ts'
import type { AppearancePreferences, AtmosphereQuality, AtmosphereState, DayPhase } from './types.ts'

export type ChildThemeChoice = 'auto' | 'light' | 'dark'

const DAYLIGHT_PHASES: ReadonlySet<DayPhase> = new Set(['dawn', 'morning', 'day', 'sunset'])

function ramp(value: number, start: number, end: number): number {
  if (value <= start) return 0
  if (value >= end) return 1
  return smoothstep((value - start) / (end - start))
}

function sunVisibilityAt(m: number): number {
  if (m < 285 || m >= 1215) return 0
  if (m < 330) return ramp(m, 285, 330)
  if (m >= 1155) return 1 - ramp(m, 1155, 1215)
  return 1
}

function sunArcAt(m: number): number {
  return clamp01((m - 300) / (1200 - 300))
}

function moonVisibilityAt(m: number): number {
  if (m >= 1170 && m < 1230) return ramp(m, 1170, 1230)
  if (m >= 1230 || m < 280) return 1
  if (m >= 280 && m < 330) return 1 - ramp(m, 280, 330)
  return 0
}

function moonArcAt(m: number): number {
  const shifted = m >= 1200 ? m - 1200 : m + (MINUTES_IN_DAY - 1200)
  return clamp01(shifted / 540)
}

function starsVisibilityAt(m: number): number {
  if (m >= 1050 && m < 1220) {
    // Soft twilight onset around 17:30 -> ~0.42 at 18:30 -> 1.0 by 20:20
    return clamp01(lerpNumber(0, 1, ramp(m, 1050, 1220)))
  }
  if (m >= 1220 || m < 270) return 1
  if (m >= 270 && m < 340) return 1 - ramp(m, 270, 340)
  return 0
}

function cloudVisibilityAt(phase: DayPhase): number {
  switch (phase) {
    case 'dawn':
      return 0.65
    case 'morning':
      return 0.85
    case 'day':
      return 1
    case 'sunset':
      return 0.72
    case 'evening':
      return 0.2
    case 'deep-night':
      return 0.08
  }
}

export function resolveAtmosphere(
  date: Date,
  preferences: AppearancePreferences,
  childTheme: ChildThemeChoice,
  systemDark: boolean,
  reducedMotion: boolean,
): AtmosphereState {
  const m = normalizeMinutes(date.getHours() * 60 + date.getMinutes())
  const effectiveReducedMotion = reducedMotion || !preferences.animations
  const quality: AtmosphereQuality = effectiveReducedMotion ? 'static' : preferences.atmosphere

  const timeTransition = getPhaseTransition(m)
  const greeting = getGreeting(m)

  // Determine effective light/dark override without ignoring natural daytime phases when light is active.
  let forceMode: 'auto' | 'light' | 'dark' = 'auto'
  if (childTheme === 'light') forceMode = 'light'
  else if (childTheme === 'dark') forceMode = 'dark'
  else if (preferences.themeMode === 'light') forceMode = 'light'
  else if (preferences.themeMode === 'dark') forceMode = 'dark'
  else if (preferences.themeMode === 'system') forceMode = systemDark ? 'dark' : 'light'

  if (forceMode === 'light') {
    const naturallyLight = DAYLIGHT_PHASES.has(timeTransition.currentPhase)
    if (naturallyLight) {
      const fromIsLight = DAYLIGHT_PHASES.has(timeTransition.fromPhase)
      const toIsLight = DAYLIGHT_PHASES.has(timeTransition.toPhase)
      const canBlend = fromIsLight && toIsLight && timeTransition.transitionProgress > 0
      const fromPhase = canBlend ? timeTransition.fromPhase : timeTransition.currentPhase
      const toPhase = canBlend ? timeTransition.toPhase : timeTransition.nextPhase
      const progress = canBlend ? timeTransition.transitionProgress : 0
      const palette = interpolatePalette(PALETTES[fromPhase], PALETTES[toPhase], progress, false)
      return {
        currentPhase: timeTransition.currentPhase,
        nextPhase: timeTransition.nextPhase,
        fromPhase,
        toPhase,
        transitionProgress: progress,
        isDark: false,
        palette,
        sunVisibility: Math.max(0.75, sunVisibilityAt(m)),
        sunArcProgress: sunArcAt(m),
        moonVisibility: 0,
        moonArcProgress: 0,
        starsVisibility: timeTransition.currentPhase === 'sunset' ? starsVisibilityAt(m) * 0.7 : 0,
        cloudVisibility: cloudVisibilityAt(timeTransition.currentPhase),
        quality,
        reducedMotion: effectiveReducedMotion,
        minimalNightMode: false,
        greeting,
      }
    }

    return {
      currentPhase: 'day',
      nextPhase: 'sunset',
      fromPhase: 'day',
      toPhase: 'day',
      transitionProgress: 0,
      isDark: false,
      palette: PALETTES.day,
      sunVisibility: 1,
      sunArcProgress: 0.52,
      moonVisibility: 0,
      moonArcProgress: 0,
      starsVisibility: 0,
      cloudVisibility: 1,
      quality,
      reducedMotion: effectiveReducedMotion,
      minimalNightMode: false,
      greeting,
    }
  }

  if (forceMode === 'dark') {
    const naturallyDark = !DAYLIGHT_PHASES.has(timeTransition.currentPhase)
    const phase: DayPhase = naturallyDark ? timeTransition.currentPhase : 'deep-night'
    const nextPhase: DayPhase = phase === 'evening' ? 'deep-night' : 'dawn'
    const fromIsDark = !DAYLIGHT_PHASES.has(timeTransition.fromPhase)
    const toIsDark = !DAYLIGHT_PHASES.has(timeTransition.toPhase)
    const canBlend = naturallyDark && fromIsDark && toIsDark && timeTransition.transitionProgress > 0
    const fromPhase = canBlend ? timeTransition.fromPhase : phase
    const toPhase = canBlend ? timeTransition.toPhase : nextPhase
    const progress = canBlend ? timeTransition.transitionProgress : 0
    const minimalNight = preferences.minimalNightMode
    const basePalette = minimalNight
      ? MINIMAL_NIGHT_PALETTE
      : interpolatePalette(PALETTES[fromPhase], PALETTES[toPhase], progress, true)

    return {
      currentPhase: phase,
      nextPhase,
      fromPhase,
      toPhase,
      transitionProgress: progress,
      isDark: true,
      palette: basePalette,
      sunVisibility: 0,
      sunArcProgress: 0,
      moonVisibility: minimalNight ? 0.55 : naturallyDark ? Math.max(0.85, moonVisibilityAt(m)) : 1,
      moonArcProgress: naturallyDark ? moonArcAt(m) : 0.52,
      starsVisibility: minimalNight ? 0.35 : naturallyDark ? Math.max(0.75, starsVisibilityAt(m)) : 1,
      cloudVisibility: minimalNight ? 0 : cloudVisibilityAt(phase),
      quality: minimalNight ? 'static' : quality,
      reducedMotion: effectiveReducedMotion || minimalNight,
      minimalNightMode: minimalNight,
      greeting,
    }
  }

  // Automatic 6-phase Living Sky
  const isDark = PALETTES[timeTransition.currentPhase].isDark
  const minimalNight = isDark && preferences.minimalNightMode
  const palette = minimalNight
    ? MINIMAL_NIGHT_PALETTE
    : interpolatePalette(
        PALETTES[timeTransition.fromPhase],
        PALETTES[timeTransition.toPhase],
        timeTransition.transitionProgress,
        isDark,
      )

  const cloudFrom = cloudVisibilityAt(timeTransition.fromPhase)
  const cloudTo = cloudVisibilityAt(timeTransition.toPhase)
  const cloudVisibility = minimalNight
    ? 0
    : lerpNumber(cloudFrom, cloudTo, timeTransition.transitionProgress)

  return {
    currentPhase: timeTransition.currentPhase,
    nextPhase: timeTransition.nextPhase,
    fromPhase: timeTransition.fromPhase,
    toPhase: timeTransition.toPhase,
    transitionProgress: timeTransition.transitionProgress,
    isDark,
    palette,
    sunVisibility: isDark ? 0 : sunVisibilityAt(m),
    sunArcProgress: sunArcAt(m),
    moonVisibility: minimalNight ? 0.55 : moonVisibilityAt(m),
    moonArcProgress: moonArcAt(m),
    starsVisibility: minimalNight ? 0.35 : starsVisibilityAt(m),
    cloudVisibility,
    quality: minimalNight ? 'static' : quality,
    reducedMotion: effectiveReducedMotion || minimalNight,
    minimalNightMode: minimalNight,
    greeting,
  }
}
