import { Capacitor } from '@capacitor/core'
import { StrictMode, act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDiaryLaunch } from './DiaryLaunch.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Probe({ loading = false, error = null }: { loading?: boolean; error?: string | null }) {
  return useDiaryLaunch({ loading, error, snapshot: null }) ?? h('main', null, error ?? 'Готово')
}

describe('Заставка дневника', () => {
  let root: Root
  let host: HTMLDivElement

  beforeEach(() => {
    host = document.createElement('div')
    root = createRoot(host)
    vi.useFakeTimers()
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('даёт обложке и двум страницам 3,5 секунды, не перезапускает их при перерисовке', () => {
    act(() => root.render(h(StrictMode, null, h(Probe, { loading: true }))))
    expect(host.querySelector('.launch-copy strong')?.textContent).toBe('Баюн')
    expect(host.querySelector('.launch-animated .diary-cover .diary-eye')).not.toBeNull()
    expect(host.querySelectorAll('.diary-leaf')).toHaveLength(3)
    act(() => { vi.advanceTimersByTime(300); root.render(h(StrictMode, null, h(Probe))) })
    act(() => { vi.advanceTimersByTime(3199) })
    expect(host.textContent).toContain('Открываем дневник')
    act(() => { vi.advanceTimersByTime(1) })
    expect(host.textContent).toBe('Готово')
    act(() => root.render(h(StrictMode, null, h(Probe))))
    expect(host.querySelector('#launch')).toBeNull()
  })

  it('не изображает готовность при затянувшейся загрузке', () => {
    act(() => root.render(h(Probe, { loading: true })))
    act(() => { vi.advanceTimersByTime(3500) })
    expect(host.textContent).toContain('Читаем записи')
    act(() => { vi.advanceTimersByTime(6500) })
    expect(host.querySelector('button')?.textContent).toBe('Повторить загрузку')
    act(() => root.render(h(Probe)))
    expect(host.textContent).toBe('Готово')
  })

  it('не скрывает ошибку за анимацией и не проигрывает её снова после повтора', () => {
    act(() => root.render(h(Probe, { loading: true })))
    act(() => root.render(h(Probe, { error: 'Повторить' })))
    expect(host.textContent).toBe('Повторить')
    act(() => root.render(h(Probe)))
    expect(host.textContent).toBe('Готово')
  })

  it('не задерживает веб-приложение', () => {
    vi.mocked(Capacitor.getPlatform).mockReturnValue('web')
    act(() => root.render(h(Probe)))
    expect(host.textContent).toBe('Готово')
  })

  it.each(['system', 'preference'])('уважает отключение анимации: %s', (choice) => {
    if (choice === 'system') vi.stubGlobal('matchMedia', () => ({ matches: true }))
    else localStorage.setItem('rezhim.appearance', JSON.stringify({ animations: false }))
    act(() => root.render(h(Probe, { loading: true })))
    expect(host.querySelector('.launch-animated')).toBeNull()
    act(() => root.render(h(Probe)))
    expect(host.textContent).toBe('Готово')
  })
})
