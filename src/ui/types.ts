import type { Snapshot } from '../lib/model.ts'

export type TabId = 'now' | 'plan' | 'journal' | 'stats' | 'settings'

/** Состояние данных, которое `useData()` отдаёт всем экранам (контракт DATA). */
export type DataState = {
  snapshot: Snapshot | null
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
}

/** Плашка отмены: подпись, подпись действия и что сделать. */
export type UndoPush = (label: string, action: string, run: () => Promise<void>) => void

/** Что получает каждый экран. */
export type ScreenBase = {
  data: DataState
  /** Момент «сейчас» в миллисекундах, обновляется раз в секунду. */
  now: number
  undo: { push: UndoPush }
  onNavigate?: (tab: TabId) => void
}
