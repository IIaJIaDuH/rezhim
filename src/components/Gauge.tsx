/**
 * Шкала «значение против нормы»: подсвеченная полоса нормы и точка значения.
 * Только образ (aria-hidden) — число и норма написаны текстом рядом. Вне нормы
 * точка остаётся тёплой, а не красной: расхождение — не ошибка (ТЗ §5.3).
 */
export function NormGauge({ value, min, max }: { value: number; min: number; max: number }) {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || max <= 0) return null
  const top = Math.max(max * 1.3, value * 1.08, 1)
  const pct = (n: number) => `${Math.min(100, Math.max(0, (n / top) * 100))}%`
  const inside = value >= min && value <= max
  return (
    <span className="relative my-2 block h-2 rounded-full bg-[var(--track)]" aria-hidden="true">
      <span
        className="absolute inset-y-0 rounded-full bg-[color-mix(in_srgb,var(--ok)_30%,transparent)]"
        style={{ left: pct(min), width: `calc(${pct(max)} - ${pct(min)})` }}
      />
      <span
        className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--surface)] shadow-[0_2px_6px_rgb(0_0_0/25%)] transition-[left] duration-700"
        style={{ left: pct(value), background: inside ? 'var(--ok)' : 'var(--accent-1)' }}
      />
    </span>
  )
}
