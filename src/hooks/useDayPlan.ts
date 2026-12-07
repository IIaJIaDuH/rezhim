import { useCallback, useEffect, useMemo, useState } from 'react'
import { readDayPlanChoice, writeDayPlanChoice, planInputOf, resolveDayPlan, type DayPlan, type DayPlanChoice } from '../lib/dayPlan.ts'
import { localDayKey } from '@rezhim/core/engine.ts'
import type { Snapshot } from '@rezhim/core/model.ts'

export type UseDayPlanResult = {
  /** Готовый план (базовый + решение родителя) либо причина, почему его нет. */
  plan: DayPlan | null
  /** Русский текст, почему план не построить; null — всё хорошо. */
  error: string | null
  /** Текущее решение родителя на эти сутки (null — план базовый). */
  choice: DayPlanChoice | null
  /** Применить решение (перезапишет прежнее на эти сутки). */
  choose: (choice: DayPlanChoice) => Promise<void>
  /** Убрать решение, вернуться к базовому плану. */
  reset: () => Promise<void>
}

/**
 * Общий план суток — для экрана «План» и для глобального рантайма
 * уведомлений. Решение родителя («следующий сон раньше», «выезд», «не спал»)
 * хранится в `db.settings` на локальную дату, а план каждый раз
 * пересобирается из фактов: правка конца сна меняет остаток дня и в UI, и в
 * будильниках одновременно. Причина невозможности — `{ error }`, по мусору
 * план не строится.
 */
export function useDayPlan(snapshot: Snapshot | null, nowMs: number): UseDayPlanResult {
  const day = localDayKey(nowMs)
  const [choice, setChoice] = useState<DayPlanChoice | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Решение живёт в Dexie: liveQuery реагирует и на запись из другой вкладки.
  useEffect(() => {
    let cancelled = false
    setChoice(null)
    void readDayPlanChoice(day)
      .then((c) => {
        if (!cancelled) setChoice(c)
      })
      .catch(() => {
        if (!cancelled) setLoadError('не удалось прочитать сохранённое решение по плану')
      })
    return () => {
      cancelled = true
    }
  }, [day])

  const resolved = useMemo(() => {
    if (snapshot === null) return { plan: null, error: null as string | null }
    const input = planInputOf(snapshot.child, snapshot.sleeps, nowMs)
    const r = resolveDayPlan(input, choice, nowMs)
    return r.ok ? { plan: r.plan, error: null as string | null } : { plan: null, error: r.reason }
  }, [snapshot, choice, nowMs])

  // Решение применяем сразу, запись в Dexie — следом: клик обязан менять план
  // тем же кадром, а не через ожидание IndexedDB.
  const choose = useCallback(
    async (next: DayPlanChoice) => {
      setChoice(next)
      try {
        await writeDayPlanChoice(day, next)
      } catch {
        setLoadError('решение по плану не сохранилось — при перезагрузке его не будет')
      }
    },
    [day],
  )

  const reset = useCallback(async () => {
    setChoice(null)
    try {
      await writeDayPlanChoice(day, null)
    } catch {
      setLoadError('сброс решения не сохранился')
    }
  }, [day])

  return {
    plan: resolved.plan,
    error: loadError ?? resolved.error,
    choice,
    choose,
    reset,
  }
}
