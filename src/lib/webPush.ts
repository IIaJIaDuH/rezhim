/** Web Push для установленного PWA (iPhone 16.4+, Chrome): клиент.
 *
 *  Что здесь есть:
 *  - `PushApi` — единственный контракт с сетью. Токен живёт в синк-клиенте;
 *    этот модуль его никогда не видит, не логирует и не кладёт в props.
 *  - чистая планирока `pushJobsFor(snapshot, plan, nowMs, flags)`: превращает
 *    дедлайны `planNotifications` в job'ы сервера (key/kind/dueAt/title/body),
 *    отбрасывает прошлое, горизонт ≤ 48 ч, уважает флаги и тихие часы;
 *  - граница: `subscribePush`, `syncPushJobs`, `disablePush` — только через
 *    `PushApi`, все вызовы сериализованы и защищены поколением, чтобы отписка
 *    не проиграла гонку позднему `schedule`.
 *  - `pushOptIn` — НЕ-секретный флаг согласия в `db.settings` (ключ
 *    `pushOptIn`): запоминаем «родитель включил», но никогда — ключи/подписку.
 *
 *  Чего здесь нет: автоматических запросов разрешения. `Notification.requestPermission`
 *  и `pushManager.subscribe` зовутся только из явного действия родителя.
 *  Внешняя доставка (реальный VAPID, телефоны) в тестах НЕ проверяется.
 */
import { db } from './db.ts'
import { planNotifications, type PlannedAlert, type PlannedNap } from './notifications.ts'
import { localDayKey } from '@rezhim/core/engine.ts'
import type { Snapshot } from '@rezhim/core/model.ts'

/* ------------------------------------------------------------------ PushApi */

/** Единственный контракт с сетью для push-маршрутов. Реализует синк-клиент
 *  (`createPushApi` в src/lib/sync/pushApi.ts): он держит JWT и жёсткие
 *  заголовки, этот модуль только называет относительный путь. */
export type PushApi = {
  /** Есть активная авторизованная сессия. false — никаких запросов не делаем. */
  readonly connected: boolean
  /** Относительный путь строго под `/v1/push/...`; метод и тело — как в docs/SYNC.md §4.2. */
  request<T>(path: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE', body?: unknown): Promise<T>
}

/** Ошибка границы: код — для решения, текст — для родителя. Никаких тел ответа
 *  и токенов в сообщении. */
export class PushError extends Error {
  readonly code: PushErrorCode
  constructor(code: PushErrorCode, message: string) {
    super(message)
    this.name = 'PushError'
    this.code = code
  }
}
export type PushErrorCode = 'offline' | 'auth' | 'unsupported' | 'denied' | 'not-installed' | 'invalid' | 'server' | 'network' | 'aborted' | 'timeout'

/** Текст по-русски для кода синк-клиента (`SyncError.code`) или своего. */
export function pushErrorText(code: string | undefined, fallback = 'неизвестная ошибка'): string {
  switch (code) {
    case 'offline': return 'нет сети — попробуйте позже'
    case 'auth': return 'семейный доступ не авторизован — переподключитесь в настройках семьи'
    case 'unsupported': return 'это устройство или браузер не поддерживает Web Push'
    case 'denied': return 'уведомления запрещены в настройках браузера'
    case 'not-installed': return 'на iPhone Web Push работает только после установки на домашний экран (iOS 16.4+)'
    case 'invalid': return 'сервер отклонил запрос — обновите приложение'
    case 'server': return 'сервер недоступен, попробуйте позже'
    case 'network': return 'нет сети — попробуйте позже'
    case 'timeout': return 'сервер не ответил вовремя'
    case 'aborted': return 'действие отменено'
    default: return fallback
  }
}

/* ------------------------------------------------------- возможности среды */

export type PushEnvironment = {
  /** Secure context (https или localhost) — без него Push API нет. */
  secure: boolean
  /** ServiceWorker и PushManager есть в браузере. */
  pushManager: boolean
  /** Notification API есть. */
  notification: boolean
  /** Запущено как установленное PWA (standalone / display-mode). */
  standalone: boolean
  /** iOS (iPadOS тоже представляется как Mac при тач-экране). */
  ios: boolean
}

export function pushEnvironment(nav: NavigatorLike = navigatorLike(), win: WindowLike = windowLike()): PushEnvironment {
  const ua = `${nav.userAgent ?? ''} ${nav.platform ?? ''}`.toLowerCase()
  const ipadTouch = /macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1
  const ios = /iphone|ipad|ipod/.test(ua) || ipadTouch
  const standalone = win.standalone === true || (nav.standalone ?? false) === true
  return {
    secure: win.secure === true || /^(https:|localhost$|127\.0\.0\.1$|\[::1\]$)/.test(`${win.protocol ?? ''}${win.hostname ?? ''}`),
    pushManager: typeof win.pushManager !== 'undefined' && typeof nav.serviceWorker !== 'undefined',
    notification: typeof win.Notification !== 'undefined',
    standalone,
    ios,
  }
}

/** Почему Web Push здесь точно нет; null — можно предлагать включить. */
export function pushUnsupportedReason(env: PushEnvironment): string | null {
  if (!env.secure) return 'Web Push работает только по https (или на localhost)'
  if (!env.pushManager) return 'браузер не поддерживает Service Worker / Push API'
  if (!env.notification) return 'браузер не поддерживает уведомления'
  if (env.ios && !env.standalone) return 'на iPhone Web Push работает только в приложении с домашнего экрана (iOS 16.4+): «Поделиться» → «На экран Домой»'
  return null
}

/* ------------------------------------------------------------- opt-in flag */

const OPT_IN_KEY = 'pushOptIn'

/** Согласие родителя на облачный push: не секрет, храним открыто. */
export async function readPushOptIn(): Promise<boolean> {
  try {
    const row = await db.settings.get(OPT_IN_KEY)
    return row?.value === '1'
  } catch {
    return false
  }
}

export async function writePushOptIn(value: boolean): Promise<void> {
  await db.settings.put({ key: OPT_IN_KEY, value: value ? '1' : '0' })
}

/* ------------------------------------------------------------ чистая часть */

export type PushJob = {
  key: string
  kind: 'early' | 'settle' | 'late' | 'wake'
  dueAt: string
  title: string
  body: string
}

/** Ключ слота: вид + локальная дата + момент, чтобы замена по `key` была
 *  предсказуемой, а два разных сигнала одного вида в сутки не схлопывались. */
export function pushJobKey(kind: PlannedAlert['kind'], atMs: number): string {
  return `${kind}:${localDayKey(atMs)}:${atMs}`
}

/** Горизонт сервера (docs/SYNC.md §4.2): не дальше 48 ч, не раньше now − 60 с.
 *  Брать чуть уже, чтобы запрос не дошёл уже просроченным. */
export const PUSH_HORIZON_MS = 48 * 60 * 60 * 1000
export const PUSH_MIN_LEAD_MS = 60 * 1000

export function pushJobsFor(snapshot: Snapshot, plan: readonly PlannedNap[], nowMs: number): PushJob[] {
  // Горизонт планировщицы (2 суток) уже ≤ серверного (48 ч); режем ещё раз,
  // чтобы `now` у клиента и сервера не разошлись на границе.
  const alerts = planNotifications(snapshot, nowMs, plan).filter((a) => a.at > nowMs + PUSH_MIN_LEAD_MS && a.at <= nowMs + PUSH_HORIZON_MS)
  return alerts.map((a) => ({
    key: pushJobKey(a.kind, a.at),
    kind: a.kind,
    dueAt: new Date(a.at).toISOString(),
    title: a.title.slice(0, 120),
    body: a.body.slice(0, 500),
  }))
}

/** Что отправить в `POST /v1/push/cancel`: ключи, которых больше нет в плане.
 *  Только свои (`kind:...`) — чужие job'ы сервера не трогаем. */
export function stalePushKeys(previous: readonly string[], next: readonly PushJob[]): string[] {
  const keep = new Set(next.map((j) => j.key))
  return previous.filter((k) => !keep.has(k))
}

/* -------------------------------------------------------------- граница */

type ScheduleResult = { jobs: Array<{ key: string; status: string; reason?: string }> }
type CancelResult = { cancelled: string[]; notFound: string[] }

/** Всё, что трогает сеть или подписку, идёт через одну очередь: подписка,
 *  отписка и перестановка job'ов не могут перебить друг друга. Поздний ответ
 *  на `schedule` после `disablePush` не воскресит подписку — отменяем по поколению. */
let generation = 0
let queue: Promise<unknown> = Promise.resolve()
let lastKeys: readonly string[] = []

function enqueue<T>(task: (mine: number, isStale: () => boolean) => Promise<T>): Promise<T> {
  const mine = ++generation
  const run = queue.then(() => task(mine, () => mine !== generation), () => task(mine, () => mine !== generation))
  queue = run.catch(() => undefined)
  return run
}

/** Для тестов: очистить состояние модуля между сценариями. */
export function resetPushClientState(): void {
  generation += 1
  queue = Promise.resolve()
  lastKeys = []
}

const applicationServerKey = (publicKey: string): BufferSource => {
  const raw = atob(publicKey)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

/** Подписать это устройство: ключ VAPID → `pushManager.subscribe` → PUT на
 *  сервер. Только по явному жесту родителя: перед этим UI уже спросил
 *  разрешение (`requestPushPermission`) и убедился, что PWA установлено. */
export function subscribePush(api: PushApi, swReg: ServiceWorkerRegistrationLike, flags: Snapshot['child']['notifications']): Promise<{ endpoint: string }> {
  return enqueue(async (_mine, isStale) => {
    if (!api.connected) throw new PushError('offline', pushErrorText('offline'))
    const key = await api.request<{ publicKey: string }>('/v1/push/vapid-public-key', 'GET')
    if (!key?.publicKey) throw new PushError('invalid', 'сервер не отдал ключ VAPID — push выключен на сервере')
    const sub = await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(key.publicKey) })
    if (isStale()) {
      // Нас обогнали (отписка) — подписку больше не считаем своей.
      await sub.unsubscribe().catch(() => undefined)
      throw new PushError('aborted', pushErrorText('aborted'))
    }
    const json = sub.toJSON()
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new PushError('invalid', 'браузер отдал подписку без ключей')
    await api.request('/v1/push/subscription', 'PUT', { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }, flags })
    if (isStale()) {
      // Подписку успели отозвать, пока шли до сервера: повторяем DELETE, чтобы не висела.
      await api.request('/v1/push/subscription', 'DELETE', { endpoint: json.endpoint }).catch(() => undefined)
      throw new PushError('aborted', pushErrorText('aborted'))
    }
    return { endpoint: json.endpoint }
  })
}

/** Явное действие: спросить разрешение у браузера. Возвращает состояние;
 *  НЕ подписывает и НЕ пишет opt-in — это отдельные шаги родителя. */
export async function requestPushPermission(): Promise<NotificationPermission | 'unsupported'> {
  const env = pushEnvironment()
  if (pushUnsupportedReason(env) !== null) return 'unsupported'
  if (env.notification === false) return 'unsupported'
  try {
    return await Notification.requestPermission()
  } catch {
    return 'denied'
  }
}

/** Переставить job'ы на сервере по текущему плану и снять устаревшие. */
export function syncPushJobs(api: PushApi, snapshot: Snapshot, plan: readonly PlannedNap[], nowMs: number, tz: string): Promise<{ scheduled: number; cancelled: number; quiet: number }> {
  return enqueue(async () => {
    if (!api.connected) throw new PushError('offline', pushErrorText('offline'))
    const jobs = pushJobsFor(snapshot, plan, nowMs)
    const quietStart = snapshot.child.quietStart
    const quietEnd = snapshot.child.quietEnd
    const result = await api.request<ScheduleResult>('/v1/push/schedule', 'POST', { jobs, quietStart, quietEnd, tz })
    const stale = stalePushKeys(lastKeys, jobs)
    let cancelled = 0
    if (stale.length > 0) {
      const c = await api.request<CancelResult>('/v1/push/cancel', 'POST', { keys: stale })
      cancelled = Array.isArray(c?.cancelled) ? c.cancelled.length : 0
    }
    lastKeys = jobs.map((j) => j.key)
    const quiet = Array.isArray(result?.jobs) ? result.jobs.filter((j) => j.status === 'deferred').length : 0
    return { scheduled: jobs.length, cancelled, quiet }
  })
}

/** Отключить: отозвать подписку на сервере, погасить opt-in, снять job'ы. */
export function disablePush(api: PushApi, swReg: ServiceWorkerRegistrationLike | null): Promise<void> {
  return enqueue(async () => {
    await writePushOptIn(false)
    lastKeys = []
    // Браузерную подписку снимаем даже без сети — локально это работает всегда.
    if (swReg) await swReg.pushManager.getSubscription().then((s) => s?.unsubscribe()).catch(() => undefined)
    if (!api.connected) return
    await api.request('/v1/push/subscription', 'DELETE', {}).catch(() => undefined)
    await api.request('/v1/push/cancel', 'POST', { keys: [] }).catch(() => undefined)
  })
}

/* ------------------------------------------------------- DOM-типы (мягко) */

/** Минимальные формы, чтобы не зависеть от lib.dom в тестах и не тянуть
 *  глобальные типы в чистую часть. */
export type NavigatorLike = { userAgent?: string; platform?: string; maxTouchPoints?: number; serviceWorker?: unknown; standalone?: boolean }
export type WindowLike = { secure?: boolean; protocol?: string; hostname?: string; standalone?: boolean; Notification?: unknown; pushManager?: unknown }
export type ServiceWorkerRegistrationLike = {
  pushManager: {
    subscribe(opts: { userVisibleOnly: boolean; applicationServerKey: BufferSource }): Promise<PushSubscriptionLike>
    getSubscription(): Promise<PushSubscriptionLike | null>
  }
}
export type PushSubscriptionLike = {
  unsubscribe(): Promise<boolean>
  toJSON(): { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
}

function navigatorLike(): NavigatorLike {
  return typeof navigator === 'undefined' ? {} : (navigator as unknown as NavigatorLike)
}
function windowLike(): WindowLike {
  return typeof window === 'undefined' ? {} : (window as unknown as WindowLike)
}
