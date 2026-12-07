/** Состояния экрана: загрузка, пусто, ошибка. docs/DESIGN.md §6. */
import type { ReactNode } from 'react'
import { MoonIcon, SparkIcon } from './Icons.tsx'

export function Loading({ rows = 4 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-3" aria-busy="true" aria-live="polite">
      <p className="text-[14px] text-[var(--muted)]">Загружаем данные…</p>
      <div className="skeleton h-9 w-1/2" />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton h-16" style={{ animationDelay: `${i * 90}ms` }} />
      ))}
    </div>
  )
}

/** Пустое состояние: тихая луна со звёздами и что сделать дальше. */
export function Empty({ title, hint, children }: { title: string; hint: string; children?: ReactNode }) {
  return (
    <div className="card relative flex flex-col items-center gap-3 overflow-hidden px-6 py-9 text-center">
      <div className="relative grid h-20 w-20 place-items-center rounded-full bg-[var(--sleep-soft)] text-[var(--sleep)] [animation:float_5s_ease-in-out_infinite]">
        <MoonIcon size={36} />
        <SparkIcon size={16} className="absolute -top-1 right-0 text-[var(--accent)]" />
      </div>
      <p className="text-[18px] font-semibold tracking-tight">{title}</p>
      <p className="max-w-[34ch] text-[14px] leading-relaxed text-[var(--muted)]">{hint}</p>
      {children}
    </div>
  )
}

export function ErrorView({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="card flex flex-col gap-3 p-5">
      <p className="text-[17px] font-semibold">Не получилось прочитать данные</p>
      <p className="text-[14px] text-[var(--muted)]">{message}</p>
      <button type="button" onClick={onRetry} className="tap btn text-[16px]">
        Повторить
      </button>
    </div>
  )
}

/** Шапка экрана: подпись над заголовком и что-нибудь справа. */
export function ScreenHeader({ title, kicker, aside }: { title: string; kicker?: ReactNode; aside?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-col gap-1">
        {kicker ? <p className="eyebrow">{kicker}</p> : null}
        <h1 className="title">{title}</h1>
      </div>
      {aside ? <div className="min-w-0">{aside}</div> : null}
    </header>
  )
}
