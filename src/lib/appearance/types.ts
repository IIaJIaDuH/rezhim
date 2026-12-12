export type DayPhase =
  | 'deep-night'
  | 'dawn'
  | 'morning'
  | 'day'
  | 'sunset'
  | 'evening'

export type ThemeMode = 'auto' | 'system' | 'light' | 'dark'

export type AtmosphereQuality = 'full' | 'balanced' | 'static'

export interface AppearancePreferences {
  version: 1
  themeMode: ThemeMode
  atmosphere: AtmosphereQuality
  animations: boolean
  haptics: boolean
  minimalNightMode: boolean
}

export interface SkyPalette {
  skyTop: string
  skyMid: string
  skyHorizon: string
  skyBottom: string
  glow: string
  glowRgb: string
  sunCore: string
  sunHalo: string
  moonCore: string
  moonHalo: string
  cloudTint: string
  isDark: boolean
  themeColor: string
}

export interface AtmosphereState {
  currentPhase: DayPhase
  nextPhase: DayPhase
  fromPhase: DayPhase
  toPhase: DayPhase
  transitionProgress: number
  isDark: boolean
  palette: SkyPalette
  sunVisibility: number
  sunArcProgress: number
  moonVisibility: number
  moonArcProgress: number
  starsVisibility: number
  cloudVisibility: number
  quality: AtmosphereQuality
  reducedMotion: boolean
  minimalNightMode: boolean
  greeting: string
}
