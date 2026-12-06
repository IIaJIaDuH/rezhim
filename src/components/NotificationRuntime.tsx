/** Глобальный рантайм уведомлений: один на всё приложение, живёт выше вкладок.
 *
 *  Здесь сходятся три вещи, которые раньше расходились:
 *  - общий план суток (`useDayPlan`) — и экран «План», и будильники видят
 *    одно и то же решение родителя («следующий сон раньше», «выезд», «не спал»);
 *  - нативные будильники (`useNotifications` с планом) — пробуждение по концу
 *    текущего планового сна, а не по средней полосе;
 *  - Web Push для установленного PWA — только если есть подключение к семье,
 *    родитель явно включил push и подписка жива.
 *
 *  Разрешений на монтировании не спрашиваем никогда: `requestAccess`,
 *  `requestExact`, `requestPushPermission` зовутся только с кнопок
 *  `NotificationControls`. Токен семьи сюда не попадает — только `PushApi`. */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useDayPlan, type UseDayPlanResult } from '../hooks/useDayPlan.ts'
import { useNotifications, type UseNotificationsResult } from '../hooks/useNotifications.ts'
import { useNow } from '../ui/useNow.ts'
import { errorMessage } from '../ui/format.ts'
import {
  disablePush,
  pushEnvironment,
  pushUnsupportedReason,
  pushErrorText,
  readPushOptIn,
  requestPushPermission,
  subscribePush,
  syncPushJobs,
  writePushOptIn,
  PushError,
  type PushApi,
} from '../lib/webPush.ts'
import type { Block } from '../lib/engine.ts'
import type { Snapshot } from '../lib/model.ts'

export type PushState = {
  /** Поддерживается ли Web Push в этой среде; null — причин нет. */
  unsupportedReason: string | null
  /** Родитель включил push (не-секретный флаг). */
  optIn: boolean
  /** Есть живая подписка браузера. */
  subscribed: boolean
  /** Есть подключение к семье для push-маршрутов. */
  connected: boolean
  /** Последнее сообщение push-подсистемы (успех/ошибка), по-русски. */
  message: string | null
  /** Идёт подписка/перестановка — кнопки блокируются. */
  busy: boolean
}

export type NotificationRuntimeValue = {
  snapshot: Snapshot | null
  dayPlan: UseDayPlanResult
  native: UseNotificationsResult
  push: PushState
  /** Явное действие: включить Web Push (разрешение + подписка + opt-in). */
  enablePush: () => Promise<void>
  /** Явное действие: выключить Web Push и отозвать подписку. */
  disablePush: () => Promise<void>
}

const NotificationContext = createContext<NotificationRuntimeValue | null>(null)

const initialPush = (reason: string | null): PushState => ({
  unsupportedReason: reason,
  optIn: false,
  subscribed: false,
  connected: false,
  message: null,
  busy: false,
})

/**
 * Обёртка корня приложения. Остаётся смонтированной при смене вкладок, поэтому
 * будильники не переставляются при каждой навигации и решение по плану не
 * теряется. `pushApi: null` — «не подключено»: сетевых запросов нет.
 */
export function NotificationRuntime({
  snapshot,
  pushApi,
  children,
}: {
  snapshot: Snapshot | null
  pushApi: PushApi | null
  children: ReactNode
}): ReactNode {
  const now = useNow(30_000)
  const dayPlan = useDayPlan(snapshot, now)
  const planBlocks = dayPlan.plan?.blocks ?? null
  const native = useNotifications(snapshot, { auto: true, plan: planBlocks })

  const [push, setPush] = useState<PushState>(() => initialPush(pushUnsupportedReason(pushEnvironment())))
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null)

  // Регистрация SW нужна только для подписки; ищем готовую, новую не создаём —
  // её ставит Workbox при обычной загрузке PWA.
  useEffect(() => {
    let cancelled = false
    const env = pushEnvironment()
    if (pushUnsupportedReason(env) !== null || !('serviceWorker' in navigator)) return
    void navigator.serviceWorker
      .getRegistration()
      .then((reg) => {
        if (!cancelled) setRegistration(reg ?? null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const refreshSubscription = useCallback(async () => {
    const optIn = await readPushOptIn()
    let subscribed = false
    if (registration) {
      try {
        subscribed = (await registration.pushManager.getSubscription()) !== null
      } catch {
        subscribed = false
      }
    }
    setPush((p) => ({ ...p, optIn, subscribed, connected: pushApi?.connected ?? false }))
  }, [registration, pushApi])

  useEffect(() => {
    void refreshSubscription()
  }, [refreshSubscription])

  // Перестановка job'ов на сервере — только при живом подключении, opt-in и подписке.
  useEffect(() => {
    if (snapshot === null || pushApi === null || !push.optIn || !push.subscribed) return
    if (!pushApi.connected) {
      setPush((p) => ({ ...p, connected: false }))
      return
    }
    const timer = setTimeout(() => {
      void syncPushJobs(pushApi, snapshot, planBlocks ?? [], Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone)
        .then((r) => setPush((p) => ({ ...p, connected: true, message: r.scheduled === 0 ? 'будильников на сервере не требуется' : `на сервере ${r.scheduled} будильников${r.quiet ? `, ${r.quiet} в тихих часах сдвинуты` : ''}` })))
        .catch((e: unknown) => setPush((p) => ({ ...p, message: e instanceof PushError ? e.message : errorMessage(e) })))
    }, 900)
    return () => clearTimeout(timer)
  }, [snapshot, planBlocks, pushApi, push.optIn, push.subscribed])

  const enablePush = useCallback(async () => {
    const reason = pushUnsupportedReason(pushEnvironment())
    if (reason !== null) {
      setPush((p) => ({ ...p, unsupportedReason: reason, message: reason }))
      return
    }
    if (pushApi === null || !pushApi.connected) {
      setPush((p) => ({ ...p, message: 'сначала подключитесь к семье — push идёт через её сервер' }))
      return
    }
    if (registration === null) {
      setPush((p) => ({ ...p, message: 'service worker ещё не готов — откройте приложение ещё раз' }))
      return
    }
    setPush((p) => ({ ...p, busy: true, message: null }))
    try {
      const permission = await requestPushPermission()
      if (permission !== 'granted') {
        setPush((p) => ({ ...p, busy: false, message: pushErrorText(permission === 'denied' ? 'denied' : 'unsupported') }))
        return
      }
      await subscribePush(pushApi, registration, snapshot?.child.notifications ?? { early: true, settle: true, late: true, wake: false })
      await writePushOptIn(true)
      setPush((p) => ({ ...p, busy: false, optIn: true, subscribed: true, connected: true, message: 'push включён для этого устройства' }))
    } catch (e) {
      setPush((p) => ({ ...p, busy: false, message: e instanceof PushError ? e.message : errorMessage(e) }))
    }
  }, [pushApi, registration, snapshot])

  const onDisablePush = useCallback(async () => {
    if (pushApi === null) return
    setPush((p) => ({ ...p, busy: true }))
    try {
      await disablePush(pushApi, registration)
      setPush((p) => ({ ...p, busy: false, optIn: false, subscribed: false, message: 'push выключен, подписка отозвана' }))
    } catch (e) {
      setPush((p) => ({ ...p, busy: false, message: e instanceof PushError ? e.message : errorMessage(e) }))
    }
  }, [pushApi, registration])

  const value = useMemo<NotificationRuntimeValue>(
    () => ({ snapshot, dayPlan, native, push, enablePush, disablePush: onDisablePush }),
    [snapshot, dayPlan, native, push, enablePush, onDisablePush],
  )

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>
}

/** Доступ к рантайму из любого экрана (Настройки, План, Сейчас). Вне
 *  провайдера — явная ошибка: интеграция должна быть честной. */
/** Блоки текущего плана; null — когда runtime не смонтирован (или план не посчитан). */
export function usePlanBlocks(): readonly Block[] | null {
  const runtime = useContext(NotificationContext)
  return runtime?.dayPlan.plan?.blocks ?? null
}

export function useNotificationRuntime(): NotificationRuntimeValue {
  const ctx = useContext(NotificationContext)
  if (ctx === null) throw new Error('useNotificationRuntime: приложение не обёрнуто в NotificationRuntime')
  return ctx
}

/* ------------------------------------------------------------ контролы */

const buttonClass = 'tap min-h-[48px] rounded-xl border border-[var(--line)] bg-[var(--surface)] px-4 text-[16px] disabled:opacity-60'
const primaryClass = 'tap min-h-[48px] rounded-xl bg-[var(--accent)] text-[16px] text-[var(--accent-ink)] disabled:opacity-60'

/** Блок «Уведомления» для экрана «Настройки». Ничего не спрашивает сам:
 *  каждая кнопка — явное действие родителя. Честно показывает: платформа,
 *  разрешение, точность, конфликты, push и его недоступность. */
export function NotificationControls(): ReactNode {
  const { native, push, enablePush, disablePush } = useNotificationRuntime()
  const status = native.status
  const isNative = status !== null && status.permission !== 'unsupported'

  return (
    <section className="flex flex-col gap-3" aria-labelledby="notif-heading">
      <h2 id="notif-heading" className="text-[16px] font-medium">
        Уведомления
      </h2>

      {native.conflict ? (
        <p role="alert" className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3 text-[14px] text-[var(--warn)]">
          два незакрытых сна — будильники молчат, пока не закроете лишний в журнале
        </p>
      ) : null}

      {isNative ? (
        <>
          <p className="text-[14px] text-[var(--muted)]">{status?.message ?? 'состояние уведомлений ещё не прочитано'}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} onClick={() => void native.requestAccess()} disabled={status?.permission === 'granted'}>
              {status?.permission === 'granted' ? 'Уведомления разрешены' : 'Разрешить уведомления'}
            </button>
            <button type="button" className={buttonClass} onClick={() => void native.requestExact()} disabled={status?.permission !== 'granted' || status.exact}>
              {status?.exact ? 'Точные будильники включены' : 'Точные будильники'}
            </button>
          </div>
          <p className="text-[14px] text-[var(--muted)]">
            будильники пересчитываются после каждого записанного сна и по выбранному плану; в тихие часы — без звука
          </p>
        </>
      ) : (
        <p className="text-[14px] text-[var(--muted)]">
          в этой сборке локальные будильники работают только в Android-приложении; в браузере — push для установленного PWA (ниже) или расчёт при открытии
        </p>
      )}

      <div className="flex flex-col gap-2 border-t border-[var(--line)] pt-3">
        <h3 className="text-[16px] font-medium">Push на iPhone и в браузере</h3>
        {push.unsupportedReason !== null ? (
          <p className="text-[14px] text-[var(--muted)]">{push.unsupportedReason}</p>
        ) : (
          <>
            <p className="text-[14px] text-[var(--muted)]">
              {push.optIn
                ? push.subscribed
                  ? 'включено: сервер семьи шлёт будильники по плану на это устройство'
                  : 'включено, но подписка слетела — включите заново'
                : 'выключено; облако не используется, пока вы сами не включите'}
              {!push.connected && push.optIn ? ' · нет подключения к семье' : ''}
            </p>
            <div className="flex flex-wrap gap-2">
              {push.optIn ? (
                <button type="button" className={buttonClass} onClick={() => void disablePush()} disabled={push.busy}>
                  Выключить push
                </button>
              ) : (
                <button type="button" className={primaryClass} onClick={() => void enablePush()} disabled={push.busy}>
                  Включить push
                </button>
              )}
            </div>
            {push.message ? (
              <p role="status" aria-live="polite" className="text-[14px] text-[var(--muted)]">
                {push.message}
              </p>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
