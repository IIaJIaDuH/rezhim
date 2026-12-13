import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, afterEach, it, vi, expect } from 'vitest'
import { CameraCard } from './CameraCard.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function camera() {
  const track = Object.assign(new EventTarget(), { kind: 'video', readyState: 'live', stop: vi.fn() })
  const input = { getTracks: () => [track] } as unknown as MediaStream
  return { track, input }
}

function button(text: string) {
  const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)
  if (!btn) throw Error('Не найдена кнопка: ' + text)
  return btn
}

async function click(text: string) {
  await act(async () => button(text).click())
}

let root: Root
const request = vi.fn<typeof navigator.mediaDevices.getUserMedia>()
const draw = vi.fn()
const network = vi.fn()
const originalDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('fetch', network)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: request } })
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
  vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(3200)
  vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(1800)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D)
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => root.render(createElement(StrictMode, null, createElement(CameraCard))))
  await click('Открыть лупу')
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  expect(network).not.toHaveBeenCalled()
  if (originalDevices) Object.defineProperty(navigator, 'mediaDevices', originalDevices)
  else Reflect.deleteProperty(navigator, 'mediaDevices')
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('запрашивает только камеру по нажатию, делает один кадр вручную и освобождает память', async () => {
  const { track, input } = camera()
  request.mockResolvedValue(input)
  const save = vi.spyOn(Storage.prototype, 'setItem')
  expect(request).not.toHaveBeenCalled()
  await click('Включить камеру')
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith({ audio: false, video: expect.objectContaining({ facingMode: { ideal: 'environment' } }) })
  const player = document.querySelector('video')!
  const frame = document.querySelector('canvas')!
  expect(player.srcObject).toBe(input)
  expect(draw).not.toHaveBeenCalled()
  await click('Стоп-кадр')
  expect(draw).toHaveBeenCalledExactlyOnceWith(player, 0, 0, 1600, 900)
  expect(track.stop).toHaveBeenCalledOnce()
  expect(player.srcObject).toBeNull()
  await click('Увеличить ×2')
  expect(frame.style.transform).toBe('scale(2)')
  await click('Весь кадр')
  expect(frame.style.transform).toBe('none')
  await click('Убрать кадр')
  expect(frame.width).toBe(0)
  expect(frame.height).toBe(0)
  expect(save).not.toHaveBeenCalled()
  expect(document.querySelector('dialog')).toBeNull()
})

it.each(['pagehide', 'visibilitychange', 'pause', 'native close', 'timeout', 'button', 'unmount'])('останавливает поток: %s', async mode => {
  const { track, input } = camera()
  request.mockResolvedValue(input)
  await click('Включить камеру')
  await act(async () => {
    if (mode === 'pagehide') window.dispatchEvent(new Event(mode))
    if (mode === 'visibilitychange') {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      document.dispatchEvent(new Event(mode))
    }
    if (mode === 'pause') document.dispatchEvent(new Event(mode))
    if (mode === 'native close') document.querySelector('dialog')!.dispatchEvent(new Event('close'))
    if (mode === 'timeout') vi.advanceTimersByTime(120_000)
    if (mode === 'button') button('Выключить').click()
    if (mode === 'unmount') root.render(null)
  })
  expect(track.stop).toHaveBeenCalledOnce()
  expect(document.querySelector('video')).toBeNull()
  expect(draw).not.toHaveBeenCalled()
})

it('не возобновляет камеру после закрытия запроса разрешения', async () => {
  const { track, input } = camera()
  let resolve!: (stream: MediaStream) => void
  request.mockReturnValueOnce(new Promise((accept) => { resolve = accept }))
  await click('Включить камеру')
  await click('Отменить')
  await act(async () => resolve(input))
  expect(track.stop).toHaveBeenCalledOnce()
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()
})

it('пересъёмка стирает предыдущий кадр, фон убирает новый', async () => {
  const first = camera(), second = camera()
  request.mockResolvedValueOnce(first.input).mockResolvedValueOnce(second.input)
  await click('Включить камеру')
  await click('Стоп-кадр')
  const frame = document.querySelector('canvas')!
  await click('Переснять')
  expect(frame.width).toBe(0)
  expect(frame.height).toBe(0)
  await click('Стоп-кадр')
  expect(frame.width).toBeGreaterThan(0)
  await act(async () => { window.dispatchEvent(new Event('pagehide')) })
  expect(frame.width).toBe(0)
  expect(second.track.stop).toHaveBeenCalledOnce()
})

it('ошибки разрешения обрабатываются без вывода внутренних подробностей', async () => {
  request.mockRejectedValueOnce(new DOMException('private error', 'NotAllowedError'))
  await click('Включить камеру')
  expect(document.body.textContent).toContain('Доступ к камере закрыт')
  expect(document.body.textContent).not.toContain('private error')
  expect(request).toHaveBeenCalledOnce()
})

it('закрывает все дорожки неожиданного потока со звуком', async () => {
  const video = camera(), audio = camera()
  audio.track.kind = 'audio'
  request.mockResolvedValue({ getTracks: () => [video.track, audio.track] } as unknown as MediaStream)
  await click('Включить камеру')
  expect(video.track.stop).toHaveBeenCalledOnce()
  expect(audio.track.stop).toHaveBeenCalledOnce()
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()
})

it('выключается при потере камеры', async () => {
  const { track, input } = camera()
  request.mockResolvedValue(input)
  await click('Включить камеру')
  await act(async () => { track.dispatchEvent(new Event('ended')) })
  expect(track.stop).toHaveBeenCalledOnce()
  expect(document.body.textContent).toContain('Камера отключилась')
})

it('без защищённого контекста не запрашивает разрешение', async () => {
  vi.stubGlobal('isSecureContext', false)
  await click('Включить камеру')
  expect(request).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('HTTPS')
})
