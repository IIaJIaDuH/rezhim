/** Возрастные полосы режима — читаются из `norms.json` (данные, не логика).
 *  Источник цифр — docs/TZ.md §5.2: объединение таблиц NapCoach, BabySleep RU,
 *  НМИЦ здоровья детей, Cleveland Clinic, Pampers. Полоса — только отправная
 *  точка, дальше решает история конкретного ребёнка.
 *  Правка цифр в `norms.json` не требует трогать движок; DATA сидирует тот же
 *  файл в БД. */
import norms from './norms.json' with { type: 'json' }

export type Band = {
  readonly id: string
  readonly label: string
  readonly fromDays: number
  readonly toDays: number
  readonly wwMin: number
  readonly wwMax: number
  readonly napsMin: number
  readonly napsMax: number
  readonly dayMin: number
  readonly dayMax: number
  readonly nightMin: number
  readonly nightMax: number
  readonly totalMin: number
  readonly totalMax: number
}

export type NormsMeta = {
  readonly version: number
  readonly gridMin: number
  readonly minutesPerDay: number
  readonly clampLo: number
  readonly clampHi: number
  readonly shortNapMin: number
  readonly daysPerMonth: number
  readonly cycleModeDays: number
  readonly learningFromDays: number
  readonly learningFullDays: number
  readonly learningRecentDays: number
  readonly regressionMonths: readonly number[]
  readonly regressionSpanDays: number
  readonly regressionFactor: number
  readonly nightDefaultMin: number
  readonly bedtimeWindow: {
    readonly youngFrom: number
    readonly youngTo: number
    readonly olderFrom: number
    readonly olderTo: number
    readonly youngAgeDays: number
  }
}

export type NormsFile = { readonly meta: NormsMeta; readonly bands: readonly Band[] }

/** Проверка формы файла норм. Падаем рано и по-русски, а не тихим NaN в плане. */
function assertNorms(raw: NormsFile): NormsFile {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.bands) || raw.bands.length === 0) {
    throw new Error('norms.json: нет полос возраста (bands)')
  }
  let prev = 0
  for (const b of raw.bands) {
    const ok =
      Number.isFinite(b.fromDays) && Number.isFinite(b.toDays) &&
      Number.isFinite(b.wwMin) && Number.isFinite(b.wwMax) &&
      Number.isFinite(b.napsMin) && Number.isFinite(b.napsMax) &&
      Number.isFinite(b.dayMin) && Number.isFinite(b.dayMax) &&
      Number.isFinite(b.nightMin) && Number.isFinite(b.nightMax) &&
      Number.isFinite(b.totalMin) && Number.isFinite(b.totalMax)
    if (!ok) throw new Error(`norms.json: полоса ${b.id ?? '?'} содержит нечисловые границы`)
    if (b.fromDays !== prev) throw new Error(`norms.json: разрыв в возрасте у полосы ${b.id}`)
    if (b.toDays <= b.fromDays) throw new Error(`norms.json: полоса ${b.id} пуста по возрасту`)
    if (b.wwMax < b.wwMin || b.dayMax < b.dayMin || b.nightMax < b.nightMin || b.totalMax < b.totalMin) {
      throw new Error(`norms.json: полоса ${b.id}: верхняя граница ниже нижней`)
    }
    if (b.napsMax < b.napsMin || b.napsMin < 0) throw new Error(`norms.json: полоса ${b.id}: неверное число снов`)
    prev = b.toDays
  }
  return raw
}

export const NORMS: NormsFile = assertNorms(norms as NormsFile)
export const META: NormsMeta = NORMS.meta

export const BANDS: readonly Band[] = NORMS.bands

export const MINUTES_PER_DAY = META.minutesPerDay
export const GRID = META.gridMin
export const CLAMP_LO = META.clampLo
export const CLAMP_HI = META.clampHi
export const SHORT_NAP_MIN = META.shortNapMin
export const DAYS_PER_MONTH = META.daysPerMonth
export const CYCLE_MODE_DAYS = META.cycleModeDays
export const LEARNING_FROM_DAYS = META.learningFromDays
export const LEARNING_FULL_DAYS = META.learningFullDays
export const LEARNING_RECENT_DAYS = META.learningRecentDays
export const REGRESSION_MONTHS = META.regressionMonths
export const REGRESSION_SPAN_DAYS = META.regressionSpanDays
export const REGRESSION_FACTOR = META.regressionFactor
export const NIGHT_DEFAULT_MIN = META.nightDefaultMin
export const BEDTIME_WINDOW = META.bedtimeWindow

/** Полоса по возрасту в днях. Вне таблицы — крайняя. */
export function bandFor(ageDays: number): Band {
  const age = Number.isFinite(ageDays) ? Math.max(0, ageDays) : 0
  const hit = BANDS.find((b) => age >= b.fromDays && age < b.toDays)
  return hit ?? BANDS[BANDS.length - 1]!
}

/** Середина диапазона, округлённая до сетки. */
export function median(min: number, max: number): number {
  return Math.round((min + max) / 2 / GRID) * GRID
}

/** Коридор плана для полосы: не ниже 70 % и не выше 130 % середины, но внутри полосы. */
export function windowCorridor(band: Band): { lo: number; hi: number } {
  const mid = median(band.wwMin, band.wwMax)
  return { lo: Math.max(band.wwMin, mid * CLAMP_LO), hi: Math.min(band.wwMax, mid * CLAMP_HI) }
}
