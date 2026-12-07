import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  cancelNotifications,
  reconcileNotifications,
  requestExactAlarms,
  requestNotificationAccess,
  sleepConflict,
  type NotificationStatus,
  type PlannedNap,
} from '../lib/notifications.ts'
import type { Snapshot } from '@rezhim/core/model.ts'

/** Как часто переставлять будильники после изменений данных. Живой запрос Dexie
 *  отдаёт пачку событий подряд; без паузы каждое изменение сна снимало бы и
 *  ставило бы комплект заново. */
const DEBOUNCE_MS = 700

export type UseNotificationsOptions = {
  /** false — перестановка только по явному вызову `reconcile()`. */
  auto?: boolean
  /** Общий план суток (блоки движка): по нему считается пробуждение — конец
   *  текущего планового сна, а не среднее по полосе. */
  plan?: readonly PlannedNap[] | null
}

export type UseNotificationsResult = {
  /** null — ещё не читали состояние плагина. */
  status: NotificationStatus | null
  /** Планировщик доступен (нативная обёртка). */
  available: boolean
  /** Два незакрытых сна — конфликт родителей: будильники молчат до разрешения. */
  conflict: boolean
  /** Явное действие родителя (кнопка в настройках): спросить разрешения. */
  requestAccess: () => Promise<NotificationStatus | null>
  /** Явное действие: открыть системный экран «Будильники и напоминания». */
  requestExact: () => Promise<NotificationStatus | null>
  /** Принудительная перестановка, например после правки настроек. */
  reconcile: () => Promise<NotificationStatus | null>
  /** Снять всё, что поставил модуль. */
  cancel: () => Promise<NotificationStatus | null>
}

/** Подпись только тех данных, от которых зависят будильники. Кормления и
 *  подгузники меняются часто и перестановку вызывать не должны. План входит
 *  целиком: выбор «выезд»/«не спал» меняет пробуждение. */
function signature(snapshot: Snapshot, plan: readonly PlannedNap[] | null | undefined): string {
  const c = snapshot.child
  const sleeps = snapshot.sleeps
    .map((s) => `${s.id}:${s.startAt}:${s.endAt ?? 'run'}:${s.kind}:${s.deletedAt ?? ''}`)
    .sort()
    .join(',')
  const n = c.notifications
  const planSig = (plan ?? []).filter((b) => b.minutes > 0).map((b) => `${b.kind}@${b.start}+${b.minutes}`).join(',')
  return [
    c.birthAt, c.edd ?? '', c.gestationWeeks, c.manualWindowMin ?? '', c.regressionEnabled,
    c.riseTime, c.quietStart, c.quietEnd,
    n.early, n.settle, n.late, n.wake,
    sleeps,
    planSig,
  ].join('|')
}

/**
 * Привязка планировщика уведомлений к снапшоту и общему плану суток.
 *
 * Разрешений он не спрашивает никогда — это делают только `requestAccess` /
 * `requestExact`, которые вешаются на нажатие. `plan` — блоки из
 * `useDayPlan`: пока раньше хук звал `reconcileNotifications(snapshot)` без
 * плана, пробуждение считалось по средней полосе, а не по текущему
 * плановому сну (N4).
 *
 * `auto: false` — перестановка только по явному вызову `reconcile()`.
 */
export function useNotifications(
  snapshot: Snapshot | null,
  options: UseNotificationsOptions = {},
): UseNotificationsResult {
  const auto = options.auto !== false
  const plan = options.plan ?? null
  const [status, setStatus] = useState<NotificationStatus | null>(null)

  // Очередь на одну задачу: параллельные reconcile сняли бы будильники друг
  // у друга. Модуль сам сериализует и хранит поколение; здесь лишь не даём
  // компоненту ставить состояние после размонтирования.
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current !== null) clearTimeout(timer.current)
    }
  }, [])

  const run = useCallback((task: () => Promise<NotificationStatus>) => {
    const next = queue.current.then(task, task)
    queue.current = next.catch(() => undefined)
    return next
      .then((result) => {
        if (mounted.current) setStatus(result)
        return result
      })
      .catch(() => null)
  }, [])

  // Хук вызываем безусловно: порядок хуков не должен меняться, когда снапшот
  // появляется или исчезает.
  const sig = useMemo(() => (snapshot === null ? null : signature(snapshot, plan)), [snapshot, plan])

  const reconcile = useCallback(() => {
    if (snapshot === null) return Promise.resolve(null)
    return run(() => reconcileNotifications(snapshot, Date.now(), plan ?? []))
  }, [run, snapshot, plan])

  const requestAccess = useCallback(() => run(() => requestNotificationAccess()), [run])
  const requestExact = useCallback(() => run(() => requestExactAlarms()), [run])
  const cancel = useCallback(() => run(() => cancelNotifications()), [run])

  useEffect(() => {
    if (!auto || sig === null || snapshot === null) return
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      void reconcile()
    }, DEBOUNCE_MS)
    return () => {
      if (timer.current !== null) clearTimeout(timer.current)
    }
  }, [auto, sig, snapshot, reconcile])

  const conflict = snapshot !== null && sleepConflict(snapshot, Date.now())

  return {
    status,
    available: status?.available ?? false,
    conflict,
    requestAccess,
    requestExact,
    reconcile,
    cancel,
  }
}
