/** Локальное время суток: всё «время дня» — по часам устройства (или по
 *  часовому поясу семьи на сервере, см. `withTimeZone` в apps/server). */
export const MS_MIN = 60_000
export const MS_DAY = 86_400_000
export const MINUTES_PER_DAY = 1440

const pad = (n: number) => String(n).padStart(2, '0')

function localDayOf(iso: string): number {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return Number.NaN
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Полночь локальных суток, в которые попал момент. */
export function midnightLocal(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function dayIndexLocal(ms: number): number {
  return Math.round(midnightLocal(ms) / MS_DAY)
}

/** Минуты от полуночи в локальных сутках момента. */
export function minutesOfDayLocal(ms: number): number {
  const d = new Date(ms)
  return d.getHours() * 60 + d.getMinutes()
}

/**
 * Минуты от полуночи «сегодня» для момента, который мог быть вчера или завтра.
 * Движок принимает значения за пределами 1440 — это ожидаемо.
 */
export function minutesOnTodayAxis(nowMs: number, atMs: number): number {
  return minutesOfDayLocal(atMs) + MINUTES_PER_DAY * (dayIndexLocal(atMs) - dayIndexLocal(nowMs))
}

/** Часы:минуты по минутам от полуночи (значения за 1440 показываются как часы > 24). */
export function clock(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  return `${pad(Math.floor(m / 60) % 100)}:${pad(m % 60)}`
}

/** «07:00» → минуты от полуночи; NaN — строка некорректна. */
export function parseHHMM(value: string | null | undefined): number {
  if (!value) return Number.NaN
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m) return Number.NaN
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return Number.NaN
  return h * 60 + min
}

/** Минуты от полуночи → «HH:MM» для полей time. */
export function toHHMM(minutes: number): string {
  if (!Number.isFinite(minutes)) return ''
  const m = ((Math.round(minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`
}

/** Часы на оси «сегодня»: значения за пределами суток подписываются «завтра/вчера». */
export function clockOnAxis(minutes: number): string {
  const wrapped = ((Math.round(minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  const shift = Math.round((Math.round(minutes) - wrapped) / MINUTES_PER_DAY)
  const base = clock(wrapped)
  if (shift === 1) return `${base} завтра`
  if (shift === -1) return `${base} вчера`
  return base
}

/** Локальная календарная дата рождения позже сегодняшней — профиль из будущего. */
export function isFutureDay(iso: string, now: number): boolean {
  const birth = localDayOf(iso)
  if (!Number.isFinite(birth)) return true
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  return birth > today.getTime()
}
