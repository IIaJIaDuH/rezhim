import type { AppearancePreferences } from './types.ts'

export const APPEARANCE_STORAGE_KEY = 'rezhim.appearance'
export const LAST_CHILD_THEME_KEY = 'rezhim.lastChildTheme'

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  version: 1,
  themeMode: 'auto',
  atmosphere: 'balanced',
  animations: true,
  haptics: true,
  minimalNightMode: false,
}
