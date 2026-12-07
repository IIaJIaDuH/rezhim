import type { SafeErrorCode } from './types.ts'

const MESSAGES: Record<SafeErrorCode, string> = {
  offline: 'Нет сети. Изменения сохранены на устройстве и будут отправлены позже.',
  timeout: 'Сервер не ответил вовремя. Очередь сохранена; повторим позже.',
  aborted: 'Синхронизация отменена. Неотправленные изменения сохранены.',
  auth: 'Доступ устройства отклонён. Отключите его и подключите заново по приглашению.',
  network: 'Не удалось связаться с сервером. Проверьте сеть и адрес API.',
  server: 'Сервер временно недоступен. Изменения остаются в очереди.',
  invalid: 'Сервер или адаптер вернул некорректные данные. Курсор не сдвинут.',
  unconfigured: 'Синхронизация ещё не настроена: требуется контракт сервера и адаптер данных.',
  storage: 'Не удалось прочитать или сохранить очередь на устройстве.',
  busy: 'Синхронизация уже выполняется в другой вкладке. Повторите позже.',
}
export class SyncError extends Error {
  readonly code: SafeErrorCode
  readonly retryable: boolean
  readonly retryAfterMs: number | null
  constructor(code: SafeErrorCode, retryable = false, retryAfterMs: number | null = null) {
    super(MESSAGES[code])
    this.name = 'SyncError'
    this.code = code
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}
/** Не передаём сообщения fetch/сервера/адаптера наружу: они могут содержать JWT или персональные данные. */
export function safeError(error: unknown, fallback: SafeErrorCode = 'invalid'): SyncError {
  return error instanceof SyncError ? new SyncError(error.code, error.retryable, error.retryAfterMs) : new SyncError(fallback)
}
export function validateBaseUrl(input: string): string {
  let url: URL
  const raw = input.trim()
  try { url = new URL(raw) } catch { throw new Error('Адрес API должен быть полным HTTPS-адресом.') }
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1]
  if (!authority || /[\\\s]/.test(raw) || authority.endsWith(':')) throw new Error('Адрес API должен быть полным HTTPS-адресом без неоднозначного логина или порта.')
  if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)
    || (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname))) {
    throw new Error('Адрес API: используйте HTTPS без логина, пароля, параметров и фрагмента; HTTP допустим только для localhost или 127.0.0.1.')
  }
  return url.toString().replace(/\/+$/, '')
}
/** Неполная authority остаётся в React memory. Этот фильтр используется также для очистки старых черновиков. */
export function persistedDraftUrl(input: string): string | null {
  if (!input.trim()) return ''
  try {
    const value = validateBaseUrl(input)
    const url = new URL(value)
    const host = url.hostname
    if (!['localhost', '127.0.0.1'].includes(host) && !host.includes('.')) return null
    // Числовой password до @ синтаксически похож на port. Для draft authority с port должна быть закрыта '/'.
    const authority = /^https?:\/\/([^/?#]+)(\/|$)/i.exec(input.trim())
    if (authority?.[1]?.includes(':') && !authority[2]) return null
    return url.port && url.pathname === '/' ? `${value}/` : value
  } catch { return null }
}
export function retryDelayMs(attempt: number, random: number): number {
  const base = 1000 * 2 ** Math.min(19, Math.max(0, attempt - 1))
  return Math.min(300_000, Math.round(base * (1 + Math.min(1, Math.max(0, random)) * 0.25)))
}
export function defaultBaseUrl(): string {
  if (typeof location !== 'undefined' && location.protocol === 'https:' && location.hostname === 'glazkam.ru') return location.origin
  return ''
}
export function secureId(): string {
  if (!globalThis.crypto?.randomUUID) throw new SyncError('storage')
  return globalThis.crypto.randomUUID()
}
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new SyncError('aborted')
}

/** Пути, которые UI может вызвать с JWT семьи через FamilySyncClient (токен в UI не попадает). */
export const AUXILIARY_PATH = /^\/v1\/(push\/(vapid-public-key|subscription|schedule|cancel|jobs)|agent\/(info|connect-code)|devices\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|nanny\/(config|signal|poll|alert))$/
