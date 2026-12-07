/** Локальная база «Режима» (Dexie / IndexedDB). Полностью оффлайн.
 *
 *  Версия 1 (историческая): `sleeps: '++id, startAt'`, `settings: 'key'`.
 *  Версия 2: метаданные по ТЗ §9 — UUID v4, `rev`, `updatedAt`, `deletedAt`,
 *  `tz`, `byMember`; таблицы `feeds`, `diapers`, `revisions` (append-only
 *  аудит), `norms`. Миграция неразрушающая: числовые строки сна из v1
 *  остаются на месте (тот же числовой PK и те же значения), им дописываются
 *  метаданные; старые ключи настроек не удаляются.
 *
 *  Совместимость: `readChild()`, `saveChild()`, таблицы `sleeps`/`settings`
 *  и прежний тип `SleepRow` сохранены — старый UI продолжает компилироваться
 *  и писать валидные строки: хуки дописывают метаданные сами.
 *
 *  Два ограничения Dexie, которые определяют дизайн:
 *   1) хуки вызываются синхронно — значит в хуке нельзя `await`;
 *   2) транзакция Dexie включает только перечисленные таблицы — значит хук
 *      не может писать в `revisions`, если вызывающий открыл транзакцию
 *      только по `sleeps` (так делает старый UI). Поэтому хуки дописывают
 *      метаданные, а строки аудита пишет `repository.ts` в своей
 *      многотабличной транзакции. */
import Dexie, { type Table, type Transaction } from 'dexie'
import normsJson from '@rezhim/core/norms.json' with { type: 'json' }
import {
  DEFAULT_CHILD,
  isIsoDateTime,
  localTz,
  normalizeChild,
  uuidv4,
  type ChildSettings,
  type DiaperRow,
  type EntryType,
  type FeedRow,
  type Metadata,
  type RevisionRow,
  type SettingsRow,
} from '@rezhim/core/model.ts'

/** Строка сна в БД: прежний числовой PK (совместимость с v1 и старым UI)
 *  плюс контрактные метаданные. `uid` — UUID v4, тот самый `id` модели. */
export type SleepRecord = Omit<Metadata, 'id'> & {
  id?: number
  uid: string
  startAt: string
  endAt: string | null
  kind: 'nap' | 'night'
}

/** Прежний тип строки сна (v1). UI импортирует его из db.ts — не ломаем. */
export type SleepRow = { id?: number; startAt: string; endAt: string | null; kind: 'nap' | 'night' }
export type { SettingsRow }

/** Ключи таблицы `settings`. Прежние имена (v1) не переименовываем — они уже
 *  лежат в базах прошлых сборок. */
const sKey = (name: string): string => name
export const SETTINGS_CHILD_KEY = sKey('child')
export const SETTINGS_MEMBER_KEY = sKey('member')
export const LEGACY_BIRTH_KEY = sKey('birthAt')
export const LEGACY_EDD_KEY = sKey('edd')

/** Во время миграции хуки не должны пересчитывать метаданные — их ставит
 *  сама миграция. */
let migrating = false

export class RezhimDb extends Dexie {
  sleeps!: Table<SleepRecord, number>
  settings!: Table<SettingsRow, string>
  feeds!: Table<FeedRow, string>
  diapers!: Table<DiaperRow, string>
  revisions!: Table<RevisionRow, number>
  norms!: Table<{ id: string; data: unknown }, string>

  constructor(name = 'rezhim') {
    super(name)

    this.version(1).stores({
      sleeps: '++id, startAt',
      settings: 'key',
    })

    // PK `sleeps` остаётся числовым: Dexie отказывается менять тип первичного
    // ключа на месте («Not yet support for changing primary key»), а
    // неразрушающая миграция важнее. UUID живёт в уникальном индексе `uid` —
    // по нему работает контрактный API репозитория.
    this.version(2).stores({
      sleeps: '++id, &uid, startAt, endAt, kind, deletedAt',
      settings: 'key',
      feeds: 'id, at, kind, deletedAt',
      diapers: 'id, at, kind, deletedAt',
      revisions: '++seq, entity, entityId, at',
      norms: 'id',
    })

    this.version(2).upgrade(async (trans) => {
      migrating = true
      try {
        await migrateV1toV2(trans)
      } finally {
        migrating = false
      }
    })

    installHooks(this)

    // База создана на пустом месте (без миграции v1) — upgrade не выполняется,
    // поэтому нормы и строку автора сидируем на событии `populate`.
    this.on('populate', (trans) => {
      trans.table('settings').put({ key: SETTINGS_MEMBER_KEY, value: memberIdSync() })
      return seedNorms(trans)
    })
  }
}

export const db = new RezhimDb()

type AnyTable = Table<any, any>
/** То, у чего можно попросить таблицу по имени: транзакция или сама база. */
type TableSource = { table(name: string): AnyTable }
const anyTable = (owner: TableSource, name: string): AnyTable => owner.table(name)

/** Строка аудита: полное состояние записи после изменения. Пишется внутри
 *  транзакции, уже включающей `revisions` (миграция или репозиторий). */
export function revisionRow(
  entity: EntryType,
  after: Record<string, unknown> & { id: string; rev: number; updatedAt: string },
  byMember: string,
): Omit<RevisionRow, 'seq'> {
  return {
    at: after.updatedAt,
    entity,
    entityId: after.id,
    rev: after.rev,
    byMember,
    after: after as RevisionRow['after'],
  }
}

/** Неразрушающая миграция v1 → v2. */
async function migrateV1toV2(trans: Transaction): Promise<void> {
  const tz = localTz()
  const now = new Date().toISOString()
  const member = memberIdSync()

  // 1. Числа сна из v1: строки не удаляются и не пересоздаются, им дописываются
  //    метаданные; прежний числовой id и прежние значения остаются.
  const sleeps = trans.table('sleeps') as Table<SleepRecord, number>
  const rows: SleepRecord[] = []
  await sleeps.toCollection().each((row) => rows.push(row))
  const revisions = anyTable(trans, 'revisions')
  for (const row of rows) {
    const uid = uuidv4()
    const meta = { uid, byMember: member, rev: 1, updatedAt: now, deletedAt: null, tz }
    await sleeps.put({ ...row, ...meta }, row.id)
    await revisions.add(
      revisionRow('sleep', { ...(row as unknown as Record<string, unknown>), id: uid, ...meta }, member),
    )
  }

  // 2. Настройки v1 (birthAt/edd ключ-значение) не трогаем; из них собирается
  //    строка `child` в том же формате ключ-значение. Ничего не выдумываем:
  //    если даты в базе нет, birthAt остаётся пустым.
  const settings = trans.table('settings') as Table<SettingsRow, string>
  const existingChild = await settings.get(SETTINGS_CHILD_KEY)
  if (!existingChild) {
    const birth = await settings.get(LEGACY_BIRTH_KEY)
    const edd = await settings.get(LEGACY_EDD_KEY)
    const child = normalizeChild({
      birthAt: birth?.value ?? '',
      edd: edd?.value ? edd.value : null,
    })
    await settings.put({ key: SETTINGS_CHILD_KEY, value: JSON.stringify(child) })
  }
  if (!(await settings.get(SETTINGS_MEMBER_KEY))) {
    await settings.put({ key: SETTINGS_MEMBER_KEY, value: member })
  }

  // 3. Нормы возраста — данные, они сидируются в БД (ТЗ §5.2).
  await seedNorms(trans)
}

/** Идемпотентная постановка норм из `norms.json` (файл принадлежит движку).
 *  Синхронно: файл импортирован статически, движок может править цифры без
 *  изменения этого файла. */
function seedNorms(owner: TableSource): Promise<unknown> {
  const norms = anyTable(owner, 'norms')
  const file = normsJson as unknown as { meta?: unknown; bands?: { id: string }[] } | null
  if (!file || typeof file !== 'object') return Promise.resolve()
  const jobs: Promise<unknown>[] = []
  if (file.meta) jobs.push(norms.put({ id: 'meta', data: file.meta }))
  for (const band of file.bands ?? []) jobs.push(norms.put({ id: `band:${band.id}`, data: band }))
  return Promise.all(jobs)
}

/** Нормы сидируются миграцией; этот вызов докрывает случай пустой базы v2. */
export async function ensureNorms(): Promise<void> {
  if (await db.norms.get('meta')) return
  await db.transaction('rw', db.norms, () => seedNorms(db))
}

/** Хуки гарантируют метаданные для любой записи — в том числе от старого UI,
 *  который пишет в `db.sleeps` напрямую. Хуки синхронные (см. шапку файла).
 *
 *  Хук ДОПОЛНЯЕТ метаданные, а не заменяет их: переданные и корректные
 *  `updatedAt`/`rev`/`byMember`/`tz`/`deletedAt` сохраняются как есть.
 *  Иначе bulkAdd/bulkPut (импорт бэкапа, синхронизация) молча перезаписывали
 *  бы историю LWW текущим временем. Сгенерировано только то, чего в строке
 *  нет или что не проходит проверку. */
type RemoteTransaction = Transaction & { rezhimRemoteWrite?: boolean }
/** Только внутри атомарного applyRemote: не менять серверные metadata и не создавать локальный echo. */
export function markRemoteWrites(transaction: Transaction): void { (transaction as RemoteTransaction).rezhimRemoteWrite = true }
const remoteWrite = (transaction: Transaction): boolean => !!(transaction as RemoteTransaction).rezhimRemoteWrite
function installHooks(dexie: RezhimDb): void {
  dexie.sleeps.hook('creating', (_primKey, obj, _trans) => {
    if (migrating || remoteWrite(_trans)) return
    Object.assign(obj as unknown as object, completeMeta(obj as unknown as Record<string, unknown>, memberIdSync(), 'uid'))
  })

  dexie.sleeps.hook('updating', (changes, _primKey, obj, _trans) => {
    if (migrating || remoteWrite(_trans)) return
    const ch = changes as Record<string, unknown>
    if (ch.rev !== undefined && ch.updatedAt !== undefined) return // посчитано вызывающим
    const rev = ((obj as unknown as Metadata).rev ?? 0) + 1
    return { rev, updatedAt: new Date().toISOString() }
  })

  const soft: ReadonlyArray<[AnyTable, 'feed' | 'diaper']> = [
    [dexie.feeds as unknown as AnyTable, 'feed'],
    [dexie.diapers as unknown as AnyTable, 'diaper'],
  ]
  for (const [table] of soft) {
    table.hook('creating', (_primKey, obj, _trans) => {
      if (migrating || remoteWrite(_trans)) return
      Object.assign(obj as unknown as object, completeMeta(obj as unknown as Record<string, unknown>, memberIdSync(), 'id'))
    })
    table.hook('updating', (changes, _primKey, obj, _trans) => {
      if (migrating || remoteWrite(_trans)) return
      const ch = changes as Record<string, unknown>
      if (ch.rev !== undefined && ch.updatedAt !== undefined) return
      const rev = ((obj as unknown as Metadata).rev ?? 0) + 1
      return { rev, updatedAt: new Date().toISOString() }
    })
  }
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/** Дополнить строку метаданными. `idKey` — имя UUID-поля: `uid` у сна
 *  (PK остаётся числовым), `id` у кормлений и подгузников. */
export function completeMeta<T extends Record<string, unknown>>(obj: T, member: string, idKey: 'uid' | 'id'): T {
  const out: Record<string, unknown> = { ...obj }
  out[idKey] = isText(out[idKey]) ? out[idKey] : uuidv4()
  out.byMember = isText(out.byMember) ? out.byMember : member
  out.rev = typeof out.rev === 'number' && Number.isInteger(out.rev) && out.rev >= 1 ? out.rev : 1
  out.updatedAt = isIsoDateTime(out.updatedAt) ? out.updatedAt : new Date().toISOString()
  out.deletedAt = isIsoDateTime(out.deletedAt) ? out.deletedAt : null
  out.tz = isText(out.tz) ? out.tz : localTz()
  return out as T
}

/** Ключ localStorage для id автора. Промежуточная сборка 2026-12-05 по ошибке
 *  писала его под литералом `'***'` — читаем и оттуда, чтобы устройство,
 *  побывавшее на той сборке, не сменило id. */
const MEMBER_STORAGE_KEY = 'rezhim.memberId'
const MEMBER_STORAGE_KEY_BROKEN = '***'
let memberCache: string | null = null

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Локальный идентификатор автора записей: один на устройство, создаётся один
 *  раз и переживает перезагрузку. Имя партнёра появится с синхронизацией.
 *  Синхронный доступ нужен хукам, поэтому кэш лежит в localStorage. */
export function memberIdSync(): string {
  if (memberCache) return memberCache
  const read = (key: string): string | null => {
    try {
      return globalThis.localStorage?.getItem(key) ?? null
    } catch {
      return null
    }
  }
  const write = (key: string, value: string): void => {
    try {
      globalThis.localStorage?.setItem(key, value)
    } catch {
      /* приватный режим: id живёт до перезагрузки */
    }
  }
  const stored = read(MEMBER_STORAGE_KEY) ?? read(MEMBER_STORAGE_KEY_BROKEN)
  if (stored && UUID_RE.test(stored)) {
    memberCache = stored
    // прочитали из битого ключа — переносим под нормальный, чтобы больше не искать
    if (read(MEMBER_STORAGE_KEY) !== stored) write(MEMBER_STORAGE_KEY, stored)
    return stored
  }
  const fresh = uuidv4()
  memberCache = fresh
  write(MEMBER_STORAGE_KEY, fresh)
  return fresh
}

/** Для экспорта: id автора должен быть и в таблице настроек. */
export async function currentMemberId(): Promise<string> {
  const id = memberIdSync()
  const hit = await db.settings.get(SETTINGS_MEMBER_KEY)
  if (!hit) await db.settings.put({ key: SETTINGS_MEMBER_KEY, value: id })
  return id
}

/** Настройки ребёнка одной JSON-строкой (ключ `child`) + прежние ключи. */
export async function readChildSettings(database: RezhimDb = db): Promise<ChildSettings> {
  const row = await database.settings.get(SETTINGS_CHILD_KEY)
  if (!row) return normalizeChild({})
  try {
    return normalizeChild(JSON.parse(row.value) as Partial<ChildSettings>)
  } catch {
    return normalizeChild({})
  }
}

export async function writeChildSettings(child: ChildSettings, database: RezhimDb = db): Promise<void> {
  await database.transaction('rw', database.settings, async () => {
    await database.settings.put({ key: SETTINGS_CHILD_KEY, value: JSON.stringify(child) })
    await database.settings.put({ key: 'sync:childUpdatedAt', value: new Date().toISOString() })
    // Прежние ключи — чтобы старый UI видел ребёнка без изменений.
    await database.settings.put({ key: LEGACY_BIRTH_KEY, value: child.birthAt })
    await database.settings.put({ key: LEGACY_EDD_KEY, value: child.edd ?? '' })
  })
}

/** Прежний API (экран «Сейчас» до перехода на `useData`). */
export async function readChild(): Promise<{ birthAt: string; edd: string | null }> {
  const birth = await db.settings.get(LEGACY_BIRTH_KEY)
  const edd = await db.settings.get(LEGACY_EDD_KEY)
  return {
    birthAt: birth?.value ?? new Date().toISOString().slice(0, 10),
    edd: edd?.value ? edd.value : null,
  }
}

export async function saveChild(birthAt: string, edd: string | null): Promise<void> {
  await db.transaction('rw', db.settings, async () => {
    await db.settings.put({ key: LEGACY_BIRTH_KEY, value: birthAt })
    await db.settings.put({ key: LEGACY_EDD_KEY, value: edd ?? '' })
    const child = await readChildSettings()
    await db.settings.put({
      key: SETTINGS_CHILD_KEY,
      value: JSON.stringify({ ...child, birthAt, edd: edd ?? null }),
    })
  })
}

export { DEFAULT_CHILD }
export type { ChildSettings, DiaperRow, FeedRow, Metadata, RevisionRow, EntryType }
