/** Экран «Сейчас» на настоящем React (jsdom): рендерим компонент и читаем DOM.
 *  База не нужна ни одному сценарию, кроме сохранения с ошибкой валидации —
 *  оно отвергается до обращения к IndexedDB. */
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, describe, expect, it } from 'vitest'
import Now from './Now.tsx'
import { DEFAULT_CHILD, type ChildSettings, type SleepRow, type Snapshot } from '@rezhim/core/model.ts'
import { fromDayInput } from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// jsdom не реализует showModal() — минимальный нативный диалог для тестов.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
})

type Mounted = { container: HTMLElement; unmount: () => Promise<void> }

async function mount(element: ReactElement): Promise<Mounted> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
  })
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

/** Локальные дата и время: месяц 1–12. */
const at = (year: number, month: number, day: number, hour = 10, minute = 0): number =>
  new Date(year, month - 1, day, hour, minute).getTime()

const BASE: ChildSettings = { ...DEFAULT_CHILD, name: 'Мира', birthAt: '2026-06-09', riseTime: '07:00', bedtime: '20:00' }

function screen(child: ChildSettings, now: number, sleeps: SleepRow[] = []): ScreenBase {
  const snapshot: Snapshot = { child, sleeps, feeds: [], diapers: [] }
  return {
    data: { snapshot, loading: false, error: null, refresh: async () => undefined },
    now,
    undo: { push: () => undefined },
  }
}

const sleep = (id: string, startAt: string, endAt: string | null, kind: 'nap' | 'night' = 'nap'): SleepRow => ({
  id,
  byMember: '11111111-1111-4111-8111-111111111111',
  rev: 1,
  updatedAt: startAt,
  deletedAt: null,
  tz: 'UTC',
  startAt,
  endAt,
  kind,
})

const text = (c: HTMLElement): string => (c.textContent ?? '').replace(/\s+/g, ' ')

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === label)
  if (!found) throw new Error(`нет кнопки «${label}»; есть: ${[...container.querySelectorAll('button')].map((b) => b.textContent).join(' | ')}`)
  return found
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

/** Ввод в контролируемый React-инпут: нативный сеттер + событие input. */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const dialogs = (): HTMLDialogElement[] => [...document.querySelectorAll('dialog')]

describe('«Сейчас»: дата родов — календарный день', () => {
  it('родился сегодня: в 10:00 органы управления на месте', async () => {
    // экран настроек хранит день как местный полдень — оно впереди «сейчас»
    const birthAt = fromDayInput('2026-12-06')!
    const view = await mount(createElement(Now, screen({ ...BASE, birthAt }, at(2026, 12, 6, 10, 0))))
    const t = text(view.container)
    expect(t).not.toContain('Режим ещё не считается')
    expect(t).toContain('Заснул')
    expect(t).toContain('ГВ слева')
    expect(t).toContain('Подгузник')
    expect(t).toContain('первый день')
    await view.unmount()
  })

  it('родился вчера утром: возраст уже 1 день', async () => {
    const birthAt = fromDayInput('2026-12-05')!
    const view = await mount(createElement(Now, screen({ ...BASE, birthAt }, at(2026, 12, 6, 10, 0))))
    expect(text(view.container)).toContain('Мира · 1 день')
    await view.unmount()
  })

  it('завтрашняя дата родов заблокирована', async () => {
    const birthAt = fromDayInput('2026-12-07')!
    const view = await mount(createElement(Now, screen({ ...BASE, birthAt }, at(2026, 12, 6, 10, 0))))
    const t = text(view.container)
    expect(t).toContain('Режим ещё не считается')
    expect(t).toContain('в будущем')
    expect(t).not.toContain('Заснул')
    await view.unmount()
  })

  it('пустой профиль — явное приглашение в настройки', async () => {
    const view = await mount(createElement(Now, screen({ ...BASE, name: '', birthAt: '' }, at(2026, 12, 6, 10, 0))))
    const t = text(view.container)
    expect(t).toContain('Заполните «Настройки»')
    expect(t).not.toContain('Заснул')
    expect(t).not.toContain('Режим ещё не считается')
    await view.unmount()
  })
})

describe('«Сейчас»: возраст словами', () => {
  const cases: Array<[string, string, string]> = [
    ['три недели', '2026-11-15', '3 недели'],
    ['две недели и шесть дней', '2026-11-16', '2 недели 6 дней'],
    ['полгода с днями', '2026-06-09', '5 месяцев 27 дней'],
    ['полтора месяца', '2026-10-21', '1 месяц 15 дней'],
  ]
  it.each(cases)('%s', async (_name, birthDay, expected) => {
    const birthAt = fromDayInput(birthDay)!
    const view = await mount(createElement(Now, screen({ ...BASE, birthAt }, at(2026, 12, 6, 10, 0))))
    const t = text(view.container)
    expect(t).toContain(`Мира · ${expected}`)
    // возраст — не длительность: часов тут быть не может
    expect(t).not.toMatch(/\b\d+ ч\b/)
    await view.unmount()
  })

  it('полная ISO-метка полудня и голая дата дают одну подпись', async () => {
    const bare = await mount(createElement(Now, screen({ ...BASE, birthAt: '2026-06-09' }, at(2026, 12, 6, 10, 0))))
    const noon = new Date(2026, 5, 9, 12).toISOString()
    const full = await mount(createElement(Now, screen({ ...BASE, birthAt: noon }, at(2026, 12, 6, 10, 0))))
    expect(text(full.container)).toContain('Мира · 5 месяцев 27 дней')
    expect(text(full.container)).toContain('Мира · 5 месяцев 27 дней')
    expect(text(bare.container)).toBe(text(full.container))
    await bare.unmount()
    await full.unmount()
  })
})

describe('«Сейчас»: пока спит', () => {
  it('никакого «пора будить» из окна бодрствования: ночь с 20:00 не будит в 22:00', async () => {
    const running = sleep('22222222-2222-4222-8222-222222222222', new Date(at(2026, 12, 6, 20, 0)).toISOString(), null, 'night')
    const child = { ...BASE, birthAt: fromDayInput('2026-06-09')!, manualWindowMin: 120 }
    const view = await mount(createElement(Now, screen(child, at(2026, 12, 6, 20, 30), [running])))
    const t = text(view.container)
    expect(t).toContain('Спит 00:30')
    expect(t).toContain('Проснулся')
    expect(t).not.toContain('пора будить')
    expect(t).not.toContain('22:00')
    await view.unmount()
  })

  it('бодрствует — оценка укладывания остаётся', async () => {
    const child = { ...BASE, birthAt: fromDayInput('2026-06-09')! }
    const view = await mount(createElement(Now, screen(child, at(2026, 12, 6, 10, 0))))
    expect(text(view.container)).toContain('пора укладывать около')
    await view.unmount()
  })
})

describe('«Сейчас»: диалог кормления', () => {
  it('ошибка сохранения — внутри открытого диалога, ввод сохранён', async () => {
    const view = await mount(createElement(Now, screen(BASE, at(2026, 12, 6, 10, 0))))
    await click(button(view.container, 'Бутылка'))
    const dialog = dialogs()[0]!
    expect(dialog.open).toBe(true)

    await typeInto(dialog.querySelector('#feed-amount')!, '120')
    await typeInto(dialog.querySelector('#feed-note')!, 'а'.repeat(2001))
    await click(button(dialog, 'Записать'))

    const alert = dialog.querySelector('[role="alert"]')
    expect(alert, 'ошибка должна быть внутри диалога с role="alert"').not.toBeNull()
    expect(alert!.textContent).toContain('заметка')
    expect(dialog.open).toBe(true)
    expect((dialog.querySelector('#feed-amount') as HTMLInputElement).value).toBe('120')
    expect((dialog.querySelector('#feed-note') as HTMLInputElement).value).toHaveLength(2001)
    // снаружи диалога (в инертном фоне) ошибок нет
    expect(view.container.querySelectorAll('[role="status"]')).toHaveLength(0)
    await view.unmount()
  })

  it('дробный объём не отправляется: подсказка в диалоге', async () => {
    const view = await mount(createElement(Now, screen(BASE, at(2026, 12, 6, 10, 0))))
    await click(button(view.container, 'Бутылка'))
    const dialog = dialogs()[0]!
    await typeInto(dialog.querySelector('#feed-amount')!, '100,5')
    expect(text(dialog)).toContain('целое число')
    expect(button(dialog, 'Записать').disabled).toBe(true)
    await view.unmount()
  })
})

describe('«Сейчас»: мелочи', () => {
  it('метки подгузников короткие — влезают в кнопку 102 px на 360 px', async () => {
    const view = await mount(createElement(Now, screen(BASE, at(2026, 12, 6, 10, 0))))
    expect(text(view.container)).toContain('грязный')
    expect(text(view.container)).not.toContain('испачканный')
    await view.unmount()
  })

  it('таймер кормления из старого ключа localStorage подхватывается', async () => {
    localStorage.setItem('***', JSON.stringify({ side: 'breast_r', startedAt: new Date(at(2026, 12, 6, 9, 55)).toISOString() }))
    const view = await mount(createElement(Now, screen(BASE, at(2026, 12, 6, 10, 0))))
    expect(text(view.container)).toContain('ГВ справа · 00:05')
    expect(localStorage.getItem('rezhim.feedTimer')).toContain('breast_r')
    localStorage.clear()
    await view.unmount()
  })
})
