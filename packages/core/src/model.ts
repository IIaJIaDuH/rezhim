/** Модель данных «Режима». Контракт задан ТЗ §9 и планом реализации:
 *  UUID v4, ISO-время + tz, append-only с `rev`, мягкое удаление.
 *  Типы здесь — единственные; `db.ts`, `repository.ts`, `transfer.ts`
 *  и UI импортируют их отсюда. */

export type ChildSettings = {
  name: string
  birthAt: string
  edd: string | null
  sex: 'm' | 'f' | null
  softMode: boolean
  gestationWeeks: number
  manualWindowMin: number | null
  regressionEnabled: boolean
  riseTime: string
  bedtime: string
  theme: 'auto' | 'light' | 'dark'
  quietStart: string
  quietEnd: string
  notifications: { early: boolean; settle: boolean; late: boolean; wake: boolean }
}

export type Metadata = {
  id: string
  byMember: string
  rev: number
  updatedAt: string
  deletedAt: string | null
  tz: string
}

export type SleepRow = Metadata & {
  startAt: string
  endAt: string | null
  kind: 'nap' | 'night'
}

export type FeedRow = Metadata & {
  at: string
  kind: 'breast_l' | 'breast_r' | 'bottle' | 'solid'
  amountMl: number | null
  durationSec: number | null
  note: string
}

export type DiaperRow = Metadata & {
  at: string
  kind: 'wet' | 'dirty' | 'mixed'
}

export type Snapshot = {
  child: ChildSettings
  sleeps: SleepRow[]
  feeds: FeedRow[]
  diapers: DiaperRow[]
}

export type EntryType = 'sleep' | 'feed' | 'diaper'

/** Запись аудита: одна строка на каждое изменение (append-only). */
export type RevisionRow = {
  seq?: number
  at: string
  entity: EntryType
  entityId: string
  rev: number
  byMember: string
  /** Полное состояние строки после изменения; null — строка удалена мягко. */
  after: Omit<SleepRow, 'id'> & { id: string } | null
}

/** Настройки в БД хранятся одной строкой на ключ (совместимость с v1). */
export type SettingsRow = { key: string; value: string }

/** Версия формата экспорта. Менять при несовместимом изменении модели. */
export const EXPORT_SCHEMA_VERSION = 1

export const DEFAULT_CHILD: ChildSettings = {
  name: '',
  birthAt: '',
  edd: null,
  sex: null,
  softMode: false,
  gestationWeeks: 40,
  manualWindowMin: null,
  regressionEnabled: true,
  riseTime: '07:00',
  bedtime: '20:00',
  theme: 'auto',
  quietStart: '22:00',
  quietEnd: '07:00',
  notifications: { early: true, settle: true, late: true, wake: false },
}

export function uuidv4(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  // Аварийный путь: crypto.randomUUID недоступен (небезопасный контекст).
  const bytes = new Uint8Array(16)
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function localTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export const isUuid = (s: unknown): s is string =>
  typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)

/* ------------------------------------------------------------ даты и время */

/** Строгий разбор ISO-даты без `Date.parse`: тот принимает почти что угодно
 *  («Dec 5, 2026», «2026») и прокручивает несуществующий день вперёд
 *  (2026-02-31 → 3 марта). Здесь:
 *   • `date`     — `YYYY-MM-DD`, день существует в этом месяце (високосные учтены);
 *   • `datetime` — `YYYY-MM-DDTHH:mm[:ss[.sss]]` с обязательной зоной (`Z` или ±HH:MM);
 *   • `null`     — всё остальное. */
export type IsoKind = 'date' | 'datetime'

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2}))?$/
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

const isLeapYear = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
const daysInMonth = (y: number, m: number): number => (m === 2 && isLeapYear(y) ? 29 : (MONTH_DAYS[m - 1] ?? 0))

export function isoKind(s: unknown): IsoKind | null {
  if (typeof s !== 'string') return null
  const m = ISO_RE.exec(s)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null
  if (m[4] === undefined) return 'date'
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59) return null
  if (m[8] !== 'Z') {
    const off = /^([+-])(\d{2}):(\d{2})$/.exec(m[8]!)!
    if (Number(off[2]) > 23 || Number(off[3]) > 59) return null
  }
  return 'datetime'
}

/** Строгая дата: календарный день (`YYYY-MM-DD`) или полная метка со временем. */
export const isIso = (s: unknown): s is string => isoKind(s) !== null

/** Полная метка времени с зоной — только такие годятся для событий (сна,
 *  кормлений, аудита): дата без времени неоднозначна между устройствами. */
export const isIsoDateTime = (s: unknown): s is string => isoKind(s) === 'datetime'

/** Часовой пояс IANA (`Europe/Moscow`, `UTC`); иначе — `false`. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** Допуск на «будущее» для событий: экран правки задаёт время с точностью до
 *  минуты, и «сейчас, округлённое вверх» законно оказывается на секунды впереди. */
export const FUTURE_TOLERANCE_MS = 5 * 60_000

const isFutureEvent = (iso: string, now: number): boolean => Date.parse(iso) > now + FUTURE_TOLERANCE_MS

const localDayStart = (ms: number): number => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** Дата родов не может быть в будущем. Сравниваются календарные дни, а не
 *  мгновения: экран настроек кодирует выбранный день как местный полдень, и
 *  «родился сегодня» утром законно даёт метку на несколько часов вперёд. */
const isFutureBirth = (iso: string, now: number): boolean => {
  const day = isoKind(iso) === 'date' ? localDayOf(iso) : localDayStart(Date.parse(iso))
  return day > localDayStart(now)
}

function localDayOf(dateOnly: string): number {
  const [y, m, d] = dateOnly.split('-').map(Number)
  return new Date(y!, m! - 1, d!).getTime()
}

const parseHm = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))

export const isTime = (s: unknown): s is string =>
  typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s)

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
export const isOneOf = <T extends string>(v: unknown, list: readonly T[]): v is T =>
  typeof v === 'string' && (list as readonly string[]).includes(v)

/* ------------------------------------------------------- границы значений */

export const GESTATION_WEEKS_MIN = 20
export const GESTATION_WEEKS_MAX = 45
export const MANUAL_WINDOW_MIN = 5
export const MANUAL_WINDOW_MAX = 600
export const MANUAL_WINDOW_STEP = 5
export const AMOUNT_ML_MAX = 5000
export const DURATION_SEC_MAX = 86_400
export const NAME_MAX_LENGTH = 120
export const NOTE_MAX_LENGTH = 2000

export const FEED_KINDS = ['breast_l', 'breast_r', 'bottle', 'solid'] as const
export const DIAPER_KINDS = ['wet', 'dirty', 'mixed'] as const
export const SLEEP_KINDS = ['nap', 'night'] as const
export const NOTIFICATION_FLAGS = ['early', 'settle', 'late', 'wake'] as const
const CLOCK_KEYS = ['riseTime', 'bedtime', 'quietStart', 'quietEnd'] as const

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

const isValidGestation = (v: unknown): v is number => isInt(v, GESTATION_WEEKS_MIN, GESTATION_WEEKS_MAX)

const isValidManualWindow = (v: unknown): v is number | null =>
  v === null || (isInt(v, MANUAL_WINDOW_MIN, MANUAL_WINDOW_MAX) && v % MANUAL_WINDOW_STEP === 0)

/** Значения по умолчанию для старых строк настроек: пустой ребёнок не выдумывается,
 *  но и не ломает UI. Некорректное значение заменяется умолчанием — это чтение
 *  из своей базы; на входе снаружи (запись, импорт) работает строгая проверка
 *  `validateChild`/`validateChildFields`. */
export function normalizeChild(raw: Partial<ChildSettings> | null | undefined): ChildSettings {
  const c = raw ?? {}
  const n = c.notifications ?? DEFAULT_CHILD.notifications
  return {
    name: typeof c.name === 'string' ? c.name : '',
    birthAt: isIso(c.birthAt ?? '') ? (c.birthAt as string) : '',
    edd: c.edd == null ? null : isIso(c.edd) ? (c.edd as string) : null,
    sex: c.sex === 'm' || c.sex === 'f' ? c.sex : null,
    softMode: isBool(c.softMode) ? c.softMode : false,
    gestationWeeks: isValidGestation(c.gestationWeeks) ? c.gestationWeeks : 40,
    manualWindowMin: isValidManualWindow(c.manualWindowMin) ? c.manualWindowMin : null,
    regressionEnabled: isBool(c.regressionEnabled) ? c.regressionEnabled : true,
    riseTime: isTime(c.riseTime) ? c.riseTime : DEFAULT_CHILD.riseTime,
    bedtime: isTime(c.bedtime) ? c.bedtime : DEFAULT_CHILD.bedtime,
    theme: isOneOf(c.theme, ['auto', 'light', 'dark']) ? c.theme : 'auto',
    quietStart: isTime(c.quietStart) ? c.quietStart : DEFAULT_CHILD.quietStart,
    quietEnd: isTime(c.quietEnd) ? c.quietEnd : DEFAULT_CHILD.quietEnd,
    notifications: {
      early: isBool(n.early) ? n.early : true,
      settle: isBool(n.settle) ? n.settle : true,
      late: isBool(n.late) ? n.late : true,
      wake: isBool(n.wake) ? n.wake : false,
    },
  }
}

/** По-польная проверка настроек ребёнка. Проверяются только присутствующие
 *  поля (`undefined` = «не задано»): так импорт старого файла дополняет
 *  недостающее умолчаниями, но не пропускает мусор. */
export function validateChildFields(raw: Record<string, unknown>): string[] {
  const errs: string[] = []
  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length > NAME_MAX_LENGTH)) {
    errs.push(`child: name — строка до ${NAME_MAX_LENGTH} знаков`)
  }
  if (raw.birthAt !== undefined && raw.birthAt !== '' && isoKind(raw.birthAt) === null) {
    errs.push('child: некорректная дата родов birthAt (нужна реальная дата ISO)')
  }
  if (raw.edd !== undefined && raw.edd !== null && isoKind(raw.edd) === null) {
    errs.push('child: некорректная ПДР edd (нужна реальная дата ISO)')
  }
  if (raw.sex !== undefined && raw.sex !== null && raw.sex !== 'm' && raw.sex !== 'f') {
    errs.push('child: sex — m, f или null')
  }
  if (raw.softMode !== undefined && !isBool(raw.softMode)) errs.push('child: softMode — true или false')
  if (raw.gestationWeeks !== undefined && !isValidGestation(raw.gestationWeeks)) {
    errs.push(`child: срок беременности gestationWeeks — целое число ${GESTATION_WEEKS_MIN}–${GESTATION_WEEKS_MAX}`)
  }
  if (raw.manualWindowMin !== undefined && !isValidManualWindow(raw.manualWindowMin)) {
    errs.push(
      `child: ручное окно manualWindowMin — целое число, кратное ${MANUAL_WINDOW_STEP}, от ${MANUAL_WINDOW_MIN} до ${MANUAL_WINDOW_MAX} минут, или null`,
    )
  }
  if (raw.regressionEnabled !== undefined && !isBool(raw.regressionEnabled)) {
    errs.push('child: regressionEnabled — true или false')
  }
  for (const key of CLOCK_KEYS) {
    if (raw[key] !== undefined && !isTime(raw[key])) errs.push(`child: ${key} не HH:MM`)
  }
  if (raw.theme !== undefined && !isOneOf(raw.theme, ['auto', 'light', 'dark'])) {
    errs.push('child: theme — auto, light или dark')
  }
  if (raw.notifications !== undefined) {
    const n = raw.notifications as Record<string, unknown> | null
    if (typeof n !== 'object' || n === null) {
      errs.push('child: notifications — объект с флагами early/settle/late/wake')
    } else {
      for (const flag of NOTIFICATION_FLAGS) {
        if (!isBool(n[flag])) errs.push(`child: notifications.${flag} — true или false`)
      }
      for (const key of Object.keys(n)) {
        if (!(NOTIFICATION_FLAGS as readonly string[]).includes(key)) errs.push(`child: неизвестный флаг notifications.${key}`)
      }
    }
  }
  return errs
}

const CHILD_KEYS: ReadonlyArray<keyof ChildSettings> = [
  'name', 'birthAt', 'edd', 'sex', 'softMode', 'gestationWeeks', 'manualWindowMin', 'regressionEnabled',
  'riseTime', 'bedtime', 'theme', 'quietStart', 'quietEnd', 'notifications',
]

/** Полная проверка настроек ребёнка: типы всех полей, enum'ы, флаги, реальный
 *  календарь, отсутствие дат в будущем. Возвращает список ошибок по-русски;
 *  пусто — ОК. Пустой `birthAt` (`''`) — допустимое состояние «ребёнок ещё
 *  не заведён»: его нельзя ни «починить» выдуманной датой, ни отвергнуть. */
export function validateChild(c: ChildSettings, now: number = Date.now()): string[] {
  const raw = c as unknown as Record<string, unknown>
  const errs = validateChildFields(raw)
  for (const key of CHILD_KEYS) {
    if (raw[key] === undefined) errs.push(`child: нет поля ${key}`)
  }
  if (errs.length) return errs

  if (c.birthAt !== '' && isFutureBirth(c.birthAt, now)) errs.push('child: дата родов в будущем')
  if (c.gestationWeeks < 37 && c.edd === null) errs.push('child: срок < 37 недель — ПДР (edd) обязательна')
  if (parseHm(c.bedtime) <= parseHm(c.riseTime)) errs.push('child: отбой должен быть позже подъёма')
  return errs
}

/** Событие не может быть в будущем (с допуском `FUTURE_TOLERANCE_MS`). */
export function validateSleep(
  s: Omit<SleepRow, keyof Metadata> & Partial<Metadata>,
  now: number = Date.now(),
): string[] {
  const errs: string[] = []
  const startOk = isIsoDateTime(s.startAt)
  if (!startOk) errs.push('sleep: некорректное время начала (нужна ISO-метка со временем и зоной)')
  const endOk = s.endAt === null || isIsoDateTime(s.endAt)
  if (!endOk) errs.push('sleep: некорректное время конца')
  if (!isOneOf(s.kind, SLEEP_KINDS)) errs.push('sleep: неизвестный kind')
  if (startOk && endOk) {
    if (isFutureEvent(s.startAt, now)) errs.push('sleep: начало в будущем')
    if (s.endAt !== null) {
      if (Date.parse(s.endAt) < Date.parse(s.startAt)) errs.push('sleep: конец раньше начала')
      if (isFutureEvent(s.endAt, now)) errs.push('sleep: конец в будущем')
    }
  }
  return errs
}

export function validateFeed(
  f: Omit<FeedRow, keyof Metadata> & Partial<Metadata>,
  now: number = Date.now(),
): string[] {
  const errs: string[] = []
  if (!isIsoDateTime(f.at)) errs.push('feed: некорректное время (нужна ISO-метка со временем и зоной)')
  else if (isFutureEvent(f.at, now)) errs.push('feed: время в будущем')
  if (!isOneOf(f.kind, FEED_KINDS)) errs.push('feed: неизвестный kind')
  if (f.amountMl !== null && !isInt(f.amountMl, 0, AMOUNT_ML_MAX)) {
    errs.push(`feed: объём — целое число миллилитров от 0 до ${AMOUNT_ML_MAX} или null`)
  }
  if (f.durationSec !== null && !isInt(f.durationSec, 0, DURATION_SEC_MAX)) {
    errs.push(`feed: длительность — целое число секунд от 0 до ${DURATION_SEC_MAX} или null`)
  }
  if (typeof f.note !== 'string' || f.note.length > NOTE_MAX_LENGTH) {
    errs.push(`заметка (note) — не длиннее ${NOTE_MAX_LENGTH} знаков, сейчас ${f.note.length}`)
  }
  return errs
}

export function validateDiaper(
  d: Omit<DiaperRow, keyof Metadata> & Partial<Metadata>,
  now: number = Date.now(),
): string[] {
  const errs: string[] = []
  if (!isIsoDateTime(d.at)) errs.push('diaper: некорректное время (нужна ISO-метка со временем и зоной)')
  else if (isFutureEvent(d.at, now)) errs.push('diaper: время в будущем')
  if (!isOneOf(d.kind, DIAPER_KINDS)) errs.push('diaper: неизвестный kind')
  return errs
}

/** Метаданные строки (для импорта и прямых записей в таблицы): все поля
 *  обязательны и должны быть тем, чем названы. */
export function validateMetadata(m: Record<string, unknown>): string[] {
  const errs: string[] = []
  if (m.id !== undefined && !isUuid(m.id)) errs.push('id не UUID v4')
  if (!isUuid(m.byMember)) errs.push('byMember не UUID v4')
  if (!(typeof m.rev === 'number' && Number.isInteger(m.rev) && m.rev >= 1)) errs.push('rev — целое число от 1')
  if (!isIsoDateTime(m.updatedAt)) errs.push('updatedAt — не ISO-метка со временем и зоной')
  if (m.deletedAt !== null && !isIsoDateTime(m.deletedAt)) errs.push('deletedAt — null или ISO-метка')
  if (!isValidTimeZone(m.tz)) errs.push('tz — не часовой пояс IANA')
  return errs
}
