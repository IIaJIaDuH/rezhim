/**
 * Форматирование и локальные сутки. Всё «время суток» в UI — локальное,
 * а не UTC-остаток (docs/DESIGN.md §5).
 */
export {
  MS_DAY,
  MS_MIN,
  MINUTES_PER_DAY,
  clock,
  clockOnAxis,
  dayIndexLocal,
  isFutureDay,
  midnightLocal,
  minutesOfDayLocal,
  minutesOnTodayAxis,
  parseHHMM,
  toHHMM,
} from '@rezhim/core/time.ts'
import { MS_DAY, MS_MIN, clock, dayIndexLocal, minutesOfDayLocal } from '@rezhim/core/time.ts'

const pad = (n: number) => String(n).padStart(2, '0')

/** Часы:минуты по ISO-метке, в локальной зоне. */
export function hhmm(iso: string): string {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? clock(minutesOfDayLocal(ms)) : '—'
}

/** Таймер в формате ЧЧ:ММ (не «прыгает» — tabular-nums в CSS). */
export function elapsed(fromMs: number, toMs: number): string {
  const total = Math.max(0, Math.floor((toMs - fromMs) / MS_MIN))
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}

/** Длительность словами: «3 ч 12 мин». */
export function durationText(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  const h = Math.floor(m / 60)
  if (h === 0) return `${m} мин`
  return m % 60 === 0 ? `${h} ч` : `${h} ч ${m % 60} мин`
}

export function dayKeyLocal(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']

export function ruDate(ms: number): string {
  const d = new Date(ms)
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`
}

/** Подпись дня в журнале: «сегодня», «вчера», иначе дата. */
export function dayLabel(ms: number, nowMs: number): string {
  const diff = dayIndexLocal(nowMs) - dayIndexLocal(ms)
  if (diff === 0) return 'сегодня'
  if (diff === 1) return 'вчера'
  return ruDate(ms)
}

/** Значение для <input type="datetime-local"> в локальной зоне. */
export function toLocalInput(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Из <input type="datetime-local"> в ISO; null, если значение кривое. */
export function fromLocalInput(value: string): string | null {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * Пересечение интервала записи с локальными сутками [dayStart, dayEnd).
 * Ночь 20:30→06:20 делится между двумя сутками, а не попадает в одни целиком.
 */
export function clipMinutes(startMs: number, endMs: number, dayStartMs: number, dayEndMs: number): number {
  const from = Math.max(startMs, dayStartMs)
  const to = Math.min(endMs, dayEndMs)
  return to > from ? (to - from) / MS_MIN : 0
}

/** Русская плюрализация: plural(3, ['день','дня','дней']). */
export function plural(n: number, forms: [string, string, string]): string {
  const abs = Math.abs(n) % 100
  const last = abs % 10
  if (abs > 10 && abs < 20) return forms[2]!
  if (last > 1 && last < 5) return forms[1]!
  if (last === 1) return forms[0]!
  return forms[2]!
}

/** Значение для <input type="date"> из ISO-метки. */
export function toDateInput(iso: string | null): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Из <input type="date"> в ISO полдень локального времени (середина суток,
 *  чтобы переход на летнее время не сдвигал дату в другую сторону). */
export function fromDayInput(value: string): string | null {
  if (!value) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0)
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}

/** Скачивает текст как файл; оффлайн, без сервера. */
export function downloadText(filename: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Человекочитаемый текст ошибки для плашки в UI. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error && e.message) return e.message
  return 'неизвестная ошибка'
}

export const SLEEP_KIND_LABEL = { nap: 'дневной сон', night: 'ночной сон' } as const
export const FEED_KIND_LABEL = { breast_l: 'ГВ слева', breast_r: 'ГВ справа', bottle: 'бутылка', solid: 'прикорм' } as const
// Короткие метки: три кнопки подгузника делят 360 px и иначе вылезают.
export const DIAPER_KIND_LABEL = { wet: 'мокрый', dirty: 'грязный', mixed: 'смешанный' } as const

/** Локальная календарная дата без времени: сравнение дней, не мгновений. */
function localDay(iso: string): number {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return Number.NaN
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/**
 * Возраст словами: «первый день», «3 недели», «2 недели 6 дней», «5 месяцев
 * 27 дней». Считается по календарным дням, поэтому полдень даты родов не
 * превращает сегодняшнего ребёнка в «будущего».
 */
export function ageText(birthAt: string, now: number): string {
  const birth = localDay(birthAt)
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  if (!Number.isFinite(birth)) return ''
  const days = Math.round((today.getTime() - birth) / MS_DAY)
  if (days <= 0) return days === 0 ? 'первый день' : 'ещё не родился'
  if (days < 7) return `${days} ${plural(days, ['день', 'дня', 'дней'])}`
  // Месяцы считаем календарно, а не по 30 дней: иначе 27 дней превращаются
  // в «6 месяцев» ровно и подпись врёт на день-два.
  const from = new Date(birth)
  const months = (today.getFullYear() - from.getFullYear()) * 12 + (today.getMonth() - from.getMonth()) -
    (today.getDate() < from.getDate() ? 1 : 0)
  const anchor = new Date(from)
  anchor.setMonth(anchor.getMonth() + months)
  const rest = Math.round((today.getTime() - anchor.getTime()) / MS_DAY)
  if (months >= 1) {
    const tail = rest > 0 ? ` ${rest} ${plural(rest, ['день', 'дня', 'дней'])}` : ''
    return `${months} ${plural(months, ['месяц', 'месяца', 'месяцев'])}${tail}`
  }
  const weeks = Math.floor(days / 7)
  const leftover = days - weeks * 7
  const tail = leftover > 0 ? ` ${leftover} ${plural(leftover, ['день', 'дня', 'дней'])}` : ''
  return `${weeks} ${plural(weeks, ['неделя', 'недели', 'недель'])}${tail}`
}

