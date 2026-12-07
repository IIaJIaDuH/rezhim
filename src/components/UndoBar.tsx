import { useEffect, useState } from 'react'
import { errorMessage } from '../ui/format.ts'
import type { UndoPush } from '../ui/types.ts'

/** Плашка отмены над панелью вкладок: удаление мягкое, вернуть можно 10 секунд. */
export type UndoTicket = {
  label: string
  action: string
  run: () => Promise<void>
}

export const UNDO_MS = 10_000

export function useUndo(): { ticket: UndoTicket | null; push: UndoPush; clear: () => void } {
  const [ticket, setTicket] = useState<UndoTicket | null>(null)

  useEffect(() => {
    if (!ticket) return
    const timer = setTimeout(() => setTicket(null), UNDO_MS)
    return () => clearTimeout(timer)
  }, [ticket])

  return {
    ticket,
    push: (label, action, run) => setTicket({ label, action, run }),
    clear: () => setTicket(null),
  }
}

export function UndoBar({ ticket, onDone }: { ticket: UndoTicket | null; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [expired, setExpired] = useState(false)
  // Новый билет — новое состояние: старая ошибка не должна висеть на другой записи.
  const ticketKey = ticket ? `${ticket.label}:${ticket.action}` : null
  useEffect(() => {
    setFailure(null)
    setExpired(false)
  }, [ticketKey])

  // Срок жизни держит и плашка: родитель может не перерисоваться, а неудачный
  // откат не продлевает срок.
  useEffect(() => {
    if (!ticketKey) return
    const timer = setTimeout(() => {
      setExpired(true)
      onDone()
    }, UNDO_MS)
    return () => clearTimeout(timer)
  }, [ticketKey, onDone])

  if (!ticket || expired) return null

  const undo = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setFailure(null)
    try {
      await ticket.run()
      onDone()
    } catch (e) {
      // Билет НЕ снимаем: у родителя остаётся выбор — исправить и нажать снова
      // или дать плашке погаснуть. Раньше неудача молча съедала отмену.
      setFailure(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-[calc(96px+var(--dock-lift,0px)+env(safe-area-inset-bottom))] z-40 flex justify-center px-4 transition-[bottom] duration-200"
      role="status"
      aria-live="polite"
    >
      <div key={ticketKey} className="toast rise pointer-events-auto relative w-full max-w-[440px] overflow-hidden">
        <div className="flex items-center gap-3 py-1.5 pr-1.5 pl-4">
          <p className="flex-1 text-[15px]">{ticket.label}</p>
          <button
            type="button"
            onClick={() => void undo()}
            disabled={busy}
            className="tap shrink-0 rounded-2xl px-4 text-[16px] font-semibold text-[var(--toast-accent)] transition-transform active:scale-95 disabled:opacity-60"
          >
            {busy ? 'возвращаем…' : ticket.action}
          </button>
        </div>
        {failure ? (
          <p role="alert" className="px-4 pb-2 text-[14px] text-[var(--toast-accent)]">
            {failure}
          </p>
        ) : null}
        <span className="toast-bar absolute inset-x-0 bottom-0 h-[3px] bg-[var(--toast-accent)] opacity-70" aria-hidden="true" />
      </div>
    </div>
  )
}
