import { afterEach, describe, expect, it, vi } from 'vitest'
import { JsonHttp } from './transport.ts'
import { SyncError } from './security.ts'

const decode = (value: unknown) => value
const url = 'https://glazkam.ru'
afterEach(() => vi.useRealTimers())

describe('HTTP граница', () => {
  it('не раскрывает JWT в URL или сообщении 401 и не следует redirect', async () => {
    const token = 'private-device-credential'
    let seenUrl = ''; let init: RequestInit | undefined
    const http = new JsonHttp({ fetch: async (input, options) => {
      seenUrl = String(input); init = options
      return new Response(JSON.stringify({ error: token }), { status: 401 })
    } })
    const error = await http.request(url, { path: '/fixture/pull', method: 'GET', decode }, new AbortController().signal, token).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(SyncError)
    expect((error as SyncError).code).toBe('auth')
    expect(String(error)).not.toContain(token)
    expect(seenUrl).not.toContain(token)
    expect(init?.redirect).toBe('error')
    expect(init?.credentials).toBe('omit')
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`)
  })
  it('прерывает зависший запрос и сохраняет безопасную ошибку', async () => {
    let entered!: () => void
    const ready = new Promise<void>((resolve) => { entered = resolve })
    let networkSignal: AbortSignal | null = null
    const http = new JsonHttp({ fetch: async (_input, options) => {
      networkSignal = options?.signal as AbortSignal; entered()
      return new Promise<Response>(() => {})
    } })
    const controller = new AbortController()
    const request = http.request(url, { path: '/fixture/pull', method: 'GET', decode }, controller.signal).catch((error: unknown) => error)
    await ready; controller.abort()
    expect((await request as SyncError).code).toBe('aborted')
    expect((networkSignal as AbortSignal | null)?.aborted).toBe(true)
  })
  it('ограничивает timeout также для зависшего чтения тела', async () => {
    vi.useFakeTimers()
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')) } })
    const http = new JsonHttp({ timeoutMs: 500, fetch: async () => new Response(body) })
    const request = http.request(url, { path: '/fixture/pull', method: 'GET', decode }, new AbortController().signal).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(500)
    expect((await request as SyncError).code).toBe('timeout')
  })
  it('учитывает Retry-After и не пересылает тело ошибки сервера', async () => {
    const http = new JsonHttp({ fetch: async () => new Response('private text', { status: 429, headers: { 'Retry-After': '7' } }) })
    const error = await http.request(url, { path: '/fixture/push', method: 'POST', body: {}, decode }, new AbortController().signal).catch((error: unknown) => error)
    expect((error as SyncError).retryAfterMs).toBe(7000)
    expect((error as SyncError).retryable).toBe(true)
    expect(String(error)).not.toContain('private text')
  })
  it('отклоняет подмену origin и query с секретом до сетевого запроса', async () => {
    let requests = 0
    const http = new JsonHttp({ fetch: async () => { requests++; return new Response('{}') } })
    for (const path of ['//evil.test', 'https://evil.test', '/pull?token=secret']) {
      await expect(http.request(url, { path, method: 'GET', decode }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid' })
    }
    await expect(http.request(url, { path: '/pull', method: 'GET', query: { token: 'secret' }, decode }, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid' })
    expect(requests).toBe(0)
  })
})
