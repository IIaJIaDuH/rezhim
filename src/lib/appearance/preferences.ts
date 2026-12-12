import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE } from './defaults.ts'
import type { AppearancePreferences, AtmosphereQuality, ThemeMode } from './types.ts'

const THEME_MODES: readonly ThemeMode[] = ['auto', 'system', 'light', 'dark']
const QUALITIES: readonly AtmosphereQuality[] = ['full', 'balanced', 'static']

function isOneOf<T extends string>(v: unknown, allowed: readonly T[]): v is T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v)
}

export function normalizeAppearance(raw: unknown): AppearancePreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_APPEARANCE }
  const o = raw as Record<string, unknown>
  return {
    version: 1,
    themeMode: isOneOf(o.themeMode, THEME_MODES) ? o.themeMode : DEFAULT_APPEARANCE.themeMode,
    atmosphere: isOneOf(o.atmosphere, QUALITIES) ? o.atmosphere : DEFAULT_APPEARANCE.atmosphere,
    animations: typeof o.animations === 'boolean' ? o.animations : DEFAULT_APPEARANCE.animations,
    haptics: typeof o.haptics === 'boolean' ? o.haptics : DEFAULT_APPEARANCE.haptics,
    minimalNightMode:
      typeof o.minimalNightMode === 'boolean' ? o.minimalNightMode : DEFAULT_APPEARANCE.minimalNightMode,
  }
}

export function readAppearancePreferences(): AppearancePreferences {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_APPEARANCE }
    return normalizeAppearance(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_APPEARANCE }
  }
}

export function writeAppearancePreferences(prefs: AppearancePreferences): AppearancePreferences {
  const normalized = normalizeAppearance(prefs)
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    /* private mode or disabled storage — keep in-memory state */
  }
  return normalized
}

export function resetAppearancePreferences(): AppearancePreferences {
  try {
    localStorage.removeItem(APPEARANCE_STORAGE_KEY)
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_APPEARANCE }
}
