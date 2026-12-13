import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, afterEach, it, vi, expect, describe } from 'vitest'
import { DEFAULT_CHILD, type Snapshot } from '../../lib/model.ts'
import { MuseSummaryCard } from './MuseSummaryCard.tsx'
import { summaryText, totalsFor } from './summary.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const now = Date.parse('2026-12-13T14:00:00Z')
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
const meta = { id: 'PRIVATE_UUID', byMember: 'PRIVATE_NAME', rev: 1, updatedAt: ago(80), deletedAt: null, tz: 'UTC' }
const snapshot: Snapshot = {
  child: { ...DEFAULT_CHILD, birthAt: '2026-06-10', name: 'PRIVATE_CHILD' },
  sleeps: [
    { ...meta, startAt: ago(1600), endAt: ago(1400), kind: 'night' },
    { ...meta, startAt: ago(80), endAt: ago(10), kind: 'nap' },
    { ...meta, startAt: ago(25), endAt: null, kind: 'nap' },
    { ...meta, startAt: ago(120), endAt: ago(90), kind: 'nap', deletedAt: ago(45) },
    { ...meta, startAt: ago(-10), endAt: null, kind: 'nap' },
    { ...meta, startAt: 'invalid', endAt: null, kind: 'nap' },
  ],
  feeds: [
    { ...meta, at: ago(0), kind: 'bottle', amountMl: 122, durationSec: null, note: 'PRIVATE_NOTE' },
    { ...meta, at: ago(5), kind: 'solid', amountMl: null, durationSec: 123, note: 'deleted', deletedAt: ago(1) },
  ],
  diapers: [1440, 80, -1, 16_000].map(minutes => ({ ...meta, at: ago(minutes), kind: 'mixed' })),
}

it('ограничивает время окном, исключает удалённые, будущие и битые записи, не удваивает пересечения', () => {
  expect(totalsFor(snapshot, now, 1)).toEqual({ sleep: 120, feeds: 1, diapers: 1 })
  expect(totalsFor(snapshot, now, 7)).toEqual({ sleep: 280, feeds: 1, diapers: 2 })
})

it('сводка состоит только из выбранных чисел и постоянного текста', () => {
  const draft = summaryText(totalsFor(snapshot, now, 1), 1, { sleep: true, feeds: true, diapers: true })
  expect(draft).toContain('Сон по записям: 120 мин.')
  expect(draft).toContain('Записей о кормлениях: 1.')
  expect(draft).toContain('Записей о смене подгузника: 1.')
  expect(draft).not.toMatch(/PRIVATE|2026|UUID|UTC|122|123|\d\d:\d\d|bottle|mixed/)
  expect(summaryText({ sleep: 0, feeds: 0, diapers: 0 }, 1, { sleep: true, feeds: true, diapers: true })).toBe('')
})

describe('Ручной обмен с Muse', () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  let root: Root
  const writeText = vi.fn()
  const readText = vi.fn()
  const network = vi.fn()
  function button(text: string): HTMLButtonElement {
    return Array.from(document.querySelectorAll('button')).find(el => el.textContent?.includes(text))!
  }
  const click = (name: string) => act(async () => { button(name).click() })
  const preview = () => document.querySelector('textarea')!

  beforeEach(async () => {
    vi.stubGlobal('fetch', network)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText } })
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
    root = createRoot(document.body.appendChild(document.createElement('div')))
    await act(async () => root.render(createElement(MuseSummaryCard, { snapshot, now })))
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.replaceChildren()
    expect(network).not.toHaveBeenCalled()
    expect(readText).not.toHaveBeenCalled()
    if (original) Object.defineProperty(navigator, 'clipboard', original)
    else Reflect.deleteProperty(navigator, 'clipboard')
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('копирует только по нажатию, в точности просмотренный текст, в том числе после синхронизации', async () => {
    expect(preview()).toBeNull()
    await click('Подготовить сводку')
    expect(preview().readOnly).toBe(true)
    expect(preview().value).not.toMatch(/кормлениях|подгузника/)
    await click('7 суток')
    await click('Кормления')
    await click('Подгузники')
    const draft = preview().value
    expect(draft).toContain('7 суток')
    expect(draft).toContain('280 мин.')
    expect(draft).toContain('подгузника: 2.')
    expect(writeText).not.toHaveBeenCalled()
    await act(async () => root.render(createElement(MuseSummaryCard, { snapshot: { ...snapshot, sleeps: [] }, now: now + 60_000 })))
    expect(preview().value).toBe(draft)
    await click('Скопировать текст')
    expect(writeText).toHaveBeenCalledExactlyOnceWith(draft)
    expect(document.body.textContent).toContain('Ничего не отправлено')
    await click('7 суток')
    expect(document.body.textContent).not.toContain('Скопировано')
    await click('Сон')
    expect(preview().value).not.toContain('Сон по записям')
    await click('Кормления')
    await click('Подгузники')
    expect(preview()).toBeNull()
    expect(button('Скопировать текст').disabled).toBe(true)
  })

  it('при отказе в доступе предлагает копирование вручную и не показывает успех', async () => {
    writeText.mockRejectedValueOnce(new Error('PRIVATE_FAILURE'))
    await click('Подготовить сводку')
    await click('Скопировать текст')
    expect(document.body.textContent).toContain('Скопируйте текст выше вручную')
    expect(document.body.textContent).not.toMatch(/PRIVATE_FAILURE|Скопировано/)
    expect(preview().selectionStart).toBe(0)
    expect(preview().selectionEnd).toBe(preview().value.length)
  })

  it('учитывает запись, появившуюся после предыдущего тика часов', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 500)
    try {
      await act(async () => root.render(createElement(MuseSummaryCard, { snapshot })))
      clock.mockReturnValue(now)
      await click('Подготовить сводку')
      await click('Кормления')
      expect(preview().value).toContain('кормлениях: 1')
    } finally {
      clock.mockRestore()
    }
  })

  it('не копирует нули вместо отсутствующих записей', async () => {
    await act(async () => root.render(createElement(MuseSummaryCard, { snapshot: { ...snapshot, sleeps: [] }, now })))
    await click('Подготовить сводку')
    expect(button('Скопировать текст').disabled).toBe(true)
    expect(writeText).not.toHaveBeenCalled()
    await click('Кормления')
    expect(preview().value).toContain('кормлениях: 1')
  })
})
