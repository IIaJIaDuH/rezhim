/** Репозиторий «Режима»: единственный способ менять данные из приложения.
 *
 *  Правила из ТЗ, которые здесь держатся:
 *   • снов не может быть два одновременно, и они не пересекаются — проверка
 *     и запись делаются в одной транзакции IndexedDB, поэтому гонка между
 *     вкладками не порождает двойной сон (вторая вкладка получает ошибку);
 *   • кормление может попадать внутрь сна — это норма, а не конфликт;
 *   • ПДР обязательна, если срок родов < 37 недель;
 *   • пустой ребёнок в начале — это пустой ребёнок, ничего не выдумываем;
 *   • любое изменение даёт новую ревизию и строку аудита (append-only),
 *     удаление мягкое: строка остаётся, у неё появляется `deletedAt`. */
import { db as defaultDb, memberIdSync, readChildSettings, revisionRow, writeChildSettings, type RezhimDb, type SleepRecord } from './db.ts'
import {
  localTz,
  normalizeChild,
  uuidv4,
  validateChild,
  validateDiaper,
  validateFeed,
  validateSleep,
  type ChildSettings,
  type DiaperRow,
  type EntryType,
  type FeedRow,
  type SleepRow,
  type Snapshot,
} from '@rezhim/core/model.ts'

const nowIso = (): string => new Date().toISOString()

/** Ошибка пользовательского уровня: текст читает человек, а не лог. */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValidationError'
  }
}

function fail(errors: string[]): never {
  throw new ValidationError(errors.join('; '))
}

/** Эффективный конец сна: незакрытый сон считается идущим до «сейчас». */
const endOf = (row: { startAt: string; endAt: string | null }, nowMs: number): number =>
  row.endAt === null ? nowMs : Date.parse(row.endAt)

/** Пересечение двух снов. Касание границ (один закончился, другой начался) —
 *  не пересечение. */
function sleepOverlap(
  a: { startAt: string; endAt: string | null },
  b: { startAt: string; endAt: string | null },
  nowMs: number,
): boolean {
  return Date.parse(a.startAt) < endOf(b, nowMs) && Date.parse(b.startAt) < endOf(a, nowMs)
}

/** Та же реализация CRUD для отдельного устройства/БД; прежние exports привязаны к singleton ниже. */
export function createRepository(db: RezhimDb = defaultDb) {
/**
 * Общая проверка целостности снов. Вызывается ВНУТРИ транзакции записи, поэтому
 * одинаково работает для старта, остановки, правки и восстановления: раньше
 * интервалы проверял только ручной saveSleep, а start/stop — нет.
 *
 * Два правила независимы: перекрытие интервалов и «не больше одного идущего».
 * Второе нельзя вывести из первого — две будущие незакрытые записи по времени
 * не пересекаются, но оба «идут».
 */
async function assertSleepIntegrity(
  candidate: { startAt: string; endAt: string | null },
  excludeUid: string | null,
  nowMs: number,
): Promise<void> {
  const others = await db.sleeps.filter((r) => r.deletedAt === null && r.uid !== excludeUid).toArray()
  const clash = others.find((r) => sleepOverlap(candidate, r, nowMs))
  if (clash) {
    throw new ValidationError(
      `Сон пересекается с другим сном (${clash.startAt}) — сначала исправьте один из них.`,
    )
  }
  if (candidate.endAt === null && others.some((r) => r.endAt === null)) {
    throw new ValidationError('Уже идёт незакрытый сон — сначала остановите его.')
  }
}

async function findSleep(uid: string): Promise<SleepRecord | undefined> {
  return db.sleeps.where('uid').equals(uid).first()
}

/* ------------------------------------------------------------------ чтение */

async function loadSnapshot(): Promise<Snapshot> {
  const [child, sleeps, feeds, diapers] = await Promise.all([
    readChildSettings(db),
    db.sleeps.filter((r) => r.deletedAt === null).sortBy('startAt'),
    db.feeds.filter((r) => r.deletedAt === null).sortBy('at'),
    db.diapers.filter((r) => r.deletedAt === null).sortBy('at'),
  ])
  return {
    child,
    sleeps: sleeps.map(toSleepRow),
    feeds,
    diapers,
  }
}

/** Строка сна из БД → строка сна контракта (числовой PK наружу не выходит). */
function toSleepRow(r: SleepRecord): SleepRow {
  const { id: _numericId, uid, ...rest } = r
  return { ...rest, id: uid }
}

/* --------------------------------------------------------------- настройки */

/** Сохранить настройки ребёнка. Проверка строгая и идёт ДО нормализации:
 *  кривое поле (NaN из пустого поля ввода, несуществующая дата, чужой enum)
 *  не «чинится» умолчанием молча — пользователь видит ошибку. */
async function saveSettings(child: ChildSettings): Promise<void> {
  const errors = validateChild(child)
  if (errors.length) fail(errors)
  const clean = normalizeChild(child)
  const cleanErrors = validateChild(clean)
  if (cleanErrors.length) fail(cleanErrors)
  await writeChildSettings(clean)
}

/* -------------------------------------------------------------------- сон */

/** Начать сон. Одна транзакция на проверку и запись: если вторая вкладка уже
 *  начала сон, здесь он увидит её запись и откажет. */
async function startSleep(kind: 'nap' | 'night', at?: string): Promise<string> {
  const startAt = at ?? nowIso()
  const errors = validateSleep({ startAt, endAt: null, kind })
  if (errors.length) fail(errors)

  return db.transaction('rw', db.sleeps, db.revisions, async () => {
    await assertSleepIntegrity({ startAt, endAt: null }, null, Date.now())
    const uid = uuidv4()
    const byMember = memberIdSync()
    const row: SleepRecord = {
      id: undefined,
      uid,
      startAt,
      endAt: null,
      kind,
      byMember,
      rev: 1,
      updatedAt: nowIso(),
      deletedAt: null,
      tz: localTz(),
    }
    await db.sleeps.add(row)
    await db.revisions.add(revisionRow('sleep', { ...row, id: uid } as never, byMember))
    return uid
  })
}

/** Остановить сон по UUID. `at` можно передать вручную — так правят задним числом. */
async function stopSleep(id: string, at?: string): Promise<void> {
  const endAt = at ?? nowIso()
  await db.transaction('rw', db.sleeps, db.revisions, async () => {
    const row = await findSleep(id)
    if (!row) throw new ValidationError('Сон не найден.')
    if (row.deletedAt !== null) throw new ValidationError('Сон удалён — сначала восстановите его.')
    if (row.endAt !== null) throw new ValidationError('Сон уже завершён.')
    const errors = validateSleep({ startAt: row.startAt, endAt, kind: row.kind })
    if (errors.length) fail(errors)
    await assertSleepIntegrity({ startAt: row.startAt, endAt }, id, Date.now())

    const rev = row.rev + 1
    const updatedAt = nowIso()
    await db.sleeps.put({ ...row, endAt, rev, updatedAt }, row.id)
    await db.revisions.add(
      revisionRow('sleep', { ...row, id, endAt, rev, updatedAt } as never, row.byMember),
    )
  })
}

/** Создать или править сон целиком. При правке проверяем пересечение со всеми
 *  прочими живыми снами — так правка не может «наложить» один сон на другой. */
async function saveSleep(
  input: { id?: string; startAt: string; endAt: string | null; kind: 'nap' | 'night' },
): Promise<string> {
  const errors = validateSleep(input)
  if (errors.length) fail(errors)

  return db.transaction('rw', db.sleeps, db.revisions, async () => {
    const nowMs = Date.now()
    await assertSleepIntegrity(input, input.id ?? null, nowMs)

    const byMember = memberIdSync()
    if (input.id) {
      const row = await findSleep(input.id)
      if (!row) throw new ValidationError('Сон не найден.')
      if (row.deletedAt !== null) throw new ValidationError('Сон удалён — сначала восстановите его.')
      const rev = row.rev + 1
      const updatedAt = nowIso()
      const after = { ...row, startAt: input.startAt, endAt: input.endAt, kind: input.kind, rev, updatedAt }
      await db.sleeps.put(after, row.id)
      await db.revisions.add(revisionRow('sleep', { ...after, id: input.id } as never, row.byMember))
      return input.id
    }

    const uid = uuidv4()
    const row: SleepRecord = {
      id: undefined,
      uid,
      startAt: input.startAt,
      endAt: input.endAt,
      kind: input.kind,
      byMember,
      rev: 1,
      updatedAt: nowIso(),
      deletedAt: null,
      tz: localTz(),
    }
    await db.sleeps.add(row)
    await db.revisions.add(revisionRow('sleep', { ...row, id: uid } as never, byMember))
    return uid
  })
}

/* ------------------------------------------------------- кормление, подгузник */

async function saveFeed(
  input: {
    id?: string
    at: string
    kind: FeedRow['kind']
    amountMl: number | null
    durationSec: number | null
    note: string
  },
): Promise<string> {
  const errors = validateFeed(input)
  if (errors.length) fail(errors)

  return db.transaction('rw', db.feeds, db.revisions, async () => {
    if (input.id) {
      const row = await db.feeds.get(input.id)
      if (!row) throw new ValidationError('Кормление не найдено.')
      if (row.deletedAt !== null) throw new ValidationError('Кормление удалено — сначала восстановите его.')
      const rev = row.rev + 1
      const updatedAt = nowIso()
      const after: FeedRow = {
        ...row,
        at: input.at,
        kind: input.kind,
        amountMl: input.amountMl,
        durationSec: input.durationSec,
        note: input.note,
        rev,
        updatedAt,
      }
      await db.feeds.put(after)
      await db.revisions.add(revisionRow('feed', after as never, row.byMember))
      return input.id
    }
    const id = uuidv4()
    const row: FeedRow = {
      id,
      at: input.at,
      kind: input.kind,
      amountMl: input.amountMl,
      durationSec: input.durationSec,
      note: input.note,
      byMember: memberIdSync(),
      rev: 1,
      updatedAt: nowIso(),
      deletedAt: null,
      tz: localTz(),
    }
    await db.feeds.add(row)
    await db.revisions.add(revisionRow('feed', row as never, row.byMember))
    return id
  })
}

async function saveDiaper(input: {
  id?: string
  at: string
  kind: DiaperRow['kind']
}): Promise<string> {
  const errors = validateDiaper(input)
  if (errors.length) fail(errors)

  return db.transaction('rw', db.diapers, db.revisions, async () => {
    if (input.id) {
      const row = await db.diapers.get(input.id)
      if (!row) throw new ValidationError('Подгузник не найден.')
      if (row.deletedAt !== null) throw new ValidationError('Подгузник удалён — сначала восстановите его.')
      const rev = row.rev + 1
      const updatedAt = nowIso()
      const after: DiaperRow = { ...row, at: input.at, kind: input.kind, rev, updatedAt }
      await db.diapers.put(after)
      await db.revisions.add(revisionRow('diaper', after as never, row.byMember))
      return input.id
    }
    const id = uuidv4()
    const row: DiaperRow = {
      id,
      at: input.at,
      kind: input.kind,
      byMember: memberIdSync(),
      rev: 1,
      updatedAt: nowIso(),
      deletedAt: null,
      tz: localTz(),
    }
    await db.diapers.add(row)
    await db.revisions.add(revisionRow('diaper', row as never, row.byMember))
    return id
  })
}

/* ----------------------------------------------------- удаление и отмена */

/** Мягкое удаление: строка остаётся в базе, у неё появляется `deletedAt`,
 *  аудит фиксирует состояние после удаления. Откат в UI — это `restoreEntry`. */
async function deleteEntry(type: EntryType, id: string): Promise<void> {
  await db.transaction('rw', db.sleeps, db.feeds, db.diapers, db.revisions, async () => {
    const deletedAt = nowIso()
    if (type === 'sleep') {
      const row = await findSleep(id)
      if (!row) throw new ValidationError('Сон не найден.')
      if (row.deletedAt !== null) return
      const rev = row.rev + 1
      const after = { ...row, deletedAt, rev, updatedAt: deletedAt }
      await db.sleeps.put(after, row.id)
      await db.revisions.add(revisionRow('sleep', { ...after, id } as never, row.byMember))
      return
    }
    if (type === 'feed') {
      const row = await db.feeds.get(id)
      if (!row) throw new ValidationError('Кормление не найдено.')
      if (row.deletedAt !== null) return
      const after: FeedRow = { ...row, deletedAt, rev: row.rev + 1, updatedAt: deletedAt }
      await db.feeds.put(after)
      await db.revisions.add(revisionRow('feed', after, row.byMember))
      return
    }
    const row = await db.diapers.get(id)
    if (!row) throw new ValidationError('Подгузник не найден.')
    if (row.deletedAt !== null) return
    const after: DiaperRow = { ...row, deletedAt, rev: row.rev + 1, updatedAt: deletedAt }
    await db.diapers.put(after)
    await db.revisions.add(revisionRow('diaper', after, row.byMember))
  })
}

async function restoreEntry(type: EntryType, id: string): Promise<void> {
  await db.transaction('rw', db.sleeps, db.feeds, db.diapers, db.revisions, async () => {
    const at = nowIso()
    if (type === 'sleep') {
      const row = await findSleep(id)
      if (!row) throw new ValidationError('Сон не найден.')
      if (row.deletedAt === null) return
      // Восстанавливать сон, который наложился на чужой или станет вторым идущим, нельзя.
      await assertSleepIntegrity({ startAt: row.startAt, endAt: row.endAt }, id, Date.now())
      const after = { ...row, deletedAt: null, rev: row.rev + 1, updatedAt: at }
      await db.sleeps.put(after, row.id)
      await db.revisions.add(revisionRow('sleep', { ...after, id } as never, row.byMember))
      return
    }
    if (type === 'feed') {
      const row = await db.feeds.get(id)
      if (!row) throw new ValidationError('Кормление не найдено.')
      if (row.deletedAt === null) return
      const after: FeedRow = { ...row, deletedAt: null, rev: row.rev + 1, updatedAt: at }
      await db.feeds.put(after)
      await db.revisions.add(revisionRow('feed', after, row.byMember))
      return
    }
    const row = await db.diapers.get(id)
    if (!row) throw new ValidationError('Подгузник не найден.')
    if (row.deletedAt === null) return
    const after: DiaperRow = { ...row, deletedAt: null, rev: row.rev + 1, updatedAt: at }
    await db.diapers.put(after)
    await db.revisions.add(revisionRow('diaper', after, row.byMember))
  })
}

return { loadSnapshot, saveSettings, startSleep, stopSleep, saveSleep, saveFeed, saveDiaper, deleteEntry, restoreEntry }
}
const repository = createRepository()
export const { loadSnapshot, saveSettings, startSleep, stopSleep, saveSleep, saveFeed, saveDiaper, deleteEntry, restoreEntry } = repository
