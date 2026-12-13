/** Журнал на настоящем React (jsdom) поверх fake-indexeddb: правка и удаление
 *  записи, ошибки сохранения — внутри открытого диалога. */
import 'fake-indexeddb/auto'
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import Journal from './Journal.tsx'
import { DEFAULT_CHILD } from '../lib/model.ts'
import { db } from '../lib/db.ts'
import { deleteEntry, loadSnapshot, saveFeed, saveSettings, saveSleep } from '../lib/repository.ts'
import type { ScreenBase } from '../ui/types.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
})

async function wipeDb(): Promise<void> {
  db.close({ disableAutoOpen: false })
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase('rezhim')
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
  await db.open()
}

beforeEach(async () => {
  localStorage.clear()
  await wipeDb()
})

async function mount(element: ReactElement) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
  })
  return {
    container,
    rerender: async (next: ReactElement) => {
      await act(async () => {
        root.render(next)
      })
    },
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

const text = (c: HTMLElement): string => (c.textContent ?? '').replace(/\s+/g, ' ')

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
  })
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function submit(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    // Сохранение идёт по-настоящему через IndexedDB: ждём macrotask, иначе
    // состояние не успевает примениться и проверки читают прошлый рендер.
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
  })
}

const at = (hour: number, minute = 0): string => new Date(2026, 11, 6, hour, minute).toISOString()
const NOW = new Date(2026, 11, 6, 12, 0).getTime()

/** Журнал поверх живой базы: снимок перечитывается после каждой правки. */
async function mountJournal() {
  const pushes: Array<[string, string, () => Promise<void>]> = []
  const props = async (): Promise<ScreenBase> => ({
    data: { snapshot: await loadSnapshot(), loading: false, error: null, refresh: async () => undefined },
    now: NOW,
    undo: { push: (label, action, run) => pushes.push([label, action, run]) },
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(Journal, await props()))
  })
  const rerenderNow = async (next: ReactElement) => {
    await act(async () => {
      root.render(next)
    })
  }
  return {
    container,
    pushes,
    rerenderNow,
    refresh: async () => {
      await act(async () => {
        root.render(createElement(Journal, await props()))
      })
    },
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

const rowButton = (container: HTMLElement, needle: string): HTMLButtonElement => {
  const found = ([] as HTMLButtonElement[]).concat(...container.querySelectorAll<HTMLButtonElement>('li button')).find((b) => (b.textContent ?? '').includes(needle))
  if (!found) throw new Error(`нет строки «${needle}»; есть: ${(Array.from(container.querySelectorAll('li button')) as HTMLButtonElement[]).map((b) => b.textContent).join(' | ')}`)
  return found
}

const dialog = (): HTMLDialogElement => {
  const d = document.querySelector('dialog')
  if (!d) throw new Error('диалог не открыт')
  return d
}

describe('Журнал: правка записи', () => {
  it('ошибка сохранения — внутри открытого диалога, ввод сохранён', async () => {
    await saveFeed({ at: at(9), kind: 'solid', amountMl: null, durationSec: null, note: 'каша' })
    const view = await mountJournal()
    await click(rowButton(view.container, 'прикорм'))
    const d = dialog()
    expect(d.open).toBe(true)

    await typeInto(d.querySelector('#edit-note')!, 'а'.repeat(2001))
    await submit(d.querySelector('form')!)

    const alert = d.querySelector('[role="alert"]')
    expect(alert, `ошибка должна быть в диалоге с role="alert"; html=${view.container.innerHTML}`).not.toBeNull()
    expect(alert!.textContent).toContain('заметка')
    expect(d.open).toBe(true)
    expect((d.querySelector('#edit-note') as HTMLInputElement).value).toHaveLength(2001)
    expect(view.container.textContent).not.toContain('заметка')
    // в базе — прежняя заметка
    expect((await loadSnapshot()).feeds[0]!.note).toBe('каша')
    await view.unmount()
  })

  it('после неудачного сохранения повтор с исправленной заметкой проходит', async () => {
    await saveFeed({ at: at(9), kind: 'solid', amountMl: null, durationSec: null, note: 'каша' })
    const view = await mountJournal()
    await click(rowButton(view.container, 'прикорм'))
    let d = dialog()
    await typeInto(d.querySelector('#edit-note')!, 'а'.repeat(2001))
    await submit(d.querySelector('form')!)
    expect(d.querySelector('[role="alert"]')).not.toBeNull()
    await typeInto(d.querySelector('#edit-note')!, 'съел всё')
    await submit(d.querySelector('form')!)
    expect(document.querySelector('dialog')).toBeNull()
    expect((await loadSnapshot()).feeds[0]!.note).toBe('съел всё')
    await view.unmount()
  })

  it('дробный объём не отправляется: подсказка в диалоге', async () => {
    await saveFeed({ at: at(9), kind: 'bottle', amountMl: 120, durationSec: null, note: '' })
    const view = await mountJournal()
    await click(rowButton(view.container, 'бутылка'))
    const d = dialog()
    await typeInto(d.querySelector('#edit-amount')!, '100,5')
    await submit(d.querySelector('form')!)
    expect(text(d)).toContain('целое число')
    expect(d.open).toBe(true)
    expect((await loadSnapshot()).feeds[0]!.amountMl).toBe(120)
    await view.unmount()
  })

  it('пересечение снов при правке — ошибка в диалоге, запись не тронута', async () => {
    const a = await saveSleep({ startAt: at(9), endAt: at(10), kind: 'nap' })
    await saveSleep({ startAt: at(10), endAt: at(11), kind: 'nap' })
    const view = await mountJournal()
    await click(rowButton(view.container, '10:00'))
    const d = dialog()
    // начало второго сна уезжает назад, поверх первого
    const startInput = d.querySelector<HTMLInputElement>('#edit-at')
    expect(startInput, `в диалоге нет поля начала; html=${d.outerHTML.slice(0, 400)}`).not.toBeNull()
    await typeInto(startInput!, '2026-12-06T09:30')
    await submit(d.querySelector('form')!)
    const alert = d.querySelector('[role="alert"]')
    expect(alert, `нет role=alert; html=${d.outerHTML.slice(0, 500)}`).not.toBeNull()
    expect(alert!.textContent).toContain('пересекается')
    expect((await loadSnapshot()).sleeps.find((s) => s.id === a)!.endAt).toBe(at(10))
    await view.unmount()
  })
})

describe('Журнал: удаление и отмена', () => {
  it('удаление даёт билет отмены; возврат через restoreEntry работает', async () => {
    const id = await saveFeed({ at: at(9), kind: 'bottle', amountMl: 100, durationSec: null, note: '' })
    const view = await mountJournal()
    await click(rowButton(view.container, 'бутылка'))
    await click([...dialog().querySelectorAll('button')].find((b) => b.textContent === 'Удалить')!)
    expect(document.querySelector('dialog'), `html=${view.container.innerHTML.slice(0, 300)}`).toBeNull()
    expect(view.pushes).toHaveLength(1)
    const [label, action, run] = view.pushes[0]!
    expect(label).toBe('запись удалена')
    expect(action).toBe('Вернуть')
    expect((await loadSnapshot()).feeds).toHaveLength(0)
    await run()
    expect((await loadSnapshot()).feeds[0]!.id).toBe(id)
    await view.unmount()
  })

  it('неудачное удаление — ошибка в диалоге, билет не выдаётся', async () => {
    // строка есть в снимке, но её уже нет в базе (устаревший снимок другой вкладки)
    const snapshot = await loadSnapshot()
    const ghost = {
      id: '33333333-3333-4333-8333-333333333333',
      byMember: '11111111-1111-4111-8111-111111111111',
      rev: 1,
      updatedAt: at(9),
      deletedAt: null,
      tz: 'UTC',
      startAt: at(9),
      endAt: at(10),
      kind: 'nap' as const,
    }
    const pushes: Array<[string, string, () => Promise<void>]> = []
    const props: ScreenBase = {
      data: { snapshot: { ...snapshot, sleeps: [ghost] }, loading: false, error: null, refresh: async () => undefined },
      now: NOW,
      undo: { push: (label, action, run) => pushes.push([label, action, run]) },
    }
    const view = await mount(createElement(Journal, props))
    await click(rowButton(view.container, '09:00'))
    const d = dialog()
    await click([...d.querySelectorAll('button')].find((b) => b.textContent === 'Удалить')!)
    expect(d.querySelector('[role="alert"]')?.textContent).toContain('не найден')
    expect(d.open).toBe(true)
    expect(pushes).toHaveLength(0)
    await view.unmount()
  })

  it('удалённая запись исчезает из списка', async () => {
    const id = await saveFeed({ at: at(9), kind: 'bottle', amountMl: 100, durationSec: null, note: '' })
    const view = await mountJournal()
    expect(text(view.container)).toContain('бутылка')
    await deleteEntry('feed', id)
    await view.refresh()
    expect(text(view.container)).not.toContain('бутылка')
    await view.unmount()
  })
})

describe('Журнал: автор записи', () => {
  it('свой след в базе не выдаётся за имя партнёра, UUID наружу не показывается', async () => {
    const id = await saveSleep({ startAt: at(9), endAt: at(10), kind: 'nap' })
    await saveSleep({ startAt: at(11), endAt: at(11, 30), kind: 'nap' })
    const view = await mountJournal()
    const t = text(view.container)
    expect(t).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i)
    expect(t).not.toContain('Участник')
    expect(t).not.toContain('null')
    expect(t).toContain('11:00')
    void id
    await view.unmount()
  })
})

describe('Журнал: запись задним числом', () => {
  const button = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!
  const open = async (container: HTMLElement) => {
    await click(button(container, 'Записать задним числом'))
    return dialog()
  }
  beforeEach(async () => {
    await saveSettings({ ...DEFAULT_CHILD, name: 'Мира', birthAt: '2026-06-09' })
  })

  it('сохраняет выбранное местное время, объём и заметку, поддерживает отмену', async () => {
    const view = await mountJournal()
    const d = await open(view.container)
    expect(d.querySelector<HTMLInputElement>('#past-at')!.value).toBe('2026-12-06T11:50')
    await click(button(d, '30 мин назад'))
    await typeInto(d.querySelector('#past-amount')!, '75')
    await typeInto(d.querySelector('#past-note')!, 'смесь')
    await submit(d.querySelector('form')!)
    expect((await loadSnapshot()).feeds).toMatchObject([{ kind: 'bottle', at: at(11, 30), amountMl: 75, note: 'смесь' }])
    expect(view.pushes).toHaveLength(1)
    await view.pushes[0]![2]()
    expect((await loadSnapshot()).feeds).toHaveLength(0)
    await view.unmount()
  })

  it('записывает завершённый сон через полночь отдельно от текущего таймера', async () => {
    const timer = await saveSleep({ kind: 'nap', startAt: at(11), endAt: null })
    const view = await mountJournal()
    const d = await open(view.container)
    await click(button(d, 'Сон'))
    await submit(d.querySelector('form')!)
    expect(text(d)).toContain('Сон пересекается')
    await typeInto(d.querySelector('#past-at')!, '2026-12-05T23:50')
    await typeInto(d.querySelector('#past-end')!, '2026-12-05T23:40')
    await submit(d.querySelector('form')!)
    expect(text(d)).toContain('позже начала')
    await typeInto(d.querySelector('#past-end')!, '2026-12-06T00:40')
    await submit(d.querySelector('form')!)
    const rows = (await loadSnapshot()).sleeps
    expect(rows).toHaveLength(2)
    expect(rows.find((s) => s.id === timer)?.endAt).toBeNull()
    expect(rows.find((s) => s.id !== timer)).toMatchObject({ startAt: at(-1, 50), endAt: at(0, 40) })
    expect(view.pushes).toHaveLength(1)
    await view.unmount()
  })

  it('отвергает будущее и дату до рождения, после исправления создаёт одну запись', async () => {
    const view = await mountJournal()
    const d = await open(view.container)
    await click(button(d, 'Подгузник'))
    await typeInto(d.querySelector('#past-at')!, '2026-12-06T12:01')
    await submit(d.querySelector('form')!)
    expect(text(d)).toContain('ещё не наступило')
    await typeInto(d.querySelector('#past-at')!, '2026-06-08T23:59')
    await submit(d.querySelector('form')!)
    expect(text(d)).toContain('раньше дня рождения')
    expect(view.pushes).toHaveLength(0)
    await click(button(d, 'Час назад'))
    await submit(d.querySelector('form')!)
    expect((await loadSnapshot()).diapers).toMatchObject([{ at: at(11), kind: 'wet' }])
    await view.unmount()
  })
})
