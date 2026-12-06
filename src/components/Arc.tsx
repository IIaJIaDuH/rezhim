/** Дуга прогресса окна с риской на 75 % — единственный выразительный элемент (docs/DESIGN.md §2). */
export function Arc({
  progress,
  tickAt = 0.75,
  label,
  sub,
}: {
  progress: number
  tickAt?: number
  label: string
  sub?: string
}) {
  const r = 88
  const cx = 100
  const cy = 104
  const len = Math.PI * r
  const p = Math.min(1, Math.max(0, progress))
  const angle = Math.PI * tickAt
  const tx = cx - r * Math.cos(angle)
  const ty = cy - r * Math.sin(angle)

  return (
    <div className="relative w-full max-w-[300px]">
      <svg viewBox="0 0 200 116" className="w-full" role="img" aria-label={label}>
        <path d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`} fill="none" stroke="var(--line)" strokeWidth="10" strokeLinecap="round" />
        <path
          d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={`${len * p} ${len}`}
        />
        <line x1={tx} y1={ty} x2={cx} y2={cy} stroke="var(--muted)" strokeWidth="1" strokeDasharray="3 3" />
        <circle cx={tx} cy={ty} r="3" fill="var(--muted)" />
      </svg>
      <div className="pointer-events-none absolute inset-x-0 bottom-1 flex flex-col items-center gap-1">
        <span className="text-[32px] font-medium tabular-nums leading-none">{label}</span>
        {sub ? <span className="text-[14px] text-[var(--muted)]">{sub}</span> : null}
      </div>
    </div>
  )
}
