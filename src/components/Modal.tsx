import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CloseIcon } from './Icons.tsx'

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
    <dialog ref={ref} onClose={onClose} aria-labelledby={headingId}>
      <div className="flex flex-col gap-5 overflow-y-auto px-5 pt-3 pb-6">
        {/* Ручка шторки — только образ: закрытие кнопкой, Esc и фоном. */}
        <span className="mx-auto h-1.5 w-10 rounded-full bg-[var(--track)] sm:hidden" aria-hidden="true" />
        <div className="flex items-center justify-between gap-3">
          <h2 id={headingId} className="text-[24px] font-semibold leading-tight tracking-tight">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="tap grid shrink-0 place-items-center rounded-full bg-[var(--track)] text-[var(--muted)] transition-transform active:scale-90"
          >
            <CloseIcon size={20} />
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
      <label htmlFor={htmlFor} className="text-[14px] font-medium text-[var(--muted)]">
        {label}
      </label>
      {children}
      {hint ? (
        <p id={`${htmlFor}-hint`} className="text-[13px] leading-snug text-[var(--muted)]">
          {hint}
        </p>
      ) : null}
    </div>
  )
}

export const inputClass = 'tap field text-[16px]'
