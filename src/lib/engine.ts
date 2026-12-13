import {
  BEDTIME_WINDOW,
  CYCLE_MODE_DAYS,
  DAYS_PER_MONTH,
  GRID,
  LEARNING_FROM_DAYS,
  LEARNING_FULL_DAYS,
  LEARNING_RECENT_DAYS,
  MINUTES_PER_DAY,
  REGRESSION_FACTOR,
  REGRESSION_MONTHS,
  REGRESSION_SPAN_DAYS,
  SHORT_NAP_MIN,
  bandFor,
  median,
  windowCorridor,
  type Band,
} from './bands.ts'
import { childAgeError, correctedAgeDays, manualWindowError, type Child } from './age.ts'

export type SleepKind = 'nap' | 'night'
export type Entry = { readonly startAt: string; readonly endAt: string; readonly kind: SleepKind }

export type BlockKind = 'wake' | 'nap' | 'feed' | 'night'
export type Block = {
  start: number
  minutes: number
  kind: BlockKind
  advisory: boolean
  regression: boolean
}

export type SettleWindow = {
  earliest: number
  ideal: number
  latest: number
  windowMin: number
  regression: boolean
}

const MS_MIN = 60_000
const MS_DAY = 86_400_000
/** Самый короткий дневной сон, который движок вообще планирует. */
const NAP_MIN = 15

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value))
const snap = (minutes: number) => Math.round(minutes / GRID) * GRID

/* ------------------------------------------------------------------- время */

/** Полночь локальных суток, в которые попадает момент. Локальных, не UTC:
 *  «сегодня» считается по часам родителя, иначе вечерний сон уходит в другие
 *  сутки и план строится вокруг неверного подъёма. */
export function localDayFloor(ms: number): number {
  if (!Number.isFinite(ms)) return Number.NaN
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Минуты от локальной полуночи этих суток. */
export function minutesSinceLocalMidnight(ms: number, dayFloor: number): number {
  return Math.round((ms - dayFloor) / MS_MIN)
}

/** Дата локальных суток в формате YYYY-MM-DD — ключ суток для статистики. */
export function localDayKey(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const y = String(d.getFullYear()).padStart(4, '0')
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/* --------------------------------------------------------------- обучение */

/** Сколько дней с записями (по локальным календарным датам стартов).
 *  Записи из будущего (`at` задан) не считаются: план опирается только на то,
 *  что уже случилось. */
export function loggedDays(history: readonly Entry[], at?: number): number {
  const days = new Set<string>()
  for (const e of history) {
    const ms = Date.parse(e.startAt)
    const end = Date.parse(e.endAt)
    if (!Number.isFinite(ms) || !Number.isFinite(end) || end <= ms) continue
    // Стаж — только по ЗАКОНЧЕННЫМ и уже случившимся снам: запись, чей конец
    // ещё не наступил, не считает день «прожитым» (E10).
    if (at !== undefined && end > at) continue
    days.add(localDayKey(ms))
  }
  return days.size
}

/** Вес собственной истории в плане: 0 до 3 суток, 0.5 до 14 суток, дальше 0.7
 *  (ТЗ §5.4). Стадия считается по всей глубине *прошлой* истории, а сами
 *  окна — по последним 7 суткам: старая история не тянет план назад, будущая —
 *  его не выдумывает. Без `at` считаются все записи (совместимость). */
export function learningWeight(history: readonly Entry[], at?: number): number {
  const days = loggedDays(history, at)
  if (days < LEARNING_FROM_DAYS) return 0
  return days < LEARNING_FULL_DAYS ? 0.5 : 0.7
}

/** Фактические окна бодрствования за последние 7 локальных суток: промежуток
 *  между концом одного дневного сна и началом следующего. Ночи не склеиваем. */
function ownWindows(history: readonly Entry[], band: Band, at: number): number[] {
  const floor = localDayFloor(at)
  const sorted = [...history]
    .map((e) => ({ s: Date.parse(e.startAt), e: Date.parse(e.endAt), k: e.kind }))
    .filter((x) => Number.isFinite(x.s) && Number.isFinite(x.e) && x.e > x.s)
    // Только закончившиеся до `at` сны: окно между сном, который ещё идёт, и
    // следующим не существует, а будущий конец не должен менять сегодняшнее окно.
    .filter((x) => x.e <= at && x.s >= floor - (LEARNING_RECENT_DAYS - 1) * MS_DAY)
    .sort((a, b) => a.s - b.s)
  const out: number[] = []
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!
    const next = sorted[i]!
    if (prev.k === 'night' || next.k === 'night') continue
    const window = Math.round((next.s - prev.e) / MS_MIN)
    if (window > 0 && window >= band.wwMin && window <= band.wwMax) out.push(window)
  }
  return out
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

/* ---------------------------------------------------------------- регрессы */

/** Регресс 4/8/12/18 мес ±15 дней. Выключается независимо от мягкого режима:
 *  `child.regressionEnabled === false` (ТЗ §5.5). */
export function inRegression(age: number, child?: Pick<Child, 'regressionEnabled'>): boolean {
  if (child && child.regressionEnabled === false) return false
  const months = age / DAYS_PER_MONTH
  return REGRESSION_MONTHS.some((m) => Math.abs(months - m) * DAYS_PER_MONTH <= REGRESSION_SPAN_DAYS)
}

/* -------------------------------------------------------------------- окно */

/** Ручная правка окна перебивает сетку и обучение; некорректная — игнорируется,
 *  причину отдаёт `manualWindowError`. */
function manualWindow(child: Child): number | null {
  const v = child.manualWindowMin
  if (v === null || v === undefined) return null
  if (manualWindowError(child)) return null
  return snap(v)
}

/** Основание базового окна, а не обещание длительности каждого блока. */
export type WakeWindow = {
  readonly minutes: number
  readonly source: 'manual' | 'age' | 'history'
  /** Фактическая доля истории: ноль, когда для расчёта нет подходящих окон. */
  readonly historyWeight: number
  /** Значение до возрастной поправки, только если она изменила итог. */
  readonly beforeCorrection: number | null
}

/** Окно ребёнка: середина полосы, сдвинутая к своей истории, зажатая коридором
 *  70–130 % середины внутри полосы; ручная правка — поверх всего; регресс −15 %. */
function wakeWindowFor(child: Child, at: number, history: readonly Entry[]): WakeWindow {
  const manual = manualWindow(child)
  if (manual !== null) return { minutes: manual, source: 'manual', historyWeight: 0, beforeCorrection: null }
  const age = correctedAgeDays(child, at)
  const band = bandFor(age)
  const base = median(band.wwMin, band.wwMax)
  const corridor = windowCorridor(band)
  const own = medianOf(ownWindows(history, band, at))
  const weight = own === null ? 0 : learningWeight(history, at)
  const blended = own === null ? base : base * (1 - weight) + own * weight
  const regressed = inRegression(age, child) ? blended * REGRESSION_FACTOR : blended
  const minutes = snap(clamp(regressed, corridor.lo, corridor.hi))
  const before = snap(clamp(blended, corridor.lo, corridor.hi))
  return {
    minutes,
    source: weight > 0 ? 'history' : 'age',
    historyWeight: weight,
    beforeCorrection: minutes === before ? null : before,
  }
}

export function windowFor(child: Child, at: number, history: readonly Entry[]): number {
  return wakeWindowFor(child, at, history).minutes
}

/**
 * Когда укладывать. now и lastWakeAt — минуты от полуночи; значения могут
 * переходить через 1440, это нормально.
 */
export function nextSleep(now: number, lastWakeAt: number, child: Child, history: readonly Entry[], atMs: number): SettleWindow {
  const windowMin = windowFor(child, atMs, history)
  const ideal = snap(lastWakeAt + windowMin)
  return {
    earliest: ideal - GRID * 3,
    ideal,
    latest: ideal + GRID * 3,
    windowMin,
    regression: inRegression(correctedAgeDays(child, atMs), child),
  }
}

/** Новорождённый режим: до 8 недель часового расписания нет — UI вместо плана
 *  показывает цикл «поел — бодрствует — засыпает». Окна при этом считаются. */
export function cycleMode(child: Child, at: number): boolean {
  return correctedAgeDays(child, at) < CYCLE_MODE_DAYS
}

/* ------------------------------------------------------ факт суток (якоря) */

/** Якорь — уже случившийся факт суток. Он не пересчитывается, под него
 *  подстраивается остаток дня. */
export type Anchor = { start: number; minutes: number; kind: 'wake' | 'nap' }

export type Anchors = {
  /** Подъём этих суток; NaN — подъёма в истории нет. */
  riseAt: number
  /** Отбой этих суток; null — ночь эти сутки ещё не начиналась. */
  bedtime: number | null
  blocks: Anchor[]
}

/** Факт суток из истории: подъём = конец последней ночи этих локальных суток,
 *  отбой = начало ночи этих суток, сны = записанные сны целиком внутри суток.
 *  Значения — минуты от локальной полуночи, округлённые к сетке 5 мин.
 *  Правка конца сна на 20 минут меняет якорь, а с ним и весь остаток плана. */
export function dayAnchors(history: readonly Entry[], at: number): Anchors {
  const floor = localDayFloor(at)
  const dayEnd = floor + MS_DAY
  let riseAt = Number.NaN
  let bedtime: number | null = null
  const naps: Anchor[] = []
  for (const e of history) {
    const s = Date.parse(e.startAt)
    const en = Date.parse(e.endAt)
    if (!Number.isFinite(s) || !Number.isFinite(en) || en <= s) continue
    if (e.kind === 'night') {
      if (en > floor && en <= dayEnd) {
        const mins = minutesSinceLocalMidnight(en, floor)
        if (!Number.isFinite(riseAt) || mins > riseAt) riseAt = mins
      }
      if (s >= floor && s < dayEnd) bedtime = minutesSinceLocalMidnight(s, floor)
    } else if (s >= floor && en <= dayEnd) {
      naps.push({ start: snap(minutesSinceLocalMidnight(s, floor)), minutes: snap((en - s) / MS_MIN), kind: 'nap' })
    }
  }
  naps.sort((a, b) => a.start - b.start)
  return { riseAt, bedtime, blocks: naps }
}

/* ------------------------------------------------------- корректность входа */

export type PlanInput = {
  readonly riseAt: number
  readonly bedtime: number
  readonly child: Child
  readonly history: readonly Entry[]
  readonly softMode: boolean
  readonly at: number
  /** Факт суток. По умолчанию берётся из `history` этих локальных суток;
   *  `anchors: null` строит план только по пожеланиям. */
  readonly anchors?: Anchors | null
}

/** Ночь этих суток: от отбоя до подъёма следующих суток. */
function nightMinutesOf(riseAt: number, bedtime: number): number {
  return riseAt + MINUTES_PER_DAY - bedtime
}

/** Причина, по которой план этих суток построить нельзя; null — можно.
 *  Сюда попадают только противоречия и невозможные дни: движок не создаёт
 *  отрицательный сон и не молчит — UI обязан показать текст. Отклонения от
 *  возрастной нормы, которые физически возможны, — это `planWarnings`. */
export function planInputError(input: PlanInput): string | null {
  const structural = structuralInputError(input)
  if (structural) return structural
  const { riseAt, bedtime, child, at } = input
  const band = bandFor(correctedAgeDays(child, at))
  const corridor = windowCorridor(band)
  const day = bedtime - riseAt
  // Минимально возможный день: napsMin снов, каждый — окно не короче нижней
  // границы коридора плюс сон NAP_MIN, плюс последнее окно перед отбоем.
  const minDay = band.napsMin * (corridor.lo + NAP_MIN) + corridor.lo
  if (day < minDay) {
    return `между подъёмом и отбоем не помещается ни один сон: бодрствование ${day} мин, нужно не меньше ${minDay} мин`
  }
  // Ручное окно перебивает сетку (ТЗ §3), но день обязан вместить хотя бы
  // окно → сон → окно; иначе это противоречие, которое UI показывает явно.
  const manualMin = manualWindow(child)
  if (manualMin !== null && day < manualMin * 2 + NAP_MIN) {
    return `ручное окно ${manualMin} мин не помещается между подъёмом и отбоем: нужно не меньше ${manualMin * 2 + NAP_MIN} мин, а есть ${day}`
  }
  return null
}

/** Отклонения от норм, которые родитель выбрал сам: план остаётся построимым,
 *  но UI показывает мягкую плашку. ТЗ §5.3: план — рекомендация, не приказ. */
export function planWarnings(input: PlanInput): string[] {
  if (planInputError(input)) return []
  const { riseAt, bedtime, child, at } = input
  const age = correctedAgeDays(child, at)
  const band = bandFor(age)
  const out: string[] = []
  const night = nightMinutesOf(riseAt, bedtime)
  if (night < band.nightMin || night > band.nightMax) {
    out.push(`ночь ${night} мин вне возрастной нормы ${band.nightMin}–${band.nightMax} мин`)
  }
  const bounds = bedtimeBounds(age)
  if (bedtime < bounds.earliest || bedtime > bounds.latest) {
    out.push(`отбой вне рекомендованного коридора ${bounds.earliest}–${bounds.latest} мин`)
  }
  const manual = manualWindow(child)
  if (manual !== null) {
    const corridor = windowCorridor(band)
    if (manual < corridor.lo || manual > corridor.hi) {
      out.push(`ручное окно ${manual} мин вне коридора полосы ${Math.round(corridor.lo)}–${Math.round(corridor.hi)} мин`)
    }
  }
  // Возрастная поправка показана вместе с результатом расчёта, а не как предупреждение.
  return out
}

/** Коридор отбоя по возрасту: 19:00–21:00 до 9 мес, 19:00–21:30 позже (ТЗ §5.3). */
export function bedtimeBounds(age: number): { earliest: number; latest: number } {
  if (age < BEDTIME_WINDOW.youngAgeDays) {
    return { earliest: BEDTIME_WINDOW.youngFrom, latest: BEDTIME_WINDOW.youngTo }
  }
  return { earliest: BEDTIME_WINDOW.olderFrom, latest: BEDTIME_WINDOW.olderTo }
}

/* ------------------------------------------------------------- построение */

type Corridor = { lo: number; hi: number }

function marker(template: Block, start: number, minutes: number, kind: BlockKind): Block {
  return { start, minutes, kind, advisory: template.advisory, regression: template.regression }
}

/** Кормления — маркеры нулевой длины в середине каждого бодрствования. */
function feedMarkers(blocks: readonly Block[]): Block[] {
  return blocks
    .filter((b) => b.kind === 'wake' && b.minutes >= 40)
    .map((b) => ({ start: snap(b.start + b.minutes / 2), minutes: 0, kind: 'feed' as const, advisory: b.advisory, regression: false }))
}

/**
 * Дозаполняет сутки от `from` до конца дня `dayEnd`. Первый блок остатка —
 * `first` (бодрствование или сон нужной длины), дальше сны чередуются с
 * окнами, перед отбоем — окно, затем ночь до `dayEnd`. Сны не короче NAP_MIN,
 * иначе их меньше. Сумма новых блоков ровно `dayEnd - cursor`, поэтому
 * инвариант 1440 держится при любом входе, включая невозможный.
 */
function fillRemainder(
  head: readonly Block[],
  from: number,
  bedFinal: number,
  dayEnd: number,
  naps: number,
  ww: number,
  first: { kind: 'wake' | 'nap'; minutes: number } | null,
  corridor: Corridor,
  template: Block,
  /** Ручное окно — команда родителя: хвост после якорей не может молча
   *  получиться длиннее или короче него (E9). */
  manualWake: number | null = null,
): Block[] {
  const wake = snap(clamp(ww, corridor.lo, corridor.hi))

  const out = head.map((b) => ({ ...b }))
  let cursor = from
  const headEnd = out.reduce((acc, b) => (b.minutes > 0 ? Math.max(acc, b.start + b.minutes) : acc), Number.NEGATIVE_INFINITY)
  if (Number.isFinite(headEnd)) {
    if (headEnd > cursor) cursor = headEnd
    else if (headEnd < cursor) out.push(marker(template, headEnd, cursor - headEnd, 'wake'))
  }

  // Якорь не может выходить за отбой: если факт уже перешёл bedtime, сутки
  // продолжаются от факта, а отбой сдвигается вперёд на этот перебег — иначе
  // блок лёг бы поверх якоря.
  const bed = Math.max(bedFinal, cursor)
  const firstIsNap = first?.kind === 'nap'
  // Первый блок не длиннее того, что осталось до отбоя минус окно и сон.
  const firstCap = firstIsNap ? bed - cursor - wake - NAP_MIN : corridor.hi
  let firstMin = first ? snap(clamp(first.minutes, GRID, Math.max(GRID, firstCap))) : wake
  let count = Math.max(0, Math.round(naps))
  if (firstIsNap && count < 1) count = 1

  let rest = firstIsNap ? count - 1 : count
  let perNap = 0
  let spare = 0
  for (;;) {
    // Бюджет снов: всё до отбоя минус первый блок и по окну на каждый сон.
    const avail = bed - cursor - firstMin - count * wake
    perNap = rest > 0 ? Math.floor(avail / rest / GRID) * GRID : 0
    if (rest === 0 || perNap >= NAP_MIN) {
      spare = rest > 0 ? Math.max(0, avail - perNap * rest) : 0
      break
    }
    count -= 1
    rest = firstIsNap ? count - 1 : count
  }

  const push = (minutes: number, kind: BlockKind) => {
    if (minutes <= 0) return
    out.push(marker(template, cursor, minutes, kind))
    cursor += minutes
  }

  // Отбой для хвоста: с ручным окном последний «бодрствует до отбоя» обязан
  // быть ровно этим окном — отбой двигается к cursor+wake, а не окно растягивается
  // до заданного отбоя (E9). Без ручного окна отбой остаётся где был.
  const tailBed = manualWake !== null && !firstIsNap && bed - cursor >= GRID ? snap(cursor + wake) : bed
  if (count === 0) {
    push(tailBed - cursor, 'wake')
    push(dayEnd - cursor, 'night')
    return out
  }
  if (firstIsNap) {
    push(firstMin, 'nap')
    for (let i = 0; i < rest; i++) {
      push(wake, 'wake')
      push(i === rest - 1 ? perNap + spare : perNap, 'nap')
    }
    push(bed - cursor, 'wake')
    push(dayEnd - cursor, 'night')
    return out
  }
  for (let i = 0; i < count; i++) {
    push(i === 0 ? firstMin : wake, 'wake')
    push(i === count - 1 ? perNap + spare : perNap, 'nap')
  }
  push(tailBed - cursor, 'wake')
  push(dayEnd - cursor, 'night')
  return out
}

/** Число снов дня: середина полосы, если вписывается в дневную норму, иначе
 *  любое вписывающееся, иначе середина (дальше решает `fillRemainder`). */
function napCountFor(band: Band, ww: number, nightMinutes: number): number {
  const mid = Math.round((band.napsMin + band.napsMax) / 2)
  const fits = (naps: number) => {
    const day = MINUTES_PER_DAY - nightMinutes - (naps + 1) * ww
    return day >= band.dayMin && day <= band.dayMax
  }
  if (fits(mid)) return mid
  for (let n = band.napsMin; n <= band.napsMax; n++) if (fits(n)) return n
  return mid
}

/** Сутки целиком: бодрствования, сны, ночь, маркеры кормлений.
 *  Инвариант: сумма минут положительных блоков ровно 1440, все времена кратны
 *  5, положительные блоки непрерывны и не пересекаются. Факт из истории этих
 *  локальных суток становится якорем, остаток дня подстраивается под него.
 *
 *  Структурно неверный вход (не число, подъём/отбой вне суток, отбой не позже
 *  подъёма) — исключение `PlanInputError`: пустой или битый план молча не
 *  отдаём. Невозможный, но осмысленный день (не помещается ни один сон, ручное
 *  окно не влезает) план строит с инвариантом, а причину даёт `planInputError`;
 *  UI обязан сначала показать её. */
/** Структурная неверность входа: не число, подъём/отбой вне суток, отбой не
 *  позже подъёма. Такие сутки построить нельзя в принципе — молча выдать
 *  пустой или битый план нельзя, поэтому `buildPlan` бросает это исключение.
 *  Невозможный, но осмысленный день (не помещается ни один сон) им НЕ является:
 *  там план строится с инвариантом, а причину даёт `planInputError`. */
export class PlanInputError extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(reason)
    this.name = 'PlanInputError'
    this.reason = reason
  }
}

/** Строгая часть `planInputError`: только то, что делает вход нечисловым или
 *  противоречивым по самой структуре суток. */
function structuralInputError(input: PlanInput): string | null {
  const { riseAt, bedtime, child, at } = input
  if (!Number.isFinite(riseAt) || !Number.isFinite(bedtime)) return 'подъём и отбой должны быть числом минут от полуночи'
  if (riseAt < 0 || riseAt >= MINUTES_PER_DAY) return 'подъём должен быть внутри суток, от 0 до 1435 минут'
  if (bedtime < 0 || bedtime > MINUTES_PER_DAY) return 'отбой должен быть внутри суток, от 0 до 1440 минут'
  if (bedtime <= riseAt) return 'отбой должен быть позже подъёма'
  if (!Number.isFinite(at)) return 'момент построения плана некорректен'
  const ageReason = childAgeError(child, at)
  if (ageReason) return ageReason
  const manual = child.manualWindowMin
  if (manual !== null && manual !== undefined) {
    const reason = manualWindowError(child)
    if (reason) return reason
  }
  return null
}

export function buildPlan(input: PlanInput): Block[] {
  return buildPlanWithBasis(input).blocks
}

/** Пояснение и шкала получаются из одного расчёта и одной версии истории. */
export function buildPlanWithBasis(input: PlanInput): { blocks: Block[]; wakeWindow: WakeWindow } {
  const structural = structuralInputError(input)
  if (structural) throw new PlanInputError(structural)
  const { child, history, softMode, at } = input
  const age = correctedAgeDays(child, at)
  const band = bandFor(age)
  const wakeWindow = wakeWindowFor(child, at, history)
  const regression = wakeWindow.beforeCorrection !== null
  const template: Block = { start: 0, minutes: 0, kind: 'wake', advisory: softMode, regression }

  const anchors = input.anchors === undefined ? dayAnchors(history, at) : input.anchors
  const rise = anchors && Number.isFinite(anchors.riseAt) ? snap(anchors.riseAt) : snap(input.riseAt)
  const wanted = anchors && anchors.bedtime !== null && anchors.bedtime > rise ? snap(anchors.bedtime) : snap(input.bedtime)
  const bedFinal = Math.max(wanted, rise + GRID)
  const dayEnd = rise + MINUTES_PER_DAY

  const head: Block[] = []
  let cursor = rise
  if (anchors) {
    for (const a of anchors.blocks) {
      if (a.minutes <= 0 || a.start + a.minutes > bedFinal) continue
      const start = Math.max(a.start, rise)
      if (start + a.minutes <= cursor) continue
      const from = Math.max(start, cursor)
      if (from > cursor) head.push(marker(template, cursor, from - cursor, 'wake'))
      head.push(marker(template, from, start + a.minutes - from, a.kind))
      cursor = from + (start + a.minutes - from)
    }
  }

  const ww = wakeWindow.minutes
  const corridor = windowCorridor(band)
  // Ручное окно — команда родителя, она перебивает сетку (ТЗ §3): коридор
  // для плана расширяется так, чтобы ручное значение не было срезано.
  const manual = manualWindow(child)
  const planCorridor: Corridor = manual === null
    ? corridor
    : { lo: Math.min(corridor.lo, manual), hi: Math.max(corridor.hi, manual) }
  const planned = napCountFor(band, ww, nightMinutesOf(rise, bedFinal))
  const taken = head.reduce((acc, b) => acc + (b.kind === 'nap' ? 1 : 0), 0)
  const remaining = Math.max(0, planned - taken)

  const blocks = fillRemainder(head, cursor, bedFinal, dayEnd, remaining, ww, null, planCorridor, template, manual)
  blocks.push(...feedMarkers(blocks))
  return { blocks: blocks.sort((a, b) => a.start - b.start), wakeWindow }
}

/* ------------------------------------------------------ короткий сон, выезд */

export type CompensateReason = 'sooner-nap' | 'earlier-bedtime'
export type Compensation = { reason: CompensateReason; label: string; plan: Block[] }

/** Короткий сон (< 45 мин) даёт два выхода: следующий сон раньше либо отбой
 *  раньше (ТЗ §2). Оба пересобирают остаток дня и держат сумму 1440.
 *
 *  «Отбой раньше» обязан быть НЕ позже исходного отбоя. Если после короткого
 *  сна до отбоя уже не помещается окно и минимальный сдвиг (факт подошёл вплотную
 *  к отбою или перешёл его), вариант не предлагается вовсе — остаётся только
 *  «следующий сон раньше»; молча отодвинуть отбой нельзя. */
export function compensate(input: PlanInput, plan: readonly Block[], shortNapIndex: number): Compensation[] {
  const naps = plan.filter((b) => b.kind === 'nap' && b.minutes > 0)
  const nap = naps[shortNapIndex]
  if (!nap || nap.minutes >= SHORT_NAP_MIN) return []

  const age = correctedAgeDays(input.child, input.at)
  const band = bandFor(age)
  const corridor = windowCorridor(band)
  const ww = windowFor(input.child, input.at, input.history)
  const night = plan.find((b) => b.kind === 'night')
  const bedtime = night ? night.start : snap(input.bedtime)
  const rise = plan.reduce((acc, b) => (b.minutes > 0 ? Math.min(acc, b.start) : acc), MINUTES_PER_DAY)
  const dayEnd = rise + MINUTES_PER_DAY
  const from = nap.start + nap.minutes
  const kept = plan
    .filter((b) => b.minutes > 0 && b.start + b.minutes <= from)
    .map((b) => ({ ...b }))
    .sort((a, b) => a.start - b.start)
  const laterNaps = plan.filter((b) => b.kind === 'nap' && b.minutes > 0 && b.start >= from).length
  const template = nap

  // «Следующий сон раньше» — короткое бодрствование сразу после короткого сна.
  const soonerWake = { kind: 'wake' as const, minutes: Math.max(GRID, Math.min(ww, nap.minutes + 10)) }
  const sooner = fillRemainder(kept, from, bedtime, dayEnd, Math.max(laterNaps, 1), ww, soonerWake, corridor, template)

  // «Отбой раньше»: цель — на полчаса раньше, но не позже bed-GRID и не раньше,
  // чем от `from` успевает пройти окно. Если после `from` до bed-GRID нет
  // целого окна — вариант недоступен (см. контракт функции).
  const bedEarlier = clamp(bedtime - GRID * 6, from + GRID * 2, bedtime - GRID)
  const feasible = bedEarlier > from && bedEarlier <= bedtime && bedEarlier >= from + GRID
  if (!feasible) {
    return [{ reason: 'sooner-nap', label: 'следующий сон раньше', plan: sooner }]
  }
  const earlier = fillRemainder(kept, from, bedEarlier, dayEnd, laterNaps, ww, null, corridor, template)
  return [
    { reason: 'sooner-nap', label: 'следующий сон раньше', plan: sooner },
    { reason: 'earlier-bedtime', label: 'отбой раньше', plan: earlier },
  ]
}

/** Префикс плана до момента `target`: закончившиеся блоки целиком, а блок, в
 *  который попал `target`, — обрезанным, С ТЕМ ЖЕ kind. Раньше обрезанный
 *  фактический сон превращался в «бодрствование»: запись о случившемся сне
 *  перекрашивалась на глазах (E8). */
function clipPrefix(plan: readonly Block[], target: number): Block[] {
  const out: Block[] = []
  for (const b of plan) {
    if (b.minutes <= 0 || b.kind === 'feed') continue
    const end = b.start + b.minutes
    if (end <= target) {
      out.push({ ...b })
      continue
    }
    if (b.start >= target) break
    // Блок пересекает момент выезда: оставляем часть до него, kind не трогаем.
    const minutes = snap(target - b.start)
    if (minutes >= GRID) out.push({ ...b, minutes })
    break
  }
  return out.sort((a, b) => a.start - b.start)
}

/** Параметры хвоста дня, общие для выезда и пропуска сна. */
type TailParams = {
  rise: number
  dayEnd: number
  bedtime: number
  corridor: Corridor
  ww: number
  template: Block
}

const tailParamsOf = (plan: readonly Block[]): TailParams => {
  const night = plan.find((b) => b.kind === 'night')
  const bedtime = night ? night.start : MINUTES_PER_DAY
  const rise = plan.reduce((acc, b) => (b.minutes > 0 ? Math.min(acc, b.start) : acc), MINUTES_PER_DAY)
  const dayEnd = rise + MINUTES_PER_DAY
  const wakes = plan.filter((b) => b.kind === 'wake' && b.minutes > 0).map((b) => b.minutes)
  const corridor: Corridor = wakes.length
    ? { lo: Math.min(...wakes), hi: Math.max(...wakes) }
    : { lo: GRID, hi: MINUTES_PER_DAY }
  const ww = medianOf(wakes) ?? corridor.lo
  const template: Block = { start: 0, minutes: 0, kind: 'wake', advisory: plan.some((b) => b.advisory), regression: plan.some((b) => b.regression) }
  return { rise, dayEnd, bedtime, corridor, ww, template }
}

/** Проверка, что `from` — момент внутри THESE суток плана: не раньше подъёма
 *  и не позже отбоя. Выезд до подъёма или после отбоя — не «сон на выезд», а
 *  другой день; раньше движок молча рисовал план на 1500 мин (E8). */
function assertWithinDay(from: number, p: TailParams): void {
  if (!Number.isFinite(from)) throw new PlanInputError('время выезда должно быть числом минут от полуночи')
  if (from < p.rise || from >= p.bedtime) {
    throw new PlanInputError(`время выезда должно быть между подъёмом и отбоем этих суток: ${clockOf(p.rise)}–${clockOf(p.bedtime)}`)
  }
}

const clockOf = (minutes: number): string => {
  const m = ((Math.round(minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** Сон на выезд: блоки, которые уже случились до выезда, остаются фактами
 *  (обрезанный на выезде сон остаётся сном); с `from` день пересобирается так,
 *  чтобы сон длиной не меньше `minutes` начался на выезде. Сумма 1440 держится.
 *  Выезд вне суток (до подъёма / после отбоя) — `PlanInputError`, а не
 *  сломанный план. */
export function travelShift(plan: readonly Block[], from: number, minutes: number): Block[] {
  const params = tailParamsOf(plan)
  assertWithinDay(snap(from), params)
  if (!Number.isFinite(minutes) || minutes <= 0) throw new PlanInputError('длительность сна на выезд должна быть положительным числом минут')
  const target = snap(from)
  const idx = plan.findIndex((b) => b.kind === 'nap' && b.minutes > 0 && b.start + b.minutes > target)
  if (idx === -1) return plan.map((b) => ({ ...b }))

  const kept = clipPrefix(plan, target)
  const laterNaps = plan.filter((b) => b.kind === 'nap' && b.minutes > 0 && b.start >= target).length
  const template = plan[idx]!
  const walk = { kind: 'nap' as const, minutes: Math.max(GRID, snap(minutes)) }
  return fillRemainder(kept, target, params.bedtime, params.dayEnd, 1 + laterNaps, params.ww, walk, params.corridor, template)
}

/** Пересобрать остаток суток с `from` с заданным числом снов — для «не спал»
 *  (ТЗ §3): плановый сон, который ребёнок не взял, убирается, и хвост дня
 *  строится с `naps` снами вместо него. Факты до `from` сохраняются с их kind,
 *  отбой и окно — из плана, сумма 1440 и сетка 5 держатся. Никакого
 *  фантомного сна: если после `from` снов не осталось, день просто идёт до отбоя.
 *
 *  `naps` — сколько снов должно быть ПОСЛЕ `from`. Если запрошено больше, чем
 *  физически влезает, `fillRemainder` уменьшит число само; меньше нуля — ошибка.
 *  Возвращает `null`, когда `from` вне суток или туда уже ничего не влезает. */
export function rebuildDayTail(plan: readonly Block[], from: number, naps: number): Block[] | null {
  const params = tailParamsOf(plan)
  try {
    assertWithinDay(snap(from), params)
  } catch {
    return null
  }
  if (!Number.isInteger(naps) || naps < 0) throw new PlanInputError('число снов после правки должно быть целым неотрицательным')
  const target = snap(from)
  const kept = clipPrefix(plan, target)
  if (kept.reduce((acc, b) => acc + b.minutes, 0) === 0 && target > params.rise) {
    // Ничего не сохранилось, а `from` позже подъёма: день до `from` пуст —
    // заполняем бодрствованием, чтобы сутки остались непрерывными.
    kept.push({ ...params.template, start: params.rise, minutes: target - params.rise })
  }
  const bed = Math.max(params.bedtime, kept.reduce((acc, b) => Math.max(acc, b.start + b.minutes), 0))
  if (bed - target < GRID) return null
  return fillRemainder(kept, target, bed, params.dayEnd, naps, params.ww, null, params.corridor, params.template)
}

/** Совместимость: прежний сдвиг хвоста с гашением разницы в ночи. */
export function shiftTail(plan: readonly Block[], from: number, delta: number): Block[] {
  return settle(plan.map((b) => (b.start >= from ? { ...b, start: b.start + delta } : { ...b })))
}

/** Убирает наложения и подгоняет последний блок так, чтобы сутки были ровно 1440. */
function settle(plan: Block[]): Block[] {
  const sorted = plan.map((b) => ({ ...b })).sort((a, b) => a.start - b.start)
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!
    const cur = sorted[i]!
    if (cur.minutes > 0 && cur.start < prev.start + prev.minutes) cur.start = prev.start + prev.minutes
  }
  const total = sorted.reduce((acc, b) => acc + b.minutes, 0)
  const anchor = sorted.filter((b) => b.minutes > 0).pop()
  if (anchor) anchor.minutes = Math.max(GRID, anchor.minutes + (MINUTES_PER_DAY - total))
  return sorted
}

export function totalMinutes(): number {
  return MINUTES_PER_DAY
}
