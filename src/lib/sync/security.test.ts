import { describe, expect, it, vi } from 'vitest'
import { defaultBaseUrl, retryDelayMs, validateBaseUrl } from './security.ts'
import { apiPath } from './rezhimTransport.ts'

describe('адрес и повторы синхронизации', () => {
  it('разрешает HTTPS и HTTP только для локальной разработки', () => {
    expect(validateBaseUrl('https://glazkam.ru/')).toBe('https://glazkam.ru')
    expect(validateBaseUrl('http://127.0.0.1:8080/api/')).toBe('http://127.0.0.1:8080/api')
    expect(validateBaseUrl('http://localhost:8080')).toBe('http://localhost:8080')
    for (const value of ['http://glazkam.ru', 'https://user:secret@example.com', 'https://example.com/?token=secret', 'https://example.com/#secret', '//example.com', 'file:///tmp/a', 'http://localhost.evil.test', 'http://192.168.1.1']) {
      expect(() => validateBaseUrl(value)).toThrow('Адрес')
    }
  })

  it('экспоненциально увеличивает ожидание и ограничивает его пятью минутами', () => {
    expect([1, 2, 3, 9, 20].map((attempt) => retryDelayMs(attempt, 0))).toEqual([1000, 2000, 4000, 256000, 300000])
    expect(retryDelayMs(1, 0.5)).toBe(1125)
  })
})

describe('публичный прокси /api', () => {
  it('предлагает базу /api только на известных HTTPS-хостах, не меняя origin', () => {
    try {
      for (const hostname of ['glazkam.ru', 'rezhim.glazkam.ru']) {
        const site = new URL(`https://${hostname}:8443/`)
        vi.stubGlobal('location', site)
        expect(defaultBaseUrl()).toBe(`${site.origin}/api`)
        expect(defaultBaseUrl() + apiPath(defaultBaseUrl(), '/v1/join')).toBe(`${site.origin}/api/join`)
      }
      for (const other of ['http://glazkam.ru', 'https://not-glazkam.ru', 'https://localhost']) {
        vi.stubGlobal('location', new URL(other))
        expect(defaultBaseUrl()).toBe('')
      }
    } finally { vi.unstubAllGlobals() }
  })

  it('исправляет только маршрут старой привязки, не меняя хост и явно указанные пути', () => {
    for (const suffix of ['setup', 'me', 'sync/pull', 'push/schedule']) {
      const path = `/v1/${suffix}`
      expect(apiPath('https://glazkam.ru', path)).toBe(`/api/${suffix}`)
      expect(apiPath('https://glazkam.ru/api', path)).toBe(`/${suffix}`)
      expect(apiPath('https://glazkam.ru/v1', path)).toBe(`/${suffix}`)
      expect(apiPath('https://glazkam.ru:8443', path)).toBe(path)
      expect(apiPath('https://other.invalid', path)).toBe(path)
      expect(apiPath('https://other.invalid/path', path)).toBe(path)
    }
  })
})
