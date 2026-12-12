import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { resolveAtmosphere, type ChildThemeChoice } from '../lib/appearance/atmosphere.ts'
import { DEFAULT_APPEARANCE, LAST_CHILD_THEME_KEY } from '../lib/appearance/defaults.ts'
import {
  readAppearancePreferences,
  resetAppearancePreferences,
  writeAppearancePreferences,
} from '../lib/appearance/preferences.ts'
import type { AppearancePreferences, AtmosphereState } from '../lib/appearance/types.ts'
import { applyAtmosphereToDocument } from '../ui/theme.ts'

export interface AtmosphereContextValue {
  state: AtmosphereState
  preferences: AppearancePreferences
  setPreferences: (patch: Partial<AppearancePreferences>) => void
  resetPreferences: () => void
}

const fallbackState = resolveAtmosphere(new Date(), DEFAULT_APPEARANCE, 'auto', false, false)

const AtmosphereContext = createContext<AtmosphereContextValue>({
  state: fallbackState,
  preferences: DEFAULT_APPEARANCE,
  setPreferences: () => undefined,
  resetPreferences: () => undefined,
})

function matchMediaFlag(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(query).matches
}

export function AtmosphereProvider({
  childTheme,
  nowMs,
  children,
}: {
  childTheme: ChildThemeChoice
  nowMs: number
  children: ReactNode
}): ReactNode {
  const [preferences, setPrefsState] = useState<AppearancePreferences>(() => readAppearancePreferences())
  const [systemDark, setSystemDark] = useState<boolean>(() => matchMediaFlag('(prefers-color-scheme: dark)'))
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => matchMediaFlag('(prefers-reduced-motion: reduce)'))
  const [resumeTick, setResumeTick] = useState(0)

  // Single media listeners + background visibility pause
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return

    const darkMql = window.matchMedia('(prefers-color-scheme: dark)')
    const motionMql = window.matchMedia('(prefers-reduced-motion: reduce)')

    const onDark = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    const onMotion = (e: MediaQueryListEvent) => setReducedMotion(e.matches)

    darkMql.addEventListener('change', onDark)
    motionMql.addEventListener('change', onMotion)

    const onVisibility = () => {
      const hidden = document.visibilityState === 'hidden'
      document.documentElement.dataset.paused = hidden ? 'true' : 'false'
      if (!hidden) setResumeTick((t) => t + 1)
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      darkMql.removeEventListener('change', onDark)
      motionMql.removeEventListener('change', onMotion)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Mirror child theme for zero-flash next cold boot
  useEffect(() => {
    try {
      localStorage.setItem(LAST_CHILD_THEME_KEY, childTheme)
    } catch {
      /* ignore private mode */
    }
  }, [childTheme])

  // Update atmosphere smoothly on minute boundary (not every 1s timer tick)
  const minuteBucket = Math.floor(nowMs / 60_000)

  const state = useMemo<AtmosphereState>(() => {
    const at = new Date(nowMs)
    return resolveAtmosphere(at, preferences, childTheme, systemDark, reducedMotion)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minuteBucket, resumeTick, preferences, childTheme, systemDark, reducedMotion])

  useEffect(() => {
    applyAtmosphereToDocument(state)
  }, [state])

  const setPreferences = useCallback((patch: Partial<AppearancePreferences>) => {
    setPrefsState((prev) => writeAppearancePreferences({ ...prev, ...patch, version: 1 }))
  }, [])

  const resetPreferences = useCallback(() => {
    setPrefsState(resetAppearancePreferences())
  }, [])

  const value = useMemo<AtmosphereContextValue>(
    () => ({ state, preferences, setPreferences, resetPreferences }),
    [state, preferences, setPreferences, resetPreferences],
  )

  return createElement(AtmosphereContext.Provider, { value }, children)
}

export function useAtmosphere(): AtmosphereContextValue {
  return useContext(AtmosphereContext)
}
