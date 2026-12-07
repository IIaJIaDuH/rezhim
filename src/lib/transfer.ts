/** Перенос данных: JSON (полный, без потерь) и CSV (для педиатра).
 *
 *  JSON — это слепок базы, а не только витрины:
 *   • настройки ребёнка и все строки таблицы `settings`;
 *   • сны, кормления, подгузники — включая мягко удалённые (`deletedAt`);
 *   • весь аудит ревизий (`revisions`);
 *   • нормы возраста из таблицы `norms`.
 *  Формат версионируется (`schemaVersion`), поэтому файл, выгруженный старой
 *  сборкой, читается новой или честно отвергается с внятной ошибкой.
 *
 *  Импорт атомарный: сначала полная проверка всего файла, и только потом
 *  одна транзакция, которая заменяет содержимое. Неверный файл не меняет
 *  ничего — ни частичных записей, ни полубазы. */
import {
  LEGACY_BIRTH_KEY,
  LEGACY_EDD_KEY,
  SETTINGS_CHILD_KEY,
  SETTINGS_MEMBER_KEY,
  currentMemberId,
  db,
  readChildSettings,
  type SleepRecord,
} from './db.ts'
import {
  EXPORT_SCHEMA_VERSION,
  isIsoDateTime,
  isOneOf,
  isUuid,
  isValidTimeZone,
  localTz,
  normalizeChild,
  validateChild,
  validateChildFields,
  validateDiaper,
  validateFeed,
  validateMetadata,
  validateSleep,
  type ChildSettings,
  type DiaperRow,
  type FeedRow,
  type RevisionRow,
  type SettingsRow,
  type SleepRow,
} from '@rezhim/core/model.ts'

export type ExportFile = {
  app: 'rezhim'
  schemaVersion: number
  exportedAt: string
  tz: string
  child: ChildSettings
  settings: SettingsRow[]
  sleeps: SleepRow[]
  feeds: FeedRow[]
  diapers: DiaperRow[]
  revisions: RevisionRow[]
  norms: { id: string; data: unknown }[]
}

/* ------------------------------------------------------------------ экспорт */

export async function exportJson(): Promise<string> {
  // id автора должен лежать и в таблице настроек — иначе его не будет в файле
  await currentMemberId()
  const [child, settings, sleeps, feeds, diapers, revisions, norms] = await Promise.all([
    readChildSettings(),
    db.settings.orderBy('key').toArray(),
    // мягко удалённые строки тоже уходят в файл: иначе импорт их вернёт,
    // но «удалено» потеряется. Сортировка в JS, а не по индексу `uid`: строка
    // без uid не выпала бы из выгрузки молча — она честно упадёт на импорте.
    db.sleeps.toCollection().sortBy('uid'),
    db.feeds.orderBy('at').toArray(),
    db.diapers.orderBy('at').toArray(),
    db.revisions.orderBy('seq').toArray(),
    db.norms.toArray(),
  ])

  const file: ExportFile = {
    app: 'rezhim',
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    tz: localTz(),
    child,
    settings,
    sleeps: sleeps.map(toContractSleep),
    feeds,
    diapers,
    revisions,
    norms,
  }
  return JSON.stringify(file, null, 2)
}

/** Числовой PK наружу не отдаём: контрактный `id` сна — его UUID. */
function toContractSleep(r: SleepRecord): SleepRow {
  const { id: _numeric, uid, ...rest } = r
  return { ...rest, id: uid }
}

/* ------------------------------------------------------------------ импорт */

export class ImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportError'
  }
}

type RawRow = Record<string, unknown>

const asString = (v: unknown): string => (typeof v === 'string' ? v : '')

const isPlainObject = (v: unknown): v is RawRow => typeof v === 'object' && v !== null && !Array.isArray(v)

const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1

/** Метаданные строки файла: проверяются строго, ничего не «починяется».
 *  При ошибке возвращаются заглушки — файл всё равно будет отвергнут. */
function readMeta(row: RawRow, label: string, errors: string[]) {
  errors.push(...validateMetadata(row).map((e) => `${label}: ${e}`))
  return {
    byMember: asString(row.byMember),
    rev: isPosInt(row.rev) ? row.rev : 0,
    updatedAt: asString(row.updatedAt),
    deletedAt: row.deletedAt === null ? null : asString(row.deletedAt),
    tz: asString(row.tz),
  }
}

type Result = { errors: string[]; file?: ExportFile }

/** Проверка всего файла до единой записи в базу. */
function validateFile(raw: unknown): Result {
  if (!isPlainObject(raw)) return { errors: ['файл не является объектом JSON'] }
  const obj = raw
  if (obj.app !== 'rezhim') return { errors: ['это не выгрузка «Режима» (нет поля app)'] }
  if (typeof obj.schemaVersion !== 'number') return { errors: ['нет поля schemaVersion'] }
  if (obj.schemaVersion > EXPORT_SCHEMA_VERSION) {
    return {
      errors: [`файл создан более новой версией приложения (schemaVersion ${obj.schemaVersion})`],
    }
  }
  if (obj.schemaVersion < 1) {
    return { errors: [`неподдерживаемая версия формата (schemaVersion ${obj.schemaVersion})`] }
  }

  const errors: string[] = []
  for (const key of ['sleeps', 'feeds', 'diapers', 'revisions'] as const) {
    if (!Array.isArray(obj[key])) errors.push(`нет массива ${key}`)
  }
  if (errors.length) return { errors }

  // Ребёнок: присутствующие поля проверяются строго (мусор не «чинится»
  // умолчанием), отсутствующие — берут умолчание, как в старом файле.
  let child = normalizeChild({})
  if (obj.child !== undefined) {
    if (!isPlainObject(obj.child)) errors.push('child: должен быть объектом')
    else {
      errors.push(...validateChildFields(obj.child))
      child = normalizeChild(obj.child as Partial<ChildSettings>)
      errors.push(...validateChild(child))
    }
  }

  const seen = new Set<string>()
  const sleeps: SleepRow[] = []
  for (const row of obj.sleeps as unknown[]) {
    if (!isPlainObject(row)) {
      errors.push('sleep: строка не объект')
      continue
    }
    if (!isUuid(row.id)) {
      errors.push(`sleep: id не UUID v4 (${String(row.id)})`)
      continue
    }
    if (seen.has(row.id)) errors.push(`sleep: повторяющийся id ${row.id}`)
    seen.add(row.id)
    const label = `sleep ${row.id}`
    const item: SleepRow = {
      id: row.id,
      startAt: asString(row.startAt),
      endAt: row.endAt === null ? null : asString(row.endAt),
      kind: row.kind as SleepRow['kind'],
      ...readMeta(row, label, errors),
    }
    errors.push(...validateSleep(item).map((e) => `${label}: ${e}`))
    sleeps.push(item)
  }

  // Инвариант сна держится и при импорте: пересечений и двух идущих снов быть не может.
  const live = sleeps.filter((s) => s.deletedAt === null)
  const nowMs = Date.now()
  // «Не больше одного идущего» — отдельный инвариант: две будущие незакрытые
  // записи по времени не пересекаются, но обе «идут».
  const running = live.filter((s) => s.endAt === null)
  if (running.length > 1) {
    errors.push(`sleep: идущих снов ${running.length}, а идти может только один (${running.map((s) => s.id).join(', ')})`)
  }
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!
      const b = live[j]!
      const endA = a.endAt === null ? nowMs : Date.parse(a.endAt)
      const endB = b.endAt === null ? nowMs : Date.parse(b.endAt)
      if (Date.parse(a.startAt) < endB && Date.parse(b.startAt) < endA) {
        errors.push(`sleep: ${a.id} и ${b.id} пересекаются`)
      }
    }
  }

  const feeds: FeedRow[] = []
  for (const row of obj.feeds as unknown[]) {
    if (!isPlainObject(row)) {
      errors.push('feed: строка не объект')
      continue
    }
    if (!isUuid(row.id)) {
      errors.push(`feed: id не UUID v4 (${String(row.id)})`)
      continue
    }
    if (seen.has(row.id)) errors.push(`feed: повторяющийся id ${row.id}`)
    seen.add(row.id)
    const label = `feed ${row.id}`
    const item: FeedRow = {
      id: row.id,
      at: asString(row.at),
      kind: row.kind as FeedRow['kind'],
      amountMl: row.amountMl === null ? null : (row.amountMl as number),
      durationSec: row.durationSec === null ? null : (row.durationSec as number),
      note: asString(row.note),
      ...readMeta(row, label, errors),
    }
    errors.push(...validateFeed(item).map((e) => `${label}: ${e}`))
    feeds.push(item)
  }

  const diapers: DiaperRow[] = []
  for (const row of obj.diapers as unknown[]) {
    if (!isPlainObject(row)) {
      errors.push('diaper: строка не объект')
      continue
    }
    if (!isUuid(row.id)) {
      errors.push(`diaper: id не UUID v4 (${String(row.id)})`)
      continue
    }
    if (seen.has(row.id)) errors.push(`diaper: повторяющийся id ${row.id}`)
    seen.add(row.id)
    const label = `diaper ${row.id}`
    const item: DiaperRow = {
      id: row.id,
      at: asString(row.at),
      kind: row.kind as DiaperRow['kind'],
      ...readMeta(row, label, errors),
    }
    errors.push(...validateDiaper(item).map((e) => `${label}: ${e}`))
    diapers.push(item)
  }

  const revisions: RevisionRow[] = []
  for (const row of obj.revisions as unknown[]) {
    if (!isPlainObject(row)) {
      errors.push('revisions: строка не объект')
      continue
    }
    const label = `revisions #${String(row.seq ?? '?')}`
    if (!isOneOf(row.entity, ['sleep', 'feed', 'diaper'] as const)) {
      errors.push(`${label}: неизвестный entity (${String(row.entity)})`)
      continue
    }
    if (!isUuid(row.entityId)) {
      errors.push(`${label}: entityId не UUID (${String(row.entityId)})`)
      continue
    }
    if (row.after !== null && !(isPlainObject(row.after) && isUuid(row.after.id))) {
      errors.push(`${label}: после записи ${String(row.entityId)} нет корректного состояния`)
      continue
    }
    if (row.seq !== undefined && !isPosInt(row.seq)) errors.push(`${label}: seq — целое число от 1`)
    if (!isIsoDateTime(row.at)) errors.push(`${label}: at — не ISO-метка со временем и зоной`)
    if (!isPosInt(row.rev)) errors.push(`${label}: rev — целое число от 1`)
    if (!isUuid(row.byMember)) errors.push(`${label}: byMember не UUID v4`)
    if (row.after !== null && row.after.id !== row.entityId) errors.push(`${label}: состояние после записи относится к другой записи`)
    revisions.push({
      seq: isPosInt(row.seq) ? row.seq : undefined,
      at: asString(row.at),
      entity: row.entity,
      entityId: row.entityId,
      rev: isPosInt(row.rev) ? row.rev : 0,
      byMember: asString(row.byMember),
      after: (row.after ?? null) as RevisionRow['after'],
    })
  }

  const settings: SettingsRow[] = []
  if (obj.settings !== undefined && !Array.isArray(obj.settings)) errors.push('settings: не массив')
  const seenKeys = new Set<string>()
  for (const row of (Array.isArray(obj.settings) ? obj.settings : []) as unknown[]) {
    if (!isPlainObject(row) || typeof row.key !== 'string' || typeof row.value !== 'string') {
      errors.push('settings: строка должна быть { key, value } из строк')
      continue
    }
    if (seenKeys.has(row.key)) errors.push(`settings: повторяющийся ключ ${row.key}`)
    seenKeys.add(row.key)
    settings.push({ key: row.key, value: row.value })
  }

  const norms: { id: string; data: unknown }[] = []
  if (obj.norms !== undefined && !Array.isArray(obj.norms)) errors.push('norms: не массив')
  const seenNorms = new Set<string>()
  for (const row of (Array.isArray(obj.norms) ? obj.norms : []) as unknown[]) {
    if (!isPlainObject(row) || typeof row.id !== 'string' || !row.id) {
      errors.push('norms: строка должна быть { id, data }')
      continue
    }
    if (seenNorms.has(row.id)) errors.push(`norms: повторяющийся id ${row.id}`)
    seenNorms.add(row.id)
    norms.push({ id: row.id, data: row.data })
  }

  if (errors.length) return { errors }

  return {
    errors: [],
    file: {
      app: 'rezhim',
      schemaVersion: obj.schemaVersion,
      exportedAt: isIsoDateTime(obj.exportedAt) ? obj.exportedAt : new Date().toISOString(),
      tz: isValidTimeZone(obj.tz) ? obj.tz : localTz(),
      child,
      settings,
      sleeps,
      feeds,
      diapers,
      revisions,
      norms,
    },
  }
}

/** Импортировать выгрузку. Неверный файл не меняет базу. */
export async function importJson(text: string): Promise<void> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new ImportError('файл не читается как JSON')
  }

  const { errors, file } = validateFile(raw)
  if (!file) throw new ImportError(errors.slice(0, 12).join('; '))

  // Шесть таблиц: Dexie принимает не более пяти позиционных, поэтому массивом.
  await db.transaction(
    'rw',
    [db.sleeps, db.feeds, db.diapers, db.revisions, db.settings, db.norms],
    async () => {
      await Promise.all([db.sleeps.clear(), db.feeds.clear(), db.diapers.clear(), db.revisions.clear()])

      // Настройки: чужие ключи не удаляем (их мог добавить UI), перезаписываем
      // пришедшие в файле и ключи ребёнка. Строка автора — это устройство, а не
      // семья: из файла не берётся, у каждой базы остаётся своя.
      const child = file.child
      await db.settings.bulkPut([
        ...file.settings.filter((s) => s.key !== SETTINGS_CHILD_KEY && s.key !== SETTINGS_MEMBER_KEY),
        { key: SETTINGS_CHILD_KEY, value: JSON.stringify(child) },
        { key: LEGACY_BIRTH_KEY, value: child.birthAt },
        { key: LEGACY_EDD_KEY, value: child.edd ?? '' },
        { key: SETTINGS_MEMBER_KEY, value: await currentMemberId() },
      ])

      // Сны: числовой PK восстанавливаем по порядку, контрактный id — UUID.
      let numeric = 0
      for (const s of file.sleeps) {
        const { id, ...rest } = s
        await db.sleeps.put({ ...rest, uid: id, id: ++numeric } as SleepRecord, numeric)
      }
      await db.feeds.bulkPut(file.feeds)
      await db.diapers.bulkPut(file.diapers)
      // Аудит восстанавливаем с исходными номерами, чтобы порядок не менялся;
      // если номера в файле нет — автоинкремент поставит его сам.
      for (const r of file.revisions) {
        if (typeof r.seq === 'number') await db.revisions.put(r, r.seq)
        else await db.revisions.add(r)
      }
      // Нормы из файла — авторитетны целиком: таблица заменяется, чтобы из
      // прежней базы не оставались полосы, которых в выгрузке уже нет. Пустой
      // массив (старый файл без норм) свои нормы не трогает.
      if (file.norms.length) {
        await db.norms.clear()
        await db.norms.bulkPut(file.norms)
      }
    },
  )
}

/* --------------------------------------------------------------------- CSV */

/** Формулы в CSV — вектор атаки: ячейки, начинающиеся с `=`, `+`, `-`, `@`,
 *  табуляции или CR, Excel/Sheets исполняет. Такие ячейки обезвреживаем
 *  апострофом в начале — данные читаются как текст. */
const FORMULA_LEADERS = ['=', '+', '-', '@', '\t', '\r']

function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value)
  if (s.startsWith('\u200e')) s = s.slice(1)
  if (FORMULA_LEADERS.includes(s.slice(0, 1))) s = `'${s}`
  // кавычки удваиваем, ячейка всегда в кавычках — переводы строк в заметках не ломают строку
  return `"${s.replace(/"/g, '""')}"`
}

const csvRow = (cells: unknown[]): string => cells.map(csvCell).join(',')

const minutes = (startAt: string, endAt: string | null): string => {
  if (endAt === null) return ''
  const m = Math.round((Date.parse(endAt) - Date.parse(startAt)) / 60_000)
  return Number.isFinite(m) ? String(m) : ''
}

const FEED_KIND_RU: Record<FeedRow['kind'], string> = {
  breast_l: 'грудь (левая)',
  breast_r: 'грудь (правая)',
  bottle: 'бутылка',
  solid: 'прикорм',
}
const DIAPER_KIND_RU: Record<DiaperRow['kind'], string> = {
  wet: 'мокрый',
  dirty: 'грязный',
  mixed: 'смешанный',
}
const SLEEP_KIND_RU: Record<SleepRow['kind'], string> = { nap: 'день', night: 'ночь' }

/** Одна таблица для педиатра: сон, кормление, подгузник в хронологическом
 *  порядке. Мягко удалённые строки не выводятся. */
export async function exportCsv(): Promise<string> {
  const [sleeps, feeds, diapers] = await Promise.all([
    db.sleeps.filter((r) => r.deletedAt === null).sortBy('startAt'),
    db.feeds.filter((r) => r.deletedAt === null).sortBy('at'),
    db.diapers.filter((r) => r.deletedAt === null).sortBy('at'),
  ])

  const lines: string[] = [
    csvRow(['тип', 'начало', 'конец', 'длительность, мин', 'вид', 'объём, мл', 'заметка', 'id']),
  ]
  for (const s of sleeps) {
    lines.push(
      csvRow(['сон', s.startAt, s.endAt ?? '', minutes(s.startAt, s.endAt), SLEEP_KIND_RU[s.kind], '', '', s.uid]),
    )
  }
  for (const f of feeds) {
    lines.push(
      csvRow([
        'кормление',
        f.at,
        '',
        f.durationSec === null ? '' : String(Math.round(f.durationSec / 60)),
        FEED_KIND_RU[f.kind],
        f.amountMl === null ? '' : String(f.amountMl),
        f.note,
        f.id,
      ]),
    )
  }
  for (const d of diapers) {
    lines.push(csvRow(['подгузник', d.at, '', '', DIAPER_KIND_RU[d.kind], '', '', d.id]))
  }
  return `${lines.join('\r\n')}\r\n`
}
