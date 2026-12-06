export type Child = {
  readonly birthAt: string
  /** Предполагаемая дата родов — обязательна для недоношенных. */
  readonly edd: string | null
  readonly sex: 'm' | 'f' | null
  readonly softMode: boolean
  /** Ручная правка окна бодрствования в минутах; перебивает сетку и обучение. */
  readonly manualWindowMin?: number | null
  /** Регрессы можно выключить независимо от мягкого режима. */
  readonly regressionEnabled?: boolean
  /** Срок родов в неделях, если родитель ввёл его прямо; иначе считаем от ПДР. */
  readonly gestationWeeks?: number
}

const MS_DAY = 86_400_000
const PREMATURE_WEEK = 37
const CORRECTION_LIMIT_DAYS = 90
/** Границы правдоподобного срока родов в неделях. */
export const GESTATION_MIN_WEEK = 20
export const GESTATION_MAX_WEEK = 44

export function parseDay(iso: string | null): number {
  if (!iso) return Number.NaN
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : Number.NaN
}

/** Дата родов и ПДР — это КАЛЕНДАРНЫЕ ДНИ, а не мгновения. Настройки хранят
 *  их как локальный полдень (`fromDayInput`), и раньше ребёнок, родившийся
 *  сегодня, до 12:00 считался «родившимся в будущем» (U1), а возраст между
 *  00:00 и 12:00 отставал на сутки. День берём из самой строки (`YYYY-MM-DD`
 *  как записано; ISO со смещением — день в этой зоне) и превращаем в локальную
 *  полночь. Некорректные даты (2026-02-31, 13-й месяц, NaN) отвергаются. */
export function calendarDay(iso: string | null): number {
  if (!iso) return Number.NaN
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!m) return Number.NaN
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const probe = new Date(y, mo - 1, d)
  if (probe.getFullYear() !== y || probe.getMonth() !== mo - 1 || probe.getDate() !== d) return Number.NaN
  return probe.getTime()
}

/** Календарные сутки момента `at` — локальная полночь. */
export function calendarDayOf(ms: number): number {
  if (!Number.isFinite(ms)) return Number.NaN
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Срок родов в неделях: явный ввод родителя важнее расчёта от ПДР; 40, если ничего нет. */
export function gestationalWeeks(birthAt: string, edd: string | null, given?: number): number {
  if (typeof given === 'number' && Number.isFinite(given) && given >= GESTATION_MIN_WEEK && given <= GESTATION_MAX_WEEK) {
    return given
  }
  const birth = calendarDay(birthAt)
  const due = calendarDay(edd)
  if (!Number.isFinite(birth) || !Number.isFinite(due)) return 40
  const days = Math.round((due - birth) / MS_DAY)
  return days > 0 ? 40 - days / 7 : 40
}

/** Возраст в полных календарных сутках: разница календарных дней, без
 *  «полуденного» отставания и без сдвига на переходе DST. */
export function ageDays(birthAt: string, at: number): number {
  const birth = calendarDay(birthAt)
  const today = calendarDayOf(at)
  if (!Number.isFinite(birth) || !Number.isFinite(today)) return 0
  return Math.max(0, Math.round((today - birth) / MS_DAY))
}

/** До 3 месяцев у недоношенных возраст считается от ПДР, дальше — фактический. */
export function correctedAgeDays(child: Child, at: number): number {
  const actual = ageDays(child.birthAt, at)
  if (actual > CORRECTION_LIMIT_DAYS) return actual
  if (gestationalWeeks(child.birthAt, child.edd, child.gestationWeeks) >= PREMATURE_WEEK) return actual
  const due = calendarDay(child.edd)
  const today = calendarDayOf(at)
  if (!Number.isFinite(due) || !Number.isFinite(today)) return actual
  return Math.max(0, Math.round((today - due) / MS_DAY))
}

export function isPremature(child: Child): boolean {
  return gestationalWeeks(child.birthAt, child.edd, child.gestationWeeks) < PREMATURE_WEEK
}

/** Причина, по которой возраст ребёнка посчитать нельзя; null — всё в порядке.
 *  Движок отказывается строить план по такому ребёнку, UI показывает текст. */
export function childAgeError(child: Child, at: number): string | null {
  const birth = calendarDay(child.birthAt)
  if (!Number.isFinite(birth)) return 'дата родов не указана или некорректна'
  // «В будущем» — только если КАЛЕНДАРНЫЙ день родов позже календарного дня
  // `at`: хранимый локальный полдень сегодняшней даты — не будущее (U1).
  const today = calendarDayOf(at)
  if (Number.isFinite(today) && birth > today) return 'дата родов в будущем'
  const hasEdd = child.edd !== null && Number.isFinite(calendarDay(child.edd))
  if (child.edd !== null && !hasEdd) return 'ПДР указана некорректно'
  const g = child.gestationWeeks
  if (g !== undefined && g !== null && (!Number.isFinite(g) || g < GESTATION_MIN_WEEK || g > GESTATION_MAX_WEEK)) {
    return 'срок родов должен быть между 20 и 44 неделями'
  }
  // ТЗ §5.1: при недоношенности (< 37 нед.) возраст до 3 мес. считается от ПДР,
  // поэтому без ПДР недоношенного ребёнка посчитать нельзя.
  if (g !== undefined && g !== null && g < PREMATURE_WEEK && !hasEdd) {
    return 'для недоношенного ребёнка (срок меньше 37 недель) нужно указать ПДР'
  }
  return null
}

/** Причина, по которой ручная правка окна некорректна; null — можно применять. */
export function manualWindowError(child: Child): string | null {
  const v = child.manualWindowMin
  if (v === null || v === undefined) return null
  if (!Number.isFinite(v)) return 'ручное окно бодрствования должно быть числом'
  if (v < 5) return 'ручное окно бодрствования не может быть меньше 5 минут'
  if (v > 600) return 'ручное окно бодрствования не может превышать 10 часов'
  return null
}
