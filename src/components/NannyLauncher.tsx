import { createContext, useContext } from 'react'
import type { NannyRole } from '../lib/nanny/session.ts'

/** Открыть видеоняню из любого экрана (сам экран живёт в App поверх вкладок). */
export const NannyLauncherContext = createContext<(role?: NannyRole) => void>(() => undefined)

export const useNannyLauncher = () => useContext(NannyLauncherContext)
