/** Статистика «сегодня / 7 / 30 суток» против возрастных норм (ТЗ §7.4).
 *
 *  Слой данных: чистые функции, никаких React и DOM. UI может считать то же
 *  своим хелпером, но источник правды здесь — так цифры экрана и экспорта
 *  не разъезжаются.
 *
 *  Главное правило счёта: длительность записи — это пересечение её интервала
 *  с сутками. Ночь 20:30→06:20 делится между двумя днями своими частями,
 *  поэтому сумма за 7 и за 30 суток не двойная. Незакрытый сон обрывается
 *  моментом «сейчас». Мягко удалённые строки не считаются. */
import { bandFor, type Band } from './bands.ts'
import { correctedAgeDays, type Child } from './age.ts'
import type { DiaperRow, FeedRow, SleepRow, Snapshot } from './model.ts'

export const MS_MIN = 60_000

/** Окна локальных суток для диапазона «N дней назад … сегодня». Границы
 *  считаются через Date, чтобы переход DST не сдвигал сутки. */
export function dayWindows(now: number, days: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  for (let back = Math.max(1, Math.floor(days)) - 1; back >= 0; back--) {
    const d = new Date(today)
    d.setDate(d.getDate() - back)
    const start = d.getTime()
    const next = new Date(d)
    next.setDate(next.getDate() + 1)
    out.push({ start, end: next.getTime() })
  }
  return out
}

/** Минуты от полуночи локального времени. */
export function minutesOfDayLocal(ms: number): number {
  const d = new Date(ms)
  return d.getHours() * 60 + d.getMinutes()
}

/** Пересечение интервала [start,end) с сутками [dayStart,dayEnd) в минутах. */
export function clipMinutes(start: number, end: number, dayStart: number, dayEnd: number): number {
  const from = Math.max(start, dayStart)
  const to = Math.min(end, dayEnd)
  return to > from ? Math.round((to - from) / MS_MIN) : 0
}

export type DayStat = {
  start: number
  end: number
  /** Сумма сна, пересекающая эти сутки (ночь через полночь делится). */
  sleep: number
  day: number
  night: number
  naps: number
  feeds: number
  diapers: number
  /** Самое длинное бодрствование, начатое в этих сутках. */
  longestWake: number
  /** Начало ночи этих суток; null — ночи эти сутки не начинались. */
  bedtime: number | null
}

export type RangeStat = {
  days: DayStat[]
  avgSleep: number
  avgDay: number
  avgNight: number
  avgNaps: number
  avgFeeds: number
  avgDiapers: number
  /** Медиана самого длинного бодрствования по суткам диапазона. */
  medianLongestWake: number
  /** Среднее время отбоя, минуты от полуночи; после полуночи считается как
   *  1440+n, чтобы среднее не прыгало между 20:00 и 01:00. */
  avgBedtime: number | null
  /** Сутки, по которым есть хотя бы одна запись. */
  daysWithData: number
}

/** Отбой после полуночи кладём на ось «вечер того же дня»: 00:30 → 1470. */
const bedtimeAxis = (minutes: number): number => (minutes < 12 * 60 ? minutes + 1440 : minutes)

const median = (values: readonly number[]): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

const inDay = (ms: number, win: { start: number; end: number }): boolean =>
  Number.isFinite(ms) && ms >= win.start && ms < win.end

/** Самое длинное бодрствование внутри суток: промежуток между концом одного
 *  сна и началом следующего; учитываем только начатые в этих сутках. */
function longestWakeIn(sleeps: readonly SleepRow[], win: { start: number; end: number }, now: number): number {
  const rows = sleeps
    .map((s) => ({ start: Date.parse(s.startAt), end: s.endAt === null ? now : Date.parse(s.endAt) }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start)

  let best = 0
  for (let i = 0; i < rows.length; i++) {
    const wakeStart = rows[i]!.end
    if (!inDay(wakeStart, win)) continue
    const next = rows[i + 1]
    const wakeEnd = next ? Math.min(next.start, win.end) : Math.min(now, win.end)
    if (wakeEnd > wakeStart) best = Math.max(best, (wakeEnd - wakeStart) / MS_MIN)
  }
  return Math.round(best)
}

/** Статистика по готовым окнам суток. Строки с битым временем пропускаются,
 *  а не портят сумму. */
export function rangeStat(
  sleeps: readonly SleepRow[],
  feeds: readonly FeedRow[],
  diapers: readonly DiaperRow[],
  windows: readonly { start: number; end: number }[],
  now: number,
): RangeStat {
  const alive = sleeps.filter((s) => s.deletedAt === null)
  const days: DayStat[] = []

  for (const win of windows) {
    let sleep = 0
    let day = 0
    let night = 0
    let naps = 0
    let bedtime: number | null = null

    for (const s of alive) {
      const start = Date.parse(s.startAt)
      if (!Number.isFinite(start)) continue
      const end = s.endAt === null ? now : Date.parse(s.endAt)
      if (!Number.isFinite(end) || end <= start) continue
      const clipped = clipMinutes(start, end, win.start, win.end)
      if (clipped <= 0) continue
      sleep += clipped
      if (s.kind === 'night') {
        night += clipped
        if (start >= win.start && start < win.end) bedtime = minutesOfDayLocal(start)
      } else {
        day += clipped
        if (start >= win.start && start < win.end) naps += 1
      }
    }

    days.push({
      start: win.start,
      end: win.end,
      sleep,
      day,
      night,
      naps,
      feeds: feeds.filter((f) => f.deletedAt === null && inDay(Date.parse(f.at), win)).length,
      diapers: diapers.filter((d) => d.deletedAt === null && inDay(Date.parse(d.at), win)).length,
      longestWake: longestWakeIn(alive, win, now),
      bedtime,
    })
  }

  const count = windows.length || 1
  const bedtimes = days.map((d) => d.bedtime).filter((v): v is number => v !== null).map(bedtimeAxis)
  const wakes = days.map((d) => d.longestWake).filter((v) => v > 0)
  const oneDecimal = (v: number): number => Math.round(v * 10) / 10

  return {
    days,
    avgSleep: Math.round(days.reduce((acc, d) => acc + d.sleep, 0) / count),
    avgDay: Math.round(days.reduce((acc, d) => acc + d.day, 0) / count),
    avgNight: Math.round(days.reduce((acc, d) => acc + d.night, 0) / count),
    avgNaps: oneDecimal(days.reduce((acc, d) => acc + d.naps, 0) / count),
    avgFeeds: oneDecimal(days.reduce((acc, d) => acc + d.feeds, 0) / count),
    avgDiapers: oneDecimal(days.reduce((acc, d) => acc + d.diapers, 0) / count),
    medianLongestWake: median(wakes),
    avgBedtime: bedtimes.length ? Math.round(bedtimes.reduce((acc, v) => acc + v, 0) / bedtimes.length) % 1440 : null,
    daysWithData: days.filter((d) => d.sleep > 0 || d.feeds > 0 || d.diapers > 0).length,
  }
}

/** Сравнение средних диапазона с полосой возраста. Полоса — ориентир, поэтому
 *  статус мягкий: ниже/в коридоре/выше, без «ошибки». */
export type NormStatus = 'below' | 'in' | 'above'

export type NormCompare = {
  band: Band
  total: NormStatus
  day: NormStatus
  night: NormStatus
  naps: NormStatus
  longestWake: NormStatus
}

const status = (value: number, lo: number, hi: number): NormStatus =>
  value < lo ? 'below' : value > hi ? 'above' : 'in'

export function compareWithNorms(stat: RangeStat, band: Band): NormCompare {
  return {
    band,
    total: status(stat.avgSleep, band.totalMin, band.totalMax),
    day: status(stat.avgDay, band.dayMin, band.dayMax),
    night: status(stat.avgNight, band.nightMin, band.nightMax),
    naps: status(stat.avgNaps, band.napsMin, band.napsMax),
    longestWake: status(stat.medianLongestWake, band.wwMin, band.wwMax),
  }
}

/** Готовый срез по снимку данных: окно суток + средние + сравнение с нормой.
 *  Возраст берётся скорректированный, как и в движке плана. */
export function statisticsFor(
  snapshot: Snapshot,
  now: number,
  days: 1 | 7 | 30,
): { stat: RangeStat; norms: NormCompare; band: Band } {
  const windows = dayWindows(now, days)
  const stat = rangeStat(snapshot.sleeps, snapshot.feeds, snapshot.diapers, windows, now)
  const band = bandFor(correctedAgeDays(snapshot.child as Child, now))
  return { stat, norms: compareWithNorms(stat, band), band }
}
