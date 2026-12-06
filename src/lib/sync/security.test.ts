import { describe, expect, it } from 'vitest'
import { retryDelayMs, validateBaseUrl } from './security.ts'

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
