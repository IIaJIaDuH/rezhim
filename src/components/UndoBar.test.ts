/** Плашка отмены: неудачный откат не должен ни молча съедать билет, ни ронять
 *  приложение необработанным отказом. Сценарий свинца: удалить идущий сон A,
 *  за 10 секунд начать пересекающийся сон B, нажать «Вернуть» на A. */
import 'fake-indexeddb/auto'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UndoBar, UNDO_MS, useUndo, type UndoTicket } from './UndoBar.tsx'
import { db } from '../lib/db.ts'
import { deleteEntry, startSleep, stopSleep } from '../lib/repository.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

async function wipeDb(): Promise<void> {
  db.close({ disableAutoOpen: false })
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase('rezhim')
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

beforeEach(async () => {
  localStorage.clear()
  // IndexedDB двигается через setTimeout, поэтому базу чистим на настоящих
  // часах, а фейковые включаем уже перед монтированием.
  await wipeDb()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

async function mount(element: ReturnType<typeof createElement>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
  })
  return {
    container,
    rerender: async (next: ReturnType<typeof createElement>) => {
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

/** Дать настоящей IndexedDB дойти до конца: транзакция живёт в macrotasks. */
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
  })

const text = (c: HTMLElement): string => (c.textContent ?? '').replace(/\s+/g, ' ')

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

describe('UndoBar: отказ отката', () => {
  it('ошибка видна по-русски, билет остаётся, повтор в остаток времени работает', async () => {
    const conflict = 'Сон пересекается с другим сном — сначала исправьте один из них.'
    const run = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error(conflict)).mockResolvedValueOnce(undefined)
    const onDone = vi.fn()
    const ticket: UndoTicket = { label: 'запись удалена', action: 'Вернуть', run }
    const view = await mount(createElement(UndoBar, { ticket, onDone }))

    await click(view.container.querySelector('button')!)
    await act(async () => {
      await Promise.resolve()
    })

    const alert = view.container.querySelector('[role="alert"]')
    expect(alert, 'текст ошибки — в плашке с role="alert"').not.toBeNull()
    expect(alert!.textContent).toContain(conflict)
    expect(onDone).not.toHaveBeenCalled()
    expect(text(view.container)).toContain('запись удалена')
    expect(view.container.querySelector('button')!.disabled).toBe(false)

    // повтор в пределах тех же 10 секунд проходит — билет снят
    await click(view.container.querySelector('button')!)
    await act(async () => {
      await Promise.resolve()
    })
    expect(run).toHaveBeenCalledTimes(2)
    expect(onDone).toHaveBeenCalledTimes(1)
    await view.unmount()
  })

  it('пока откат идёт, повторное нажатие заблокировано', async () => {
    let release: () => void = () => undefined
    const run = vi.fn<() => Promise<void>>().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const view = await mount(createElement(UndoBar, { ticket: { label: 'запись удалена', action: 'Вернуть', run }, onDone: () => undefined }))
    const button = view.container.querySelector('button')!
    await click(button)
    expect(button.disabled).toBe(true)
    expect(text(view.container)).toMatch(/возвращаем/i)
    await click(button)
    expect(run).toHaveBeenCalledTimes(1)
    await act(async () => {
      release()
      await Promise.resolve()
    })
    expect(run).toHaveBeenCalledTimes(1)
    await view.unmount()
  })

  it('билет живёт 10 секунд и гаснет', async () => {
    const onDone = vi.fn()
    const view = await mount(createElement(UndoBar, { ticket: { label: 'запись удалена', action: 'Вернуть', run: async () => undefined }, onDone }))
    expect(text(view.container)).toContain('запись удалена')
    await act(async () => {
      vi.advanceTimersByTime(UNDO_MS - 1)
    })
    expect(text(view.container)).toContain('запись удалена')
    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(view.container.textContent).toBe('')
    await view.unmount()
  })

  it('неудача не продлевает билет: ошибка гаснет вместе с плашкой', async () => {
    const run = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('не вышло'))
    const view = await mount(createElement(UndoBar, { ticket: { label: 'запись удалена', action: 'Вернуть', run }, onDone: () => undefined }))
    await act(async () => {
      vi.advanceTimersByTime(UNDO_MS - 1000)
    })
    await click(view.container.querySelector('button')!)
    await act(async () => {
      await Promise.resolve()
    })
    expect(view.container.querySelector('[role="alert"]')).not.toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(view.container.textContent).toBe('')
    await view.unmount()
  })
})

describe('UndoBar: настоящий конфликт в базе', () => {
  it('удалить идущий сон A, начать пересекающийся B, вернуть A — честный отказ без потери билета', async () => {
    // Настоящая база требует настоящих часов: IndexedDB ждёт macrotask.
    vi.useRealTimers()
    await db.open()
    const now = Date.now()
    const a = await startSleep('nap', new Date(now - 2 * 3_600_000).toISOString())
    await deleteEntry('sleep', a)
    const b = await startSleep('nap')
    let ticket: UndoTicket | null = null
    const Harness = () => {
      const undo = useUndo()
      return createElement(UndoBar, { ticket: undo.ticket, onDone: undo.clear })
    }
    const view = await mount(createElement(Harness))
    // Journal pushes after a successful delete
    const { restoreEntry: restore } = await import('../lib/repository.ts')
    ticket = { label: 'запись удалена', action: 'Вернуть', run: () => restore('sleep', a) }
    const bar = createElement(UndoBar, { ticket, onDone: vi.fn() })
    await view.rerender(bar)
    await click(view.container.querySelector('button')!)
    await settle()
    expect(text(view.container)).toContain('Сон пересекается с другим сном')
    const raw = await db.sleeps.where('uid').equals(a).first()
    expect(raw!.deletedAt).not.toBeNull()
    // конфликт устранён — тот же билет возвращает сон
    await stopSleep(b, new Date(now + 60_000).toISOString())
    await deleteEntry('sleep', b)
    await click(view.container.querySelector('button')!)
    await settle()
    expect((await db.sleeps.where('uid').equals(a).first())!.deletedAt).toBeNull()
    await view.unmount()
  })
})
