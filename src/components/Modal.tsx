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
    <dialog ref={ref} onClose={onClose} aria-labelledby={headingId} className="living-dialog">
      <div className="flex flex-col gap-4 p-5 pt-3">
        <div className="mx-auto h-1 w-10 rounded-full bg-[var(--line)] sm:hidden" aria-hidden="true" />
        <div className="flex items-center justify-between gap-3">
          <h2 id={headingId} className="text-[20px] font-semibold leading-tight">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="tap flex shrink-0 items-center justify-center rounded-full border border-[var(--line)] bg-[var(--surface-muted)] px-3 text-[16px] text-[var(--muted)]"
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
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-[14px] font-medium text-[var(--muted)]">
        {label}
      </label>
      {children}
      {hint ? (
        <p id={`${htmlFor}-hint`} className="text-[13px] text-[var(--muted)]">
          {hint}
        </p>
      ) : null}
    </div>
  )
}

export const inputClass =
  'tap w-full rounded-[14px] border border-[var(--line)] bg-[var(--surface-muted)] px-3.5 py-2.5 text-[16px] transition-colors focus:border-[var(--accent)]'
