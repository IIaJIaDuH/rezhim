/** Состояния экрана: загрузка, пусто, ошибка. docs/DESIGN.md §6. */

export function Loading({ rows = 4 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-3" aria-busy="true" aria-live="polite">
      <p className="text-[14px] text-[var(--muted)]">Загружаем данные…</p>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-11 rounded-xl bg-[var(--surface)]" />
      ))}
    </div>
  )
}

export function Empty({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex flex-col gap-2 rounded-2xl border border-dashed border-[var(--line)] p-4">
      <p className="text-[16px]">{title}</p>
      <p className="text-[14px] text-[var(--muted)]">{hint}</p>
    </div>
  )
}

export function ErrorView({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4">
      <p className="text-[16px]">Не получилось прочитать данные</p>
      <p className="text-[14px] text-[var(--muted)]">{message}</p>
      <button type="button" onClick={onRetry} className="tap rounded-xl border border-[var(--line)] px-4 text-[16px]">
        Повторить
      </button>
    </div>
  )
}
