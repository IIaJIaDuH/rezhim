import type { Snapshot } from '../../lib/model.ts'
import { MS_MIN } from '../../lib/statistics.ts'

export type Period = 1 | 7
export type Totals = { sleep: number; feeds: number; diapers: number }
export type Includes = Record<keyof Totals, boolean>

const MS_DAY = 24 * 60 * MS_MIN

/** Rolling intervals, not calendar days. Only aggregate numbers cross this boundary.
 * Overlapping sleep records from two parents must not double the duration. */
export function totalsFor({ sleeps, feeds, diapers }: Omit<Snapshot, 'child'>, now: number, period: Period): Totals {
  const earliest = now - period * MS_DAY
  const intervals = sleeps
    .filter(row => row.deletedAt === null)
    .map(row => ({
      start: Math.max(Date.parse(row.startAt), earliest),
      end: row.endAt === null ? now : Math.min(now, Date.parse(row.endAt)),
    }))
    .filter(row => row.start < row.end)
    .sort((a, b) => a.start - b.start)

  let sleepMs = 0
  let covered = earliest
  for (const { start, end } of intervals) {
    sleepMs += Math.max(0, end - Math.max(start, covered))
    covered = Math.max(covered, end)
  }

  const inPeriod = (row: { at: string; deletedAt: string | null }) => {
    const time = Date.parse(row.at)
    return row.deletedAt === null && earliest < time && time <= now
  }
  return {
    sleep: Math.round(sleepMs / MS_MIN),
    feeds: feeds.filter(inPeriod).length,
    diapers: diapers.filter(inPeriod).length,
  }
}

/** Allowlist: never interpolate a record, profile, free text or a timestamp. */
export function summaryText(totals: Totals, period: Period, include: Includes): string {
  const lines: string[] = []
  if (include.sleep && totals.sleep > 0) lines.push('Сон по записям: ' + totals.sleep + ' мин.')
  if (include.feeds && totals.feeds > 0) lines.push('Записей о кормлениях: ' + totals.feeds + '.')
  if (include.diapers && totals.diapers > 0) lines.push('Записей о смене подгузника: ' + totals.diapers + '.')
  if (!lines.length) return ''
  return [
    'Составь короткую сводку для второго родителя. Только факты, без медицинских выводов и советов.',
    period === 1 ? 'За последние 24 часа:' : 'За последние 7 суток:',
    ...lines,
    'Это выборка из журнала. Записи могут быть неполными.',
  ].join('\n')
}
