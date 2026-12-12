import type { ReactNode } from 'react'

export function HeroCard({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <section
      className={`hero-surface relative overflow-hidden rounded-[28px] p-5 sm:rounded-[32px] sm:p-6 ${className}`}
    >
      {children}
    </section>
  )
}

export function AppCard({
  children,
  variant = 'standard',
  className = '',
}: {
  children: ReactNode
  variant?: 'standard' | 'accent'
  className?: string
}) {
  const radius = variant === 'accent' ? 'rounded-[24px]' : 'rounded-[20px]'
  return (
    <section className={`glass-surface relative overflow-hidden ${radius} p-4 sm:p-5 ${className}`}>
      {children}
    </section>
  )
}

export function StatusPill({
  children,
  tone = 'neutral',
  className = '',
}: {
  children: ReactNode
  tone?: 'neutral' | 'sleep' | 'feed' | 'diaper' | 'awake' | 'warn'
  className?: string
}) {
  const toneStyle: Record<typeof tone, string> = {
    neutral: 'bg-[var(--surface-muted)] text-[var(--muted)] border-[var(--line)]',
    sleep: 'bg-[var(--tint-sleep)] text-[var(--color-sleep)] border-transparent',
    feed: 'bg-[var(--tint-feed)] text-[var(--color-feed)] border-transparent',
    diaper: 'bg-[var(--tint-diaper)] text-[var(--color-diaper)] border-transparent',
    awake: 'bg-[var(--tint-awake)] text-[var(--color-awake)] border-transparent',
    warn: 'bg-[var(--tint-feed)] text-[var(--warn)] border-transparent',
  }

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] font-medium leading-tight ${toneStyle[tone]} ${className}`}
    >
      {children}
    </span>
  )
}
