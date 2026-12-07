/** Реактивное состояние данных для всех экранов.
 *
 *  Основа — `liveQuery` из Dexie: он сам пересчитывает запрос после любой
 *  записи и рассылает изменения между соединениями (вкладки) через
 *  `BroadcastChannel`/событие окна, поэтому запись второй вкладки приходит
 *  сюда без ручного опроса.
 *
 *  Подписка ставится на первое подключение и снимается, когда слушателей не
 *  осталось: при размонтировании экрана запрос перестаёт работать. */
import { useCallback, useRef, useSyncExternalStore } from 'react'
// В Dexie 4 `liveQuery` — отдельный экспорт, а не метод экземпляра.
import { liveQuery } from 'dexie'
import { loadSnapshot } from '../lib/repository.ts'
import type { Snapshot } from '@rezhim/core/model.ts'

export type DataState = {
  snapshot: Snapshot | null
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
}

type State = { snapshot: Snapshot | null; loading: boolean; error: string | null }

const INITIAL: State = { snapshot: null, loading: true, error: null }

const message = (err: unknown): string =>
  err instanceof Error && err.message ? err.message : 'Не удалось прочитать данные'

/** Магазин одного экземпляра хука: liveQuery → снимок для React.
 *  Экспортируется только для тестов реактивности без монтирования React. */
export function createDataStore() {
  let state = INITIAL
  let subscription: { unsubscribe(): void } | null = null
  let generation = 0
  const listeners = new Set<() => void>()

  const set = (next: State): void => {
    state = next
    for (const listener of listeners) listener()
  }

  const start = (): void => {
    if (subscription) return
    const mine = ++generation
    subscription = liveQuery(() => loadSnapshot()).subscribe({
        next: (snapshot: Snapshot) => {
          if (mine === generation) set({ snapshot, loading: false, error: null })
        },
        error: (err: unknown) => {
          if (mine === generation) set({ snapshot: state.snapshot, loading: false, error: message(err) })
        },
      })
  }

  const subscribe = (onStoreChange: () => void): (() => void) => {
    listeners.add(onStoreChange)
    start()
    return () => {
      listeners.delete(onStoreChange)
      if (listeners.size === 0) {
        subscription?.unsubscribe()
        subscription = null
        // следующий подписчик получает свежую генерацию: старые выбросы игнорируются
        generation++
      }
    }
  }

  /** Значение должно быть стабильным между вызовами, иначе React зациклится. */
  const getSnapshot = (): State => state

  /** Принудительная перезагрузка: сразу после записи UI не ждёт сигнала. */
  const refresh = async (): Promise<void> => {
    try {
      set({ snapshot: await loadSnapshot(), loading: false, error: null })
    } catch (err) {
      set({ snapshot: state.snapshot, loading: false, error: message(err) })
    }
  }

  return { subscribe, getSnapshot, refresh }
}

export function useData(): DataState {
  const ref = useRef<ReturnType<typeof createDataStore> | null>(null)
  if (ref.current === null) ref.current = createDataStore()
  const store = ref.current

  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const refresh = useCallback(() => store.refresh(), [store])

  return { snapshot: state.snapshot, loading: state.loading, error: state.error, refresh }
}
