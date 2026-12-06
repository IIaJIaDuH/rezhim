import { SyncError, throwIfAborted, validateBaseUrl } from './security.ts'
import type { AuthInput, AuthResult, Invite, PullResult, PushResult, SyncOperation, SyncTransport, TransportContext, SyncMember } from './types.ts'

export type HttpCall<T> = {
  path: string
  /** Дополнительные заголовки вызова (например, X-Setup-Token при bootstrap). */
  headers?: Record<string, string>
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
  query?: Record<string, string | number>
  decode: (value: unknown) => T
}
/** Реальный контракт задаёт только binding. В инфраструктуре нет придуманных endpoint. */
export interface HttpBinding {
  name: string
  create(input: Omit<AuthInput, 'signal'> & { setupToken: string }): HttpCall<AuthResult>
  join(input: Omit<AuthInput, 'signal'> & { inviteCode: string }): HttpCall<AuthResult>
  connect(): HttpCall<{ members: SyncMember[] }>
  invite(): HttpCall<Invite>
  push(operations: readonly SyncOperation[]): HttpCall<PushResult>
  pull(cursor: number): HttpCall<PullResult>
}
export type HttpOptions = { fetch?: typeof globalThis.fetch; timeoutMs?: number; now?: () => number }

export class JsonHttp {
  private readonly fetcher: typeof globalThis.fetch
  private readonly timeoutMs: number
  private readonly now: () => number
  constructor(options: HttpOptions = {}) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.now = options.now ?? Date.now
  }
  async request<T>(baseUrl: string, call: HttpCall<T>, signal: AbortSignal, token?: string): Promise<T> {
    const base = validateBaseUrl(baseUrl)
    // Вызов не может перенаправить JWT на другой origin или спрятать секрет в URL.
    if (!/^\/[a-zA-Z0-9_\-/]*$/.test(call.path) || call.path.startsWith('//')) throw new SyncError('invalid')
    const url = new URL(`${base}${call.path}`)
    for (const [key, value] of Object.entries(call.query ?? {})) {
      if (!['cursor', 'limit'].includes(key)) throw new SyncError('invalid')
      url.searchParams.set(key, String(value))
    }
    throwIfAborted(signal)
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined
    const cancelled = new Promise<never>((_, reject) => {
      abortListener = () => { controller.abort(); reject(new SyncError('aborted')) }
      signal.addEventListener('abort', abortListener, { once: true })
      timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new SyncError('timeout', true)) }, this.timeoutMs)
    })
    const execute = async () => {
      try {
        const headers: Record<string, string> = { Accept: 'application/json' }
        if (call.headers) {
          // Разрешён ровно один дополнительный заголовок: секрет в URL не уезжает.
          if (Object.keys(call.headers).some((key) => key !== 'X-Setup-Token')) throw new SyncError('invalid')
          const setup = call.headers['X-Setup-Token']
          if (setup) headers['X-Setup-Token'] = setup
        }
        if (call.body !== undefined) headers['Content-Type'] = 'application/json'
        if (token) headers.Authorization = `Bearer ${token}`
        const response = await this.fetcher(url.toString(), {
          method: call.method, headers, body: call.body === undefined ? undefined : JSON.stringify(call.body),
          signal: controller.signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        })
        if (!response.ok) {
          const retry = response.headers.get('Retry-After')
          const delay = retry === null ? null : /^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - this.now())
          const retryAfter = delay !== null && Number.isFinite(delay) ? Math.min(86_400_000, delay) : null
          if (response.status === 401 || response.status === 403) throw new SyncError('auth')
          if (response.status === 429 || response.status >= 500) throw new SyncError('server', true, retryAfter)
          throw new SyncError('invalid')
        }
        let raw: unknown
        try { raw = await response.json() } catch { throw new SyncError('invalid') }
        throwIfAborted(signal)
        try { return call.decode(raw) } catch { throw new SyncError('invalid') }
      } catch (error) {
        if (timedOut) throw new SyncError('timeout', true)
        if (signal.aborted) throw new SyncError('aborted')
        if (error instanceof SyncError) throw error
        throw new SyncError('network', true)
      }
    }
    try { return await Promise.race([execute(), cancelled]) } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (abortListener) signal.removeEventListener('abort', abortListener)
    }
  }
}
export class HttpSyncTransport implements SyncTransport {
  readonly contract: string
  private readonly http: JsonHttp
  constructor(private readonly binding: HttpBinding, options: HttpOptions = {}) {
    this.contract = binding.name
    this.http = new JsonHttp(options)
  }
  create(input: AuthInput & { setupToken: string }) {
    const { signal, ...values } = input
    return this.http.request(input.baseUrl, this.binding.create(values), signal)
  }
  join(input: AuthInput & { inviteCode: string }) {
    const { signal, ...values } = input
    return this.http.request(input.baseUrl, this.binding.join(values), signal)
  }
  connect(context: TransportContext) { return this.authenticated(context, this.binding.connect()) }
  invite(context: TransportContext) { return this.authenticated(context, this.binding.invite()) }
  push(context: TransportContext & { operations: readonly SyncOperation[] }) { return this.authenticated(context, this.binding.push(context.operations)) }
  pull(context: TransportContext & { cursor: number }) { return this.authenticated(context, this.binding.pull(context.cursor)) }
  private authenticated<T>(context: TransportContext, call: HttpCall<T>): Promise<T> {
    return this.http.request(context.session.baseUrl, call, context.signal, context.session.token)
  }
}
