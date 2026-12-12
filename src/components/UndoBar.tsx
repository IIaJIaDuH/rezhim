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
    <div className="relative z-20 px-4 pb-2" role="status" aria-live="polite">
      <div className="glass-surface mx-auto w-full max-w-[420px] rounded-2xl px-4 py-2 md:max-w-[680px] lg:max-w-[960px]">
        <div className="flex items-center gap-3">
          <p className="flex-1 text-[14px] font-medium text-[var(--ink)]">{ticket.label}</p>
          <button
            type="button"
            onClick={() => void undo()}
            disabled={busy}
            className="tap shrink-0 rounded-xl bg-[var(--accent-soft)] px-4 text-[15px] font-semibold text-[var(--accent)] disabled:opacity-60"
          >
            {busy ? 'возвращаем…' : ticket.action}
          </button>
        </div>
        {failure ? (
          <p role="alert" className="pt-1 text-[14px] text-[var(--warn)]">
            {failure}
          </p>
        ) : null}
      </div>
    </div>
  )
}
