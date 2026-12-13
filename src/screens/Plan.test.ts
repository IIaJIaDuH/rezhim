import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { planInputOf, resolveDayPlan, type DayPlanChoice } from '../lib/dayPlan.ts'
import { DEFAULT_CHILD, type ChildSettings, type SleepRow } from '../lib/model.ts'
import { buildPlan, windowFor } from '../lib/engine.ts'
import Plan from './Plan.tsx'

// Используем настоящий расчёт. Подменяем только контекст будильников, не JSX.
const runtime = vi.hoisted(() => vi.fn())
vi.mock('../components/NotificationRuntime.tsx', () => ({ useNotificationRuntime: runtime }))

const now = new Date(2026, 11, 5, 10).getTime()
const profile = { ...DEFAULT_CHILD, birthAt: '2026-05-20', regressionEnabled: false }
const iso = (daysAgo: number, minute: number) => new Date(2026, 11, 5 - daysAgo, 0, minute).toISOString()
const nap = (daysAgo: number, start: number, duration = 30): SleepRow => ({
  startAt: iso(daysAgo, start), endAt: iso(daysAgo, start + duration), kind: 'nap',
  id: String(start) + '-' + daysAgo, updatedAt: iso(daysAgo, start), byMember: 'a',
  rev: 1, deletedAt: null, tz: 'UTC',
})
const past = (days: number) => Array.from({ length: days }, (_, i) => [nap(i + 1, 480), nap(i + 1, 630)]).flat()

function screen(sleeps: SleepRow[] = [], choice: DayPlanChoice | null = null, patch: Partial<ChildSettings> = {}) {
  const child = { ...profile, ...patch }
  const input = planInputOf(child, sleeps, now)
  const result = resolveDayPlan(input, choice, now)
  if (!result.ok) throw new Error(result.reason)
  const plan = result.plan
  expect(plan.base).toEqual(buildPlan(input))
  expect(plan.wakeWindow.minutes).toBe(windowFor(child, now, input.history))
  runtime.mockReturnValue({ dayPlan: { plan, choice, error: null } })
  const snapshot = { child, sleeps, feeds: [], diapers: [] }
  const container = document.createElement('div')
  container.innerHTML = renderToStaticMarkup(createElement(Plan, {
    data: { snapshot, loading: false, error: null, refresh: async () => {} },
    now,
    undo: { push: () => {} },
  }))
  const text = container.querySelector('[aria-labelledby="plan-basis"]')?.textContent
  return { plan, text, container }
}

describe('План: пояснение следует реальному расчёту', () => {
  it('не приписывает истории вес без подходящих недавних окон', () => {
    for (const sleeps of [[], past(2), past(14).map((row) => ({ ...row, kind: 'night' as const }))]) {
      const { plan, text } = screen(sleeps)
      expect(plan.wakeWindow.source).toBe('age')
      expect(text).toContain('Ориентируемся на возраст')
      expect(text).not.toContain('%')
    }
  })

  it.each([[3, 50], [14, 70]])('есть записи за %i дней: учтён точный вес', (days, percent) => {
    const { text } = screen(past(days))
    expect(text).toContain(`записи за последние 7 дней (${percent} %) и возраст (${100 - percent} %)`)
  })

  it('ручное окно имеет приоритет над историей и поправкой на возраст', () => {
    const { text, container } = screen(past(14), null, { birthAt: '2026-08-04', regressionEnabled: true, manualWindowMin: 120 })
    expect(text).toContain('Окно бодрствования задано вручную: 2 ч.')
    expect(text).not.toContain('записи за')
    expect(container.textContent).not.toMatch(/окна короче|укорочены|возрастной поправки/)
  })

  it('показывает реальную поправку после округления, не обещая ровно 15 %', () => {
    const { text } = screen([], null, { birthAt: '2026-08-04', regressionEnabled: true })
    expect(text).toContain('1 ч 50 мин вместо 2 ч 10 мин')
  })

  it('пересчёт после правки короткого сна исключает устаревшее решение', () => {
    const choice: DayPlanChoice = { kind: 'compensation', shortNapIndex: 0, reason: 'earlier-bedtime', label: 'неверный старый текст' }
    const { text } = screen([nap(0, 480, 20)], choice)
    expect(text).toContain('После короткого сна (20 мин) перенесли отбой с 20:00 на 19:30')
    expect(text).not.toContain(choice.label)
    const changed = screen([nap(0, 480, 60)], choice)
    expect(changed.plan.choice).toBeNull()
    expect(changed.text).toContain('Показан план без неё')
    expect(changed.text).not.toContain('перенесли')
    expect(screen([nap(0, 480, 60)]).text).toContain('Учли записанный сон с 08:00 до 09:00')
  })

  it('не подменяет новый записанный сон прогнозом от старой поправки', () => {
    const { plan, text, container } = screen([nap(0, 480, 20), nap(0, 535, 55)], {
      kind: 'compensation', shortNapIndex: 0, reason: 'sooner-nap', label: '',
    })
    expect(plan.choice).toBeNull()
    expect(text).toContain('Показан план без неё')
    expect(plan.blocks).toContainEqual(expect.objectContaining({ kind: 'nap', start: 535, minutes: 55 }))
    expect(container.textContent).not.toContain('Короткий сон')
  })

  it('ранний сон и «не спал» объясняются по затронутым интервалам', () => {
    const sleeps = [nap(0, 540)]
    const sooner = screen(sleeps, { kind: 'compensation', shortNapIndex: 0, reason: 'sooner-nap', label: '' })
    expect(sooner.text).toContain('перенесли следующий сон с 12:00 на 10:10')
    const skipped = screen(sleeps, { kind: 'skip-nap', at: 720, label: '' })
    expect(skipped.text).toContain('«не спал» в 12:00')
    expect(skipped.plan.blocks.some((b) => b.kind === 'nap' && b.start === 720)).toBe(false)
  })

  it('выезд показывает применённые часы, не исходный текст', () => {
    const { text } = screen([], { kind: 'travel', from: 720, minutes: 60, label: 'сон 4 ч' })
    expect(text).toContain('На время выезда')
    expect(text).toContain('с 12:00 до 13:00')
    expect(text).not.toContain('сон 4 ч')
  })

  it.each([360, 1195, 1300])('выезд в %i вне доступных снов не роняет экран и не выдаётся за применённый', (from) => {
    const { text, plan } = screen([], { kind: 'travel', from, minutes: 60, label: 'сон 4 ч' })
    expect(plan.blocks).toEqual(plan.base)
    expect(plan.choice).toBeNull()
    expect(text).toContain('не подошла')
    expect(text).not.toContain('план изменился')
  })

  it('до 8 недель не показывает часовых прогнозов', () => {
    const { text, container } = screen([], null, { birthAt: '2026-11-05' })
    expect(text).toBeUndefined()
    expect(container.textContent).toContain('До 8 недель плана по часам нет')
  })
})
