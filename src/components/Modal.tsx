import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** Нативный <dialog>: фокус-ловушка и Esc — браузерные, не наши (docs/DESIGN.md §4). */
export function Modal({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  // Устойчивый id: диалог без доступного имени скринридер читает как «диалог».
  const headingId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
  }, [])

  return createPortal(
    <dialog ref={ref} onClose={onClose} aria-labelledby={headingId} className="w-[min(92vw,420px)]">
      <div className="flex flex-col gap-4 p-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id={headingId} className="text-[22px] font-medium leading-tight">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="tap shrink-0 rounded-xl border border-[var(--line)] px-3 text-[16px] text-[var(--muted)]"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </dialog>,
    document.body,
  )
}

/** Подпись над полем ввода; id-связь обязательна (docs/DESIGN.md §4). */
export function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string
  hint?: string
  htmlFor: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={htmlFor} className="text-[14px] text-[var(--muted)]">
        {label}
      </label>
      {children}
      {hint ? (
        <p id={`${htmlFor}-hint`} className="text-[14px] text-[var(--muted)]">
          {hint}
        </p>
      ) : null}
    </div>
  )
}

export const inputClass =
  'tap w-full rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[16px]'
