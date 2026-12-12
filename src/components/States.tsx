import { AppIcon } from './ui/AppIcon.tsx'

/** Состояния экрана: загрузка, пусто, ошибка. docs/DESIGN.md §6. */

export function Loading({ rows = 4 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-3" aria-busy="true" aria-live="polite">
      <p className="text-[14px] font-medium text-[var(--muted)]">Загружаем данные…</p>
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="glass-surface h-12 rounded-2xl opacity-75"
        />
      ))}
    </div>
  )
}

export function Empty({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="glass-surface flex flex-col items-start gap-2.5 rounded-[24px] p-5">
      <span
        className="flex h-9 w-9 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]"
        aria-hidden="true"
      >
        <AppIcon name="sparkles" className="h-4 w-4" />
      </span>
      <p className="text-[16px] font-semibold text-[var(--ink)]">{title}</p>
      <p className="text-[14px] leading-relaxed text-[var(--muted)]">{hint}</p>
    </div>
  )
}

export function ErrorView({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="glass-surface flex flex-col items-start gap-3 rounded-[24px] p-5">
      <span
        className="flex h-9 w-9 items-center justify-center rounded-2xl bg-[var(--tint-feed)] text-[var(--warn)]"
        aria-hidden="true"
      >
        <AppIcon name="alert" className="h-4 w-4" />
      </span>
      <div className="flex flex-col gap-1">
        <p className="text-[16px] font-semibold text-[var(--ink)]">Не получилось прочитать данные</p>
        <p className="text-[14px] leading-relaxed text-[var(--muted)]">{message}</p>
      </div>
      <button type="button" onClick={onRetry} className="tap tile rounded-2xl px-4 text-[15px] font-medium">
        Повторить
      </button>
    </div>
  )
}
