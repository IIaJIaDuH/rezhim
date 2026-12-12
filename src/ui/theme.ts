/**
 * Тема и атмосфера «Живой режим» (Living Sky).
 * Сохраняет обратную совместимость контрактов isNightAt/resolveTheme/applyTheme
 * и управляет CSS-переменными для 6 фаз неба и локальных настроек оформления.
 */
import { resolveAtmosphere } from '../lib/appearance/atmosphere.ts'
import { readAppearancePreferences } from '../lib/appearance/preferences.ts'
import type { AtmosphereState } from '../lib/appearance/types.ts'

export type ThemeChoice = 'auto' | 'light' | 'dark'

export const NIGHT_START_HOUR = 20
export const NIGHT_END_HOUR = 5

export function isNightAt(at: Date): boolean {
  const h = at.getHours()
  return h >= NIGHT_START_HOUR || h < NIGHT_END_HOUR
}

export function resolveTheme(choice: ThemeChoice, at: Date): 'light' | 'dark' {
  if (choice === 'light') return 'light'
  if (choice === 'dark') return 'dark'
  const prefs = typeof localStorage !== 'undefined' ? readAppearancePreferences() : undefined
  if (prefs && prefs.themeMode === 'light') return 'light'
  if (prefs && prefs.themeMode === 'dark') return 'dark'
  if (prefs && prefs.themeMode === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return isNightAt(at) ? 'dark' : 'light'
}

export function applyAtmosphereToDocument(state: AtmosphereState): 'light' | 'dark' {
  const root = document.documentElement
  const theme = state.isDark ? 'dark' : 'light'

  root.classList.toggle('night', state.isDark)
  root.dataset.theme = theme
  root.dataset.phase = state.currentPhase
  root.dataset.motion = state.reducedMotion || state.quality === 'static' ? 'reduced' : 'full'
  root.dataset.minimalNight = state.minimalNightMode ? 'true' : 'false'

  const { palette } = state
  root.style.setProperty('--sky-top', palette.skyTop)
  root.style.setProperty('--sky-mid', palette.skyMid)
  root.style.setProperty('--sky-horizon', palette.skyHorizon)
  root.style.setProperty('--sky-bottom', palette.skyBottom)
  root.style.setProperty('--sky-glow', palette.glow)
  root.style.setProperty('--glow', palette.glowRgb)
  root.style.setProperty('--sun-core', palette.sunCore)
  root.style.setProperty('--sun-halo', palette.sunHalo)
  root.style.setProperty('--moon-core', palette.moonCore)
  root.style.setProperty('--moon-halo', palette.moonHalo)
  root.style.setProperty('--cloud-tint', palette.cloudTint)
  root.style.backgroundColor = palette.skyTop

  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = palette.themeColor
  }
  return theme
}

/** Применяет тему и атмосферу к документу и подкрашивает статус-бар под неё. */
export function applyTheme(choice: ThemeChoice, at: Date = new Date()): 'light' | 'dark' {
  const prefs = readAppearancePreferences()
  const systemDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const state = resolveAtmosphere(at, prefs, choice, systemDark, reducedMotion)
  return applyAtmosphereToDocument(state)
}
