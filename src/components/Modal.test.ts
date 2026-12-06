/** Нативный диалог: доступное имя по заголовку и обратный вызов закрытия. */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { Modal } from './Modal.tsx'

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

async function mount(title: string) {
  const onClose = vi.fn()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(Modal, { title, onClose, children: createElement('p', null, 'содержимое') }))
  })
  // Диалог живёт в body; при нескольких смонтированных берём последний.
  const dialog = [...document.querySelectorAll('dialog')].at(-1)!
  return {
    dialog,
    heading: dialog.querySelector('h2')!,
    onClose,
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

describe('Modal: доступность', () => {
  it('открыт нативно и назван своим заголовком', async () => {
    const view = await mount('Бутылка')
    expect(view.dialog.open).toBe(true)
    const labelledBy = view.dialog.getAttribute('aria-labelledby')
    expect(labelledBy, 'диалог без aria-labelledby — безымянный для скринридера').toBeTruthy()
    expect(labelledBy).toBe(view.heading.id)
    expect(view.heading.textContent).toBe('Бутылка')
    await view.unmount()
  })

  it('у каждого диалога свой устойчивый id заголовка', async () => {
    const a = await mount('Правка сна')
    const b = await mount('Выезд')
    expect(a.heading.id).not.toBe(b.heading.id)
    await a.unmount()
    await b.unmount()
  })

  it('закрытие диалога вызывает onClose', async () => {
    const view = await mount('Бутылка')
    await act(async () => {
      view.dialog.close()
    })
    expect(view.onClose).toHaveBeenCalledTimes(1)
    await view.unmount()
  })
})
