import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Dexie from 'dexie'
import {
  LEGACY_BIRTH_KEY,
  LEGACY_EDD_KEY,
  SETTINGS_CHILD_KEY,
  SETTINGS_MEMBER_KEY,
  currentMemberId,
  db,
  ensureNorms,
  readChild,
  readChildSettings,
  saveChild,
  writeChildSettings,
} from './db.ts'
import { saveSettings } from './repository.ts'
import { DEFAULT_CHILD, uuidv4, type ChildSettings } from '@rezhim/core/model.ts'

/** Открыть базу «rezhim» в формате v1 (то, что осталось у пользователя
 *  от прошлой сборки) и заполнить её данными. */
async function seedV1(rows: { startAt: string; endAt: string | null; kind: 'nap' | 'night' }[], settings: Record<string, string>) {
  const legacy = new Dexie('rezhim')
  legacy.version(1).stores({ sleeps: '++id, startAt', settings: 'key' })
  await legacy.open()
  if (rows.length) await legacy.table('sleeps').bulkAdd(rows)
  for (const [key, value] of Object.entries(settings)) await legacy.table('settings').put({ key, value })
  await legacy.close()
}

/** Удалить базу «из-под» приложения, чтобы следующий `seedV1` создал её
 *  в формате v1, а первый запрос к `db` реально прогнал миграцию.
 *  `disableAutoOpen: false` важно: иначе Dexie запоминает закрытую базу и
 *  отказывается открываться снова. */
async function wipeDb(): Promise<void> {
  db.close({ disableAutoOpen: false })
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase('rezhim')
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
    req.onblocked = () => reject(new Error('deleteDatabase blocked'))
  })
}

beforeEach(async () => {
  await wipeDb()
})

describe('миграция v1 → v2', () => {
  it('сохраняет числовые строки сна и дописывает им метаданные', async () => {
    const v1Rows = [
      { startAt: '2026-12-01T03:00:00.000Z', endAt: '2026-12-01T06:30:00.000Z', kind: 'night' as const },
      { startAt: '2026-12-01T10:00:00.000Z', endAt: '2026-12-01T11:00:00.000Z', kind: 'nap' as const },
      { startAt: '2026-12-02T02:00:00.000Z', endAt: null, kind: 'nap' as const },
    ]
    await seedV1(v1Rows, { [LEGACY_BIRTH_KEY]: '2026-10-01', [LEGACY_EDD_KEY]: '2026-10-08' })

    // Первый запрос к приложению поднимает базу до v2 и гонит миграцию.
    const rows = await db.sleeps.orderBy('startAt').toArray()
    expect(rows).toHaveLength(3)
    // прежние значения и прежние числовые id не изменились
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3])
    expect(rows[0]).toMatchObject({
      startAt: '2026-12-01T03:00:00.000Z',
      endAt: '2026-12-01T06:30:00.000Z',
      kind: 'night',
    })
    for (const r of rows) {
      expect(r.uid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
      expect(r.rev).toBe(1)
      expect(r.deletedAt).toBeNull()
      expect(r.byMember).toMatch(/^[0-9a-f-]{36}$/)
      expect(typeof r.tz).toBe('string')
      expect(Number.isNaN(Date.parse(r.updatedAt))).toBe(false)
    }
    expect(new Set(rows.map((r) => r.uid)).size).toBe(3)
  })

  it('пишет аудит миграции и не теряет старые ключи настроек', async () => {
    await seedV1(
      [{ startAt: '2026-12-01T03:00:00.000Z', endAt: null, kind: 'nap' }],
      { [LEGACY_BIRTH_KEY]: '2026-10-01', [LEGACY_EDD_KEY]: '' },
    )
    const rows = await db.sleeps.toArray()
    const revs = await db.revisions.toArray()
    expect(revs).toHaveLength(1)
    expect(revs[0]).toMatchObject({ entity: 'sleep', entityId: rows[0]!.uid, rev: 1 })
    expect(revs[0]!.after).toMatchObject({ id: rows[0]!.uid, kind: 'nap', startAt: '2026-12-01T03:00:00.000Z' })

    // прежние ключи на месте
    expect((await db.settings.get(LEGACY_BIRTH_KEY))?.value).toBe('2026-10-01')
    expect((await db.settings.get(LEGACY_EDD_KEY))?.value).toBe('')
    // и новый — собранный из прежних, без выдуманных значений
    const child = await readChildSettings()
    expect(child.birthAt).toBe('2026-10-01')
    expect(child.edd).toBeNull()
    expect(child.name).toBe('')
  })

  it('пустая база v1 без ребёнка не порождает данных', async () => {
    await seedV1([], {})
    await db.sleeps.toArray()
    const child = await readChildSettings()
    expect(child.birthAt).toBe('')
    expect(child.edd).toBeNull()
    expect(await db.revisions.count()).toBe(0)
  })

  it('прежний API readChild/saveChild продолжает работать поверх v2', async () => {
    await seedV1([], { [LEGACY_BIRTH_KEY]: '2026-09-15', [LEGACY_EDD_KEY]: '2026-10-02' })
    expect(await readChild()).toEqual({ birthAt: '2026-09-15', edd: '2026-10-02' })
    await saveChild('2026-09-16', null)
    expect(await readChild()).toEqual({ birthAt: '2026-09-16', edd: null })
    expect((await readChildSettings()).birthAt).toBe('2026-09-16')
  })

  it('старая запись из UI получает метаданные через хук', async () => {
    await db.open()
    const id = (await db.sleeps.add({ startAt: '2026-12-03T01:00:00.000Z', endAt: null, kind: 'nap' } as never)) as number
    const row = await db.sleeps.get(id)
    expect(row!.uid).toMatch(/^[0-9a-f-]{36}$/)
    expect(row!.rev).toBe(1)
    expect(row!.deletedAt).toBeNull()
    // прежний код делает update без rev — хук поднимает rev
    await db.sleeps.update(id, { endAt: '2026-12-03T02:00:00.000Z' })
    const after = await db.sleeps.get(id)
    expect(after!.rev).toBe(2)
    expect(after!.uid).toBe(row!.uid)
  })

  it('сидирует нормы движка в таблицу norms', async () => {
    await seedV1([], {})
    await db.sleeps.toArray()
    const meta = await db.norms.get('meta')
    expect(meta?.data).toMatchObject({ version: 1, minutesPerDay: 1440 })
    const bands = await db.norms.where('id').startsWith('band:').toArray()
    expect(bands.length).toBeGreaterThan(10)
    await ensureNorms()
    expect(await db.norms.count()).toBe(bands.length + 1)
  })

  it('id автора стабилен между вызовами и лежит в настройках', async () => {
    await db.open()
    const a = await db.settings.get(SETTINGS_MEMBER_KEY)
    void a
    const first = (await db.sleeps.add({ startAt: '2026-12-03T01:00:00.000Z', endAt: null, kind: 'nap' } as never)) as number
    const second = (await db.sleeps.add({ startAt: '2026-12-03T05:00:00.000Z', endAt: null, kind: 'nap' } as never)) as number
    const r1 = await db.sleeps.get(first)
    const r2 = await db.sleeps.get(second)
    expect(r1!.byMember).toBe(r2!.byMember)
  })
})

describe('D1: четыре ключа настроек различны и совместимы с v1', () => {
  it('константы — это ровно прежние литеральные ключи, и они разные', () => {
    // Тестируются литералы, а не константы: иначе переименование значения
    // константы прошло бы незамеченным и старые базы «потеряли» даты.
    expect(SETTINGS_CHILD_KEY).toBe('child')
    expect(SETTINGS_MEMBER_KEY).toBe('member')
    expect(LEGACY_BIRTH_KEY).toBe('birthAt')
    expect(LEGACY_EDD_KEY).toBe('edd')
    expect(new Set([SETTINGS_CHILD_KEY, SETTINGS_MEMBER_KEY, LEGACY_BIRTH_KEY, LEGACY_EDD_KEY]).size).toBe(4)
  })

  it('миграция базы v1 с литеральными birthAt/edd не меняет ни одного значения', async () => {
    await seedV1([], { birthAt: '2026-10-01', edd: '2026-10-08' })
    await db.sleeps.toArray() // открываем базу → идёт миграция v1 → v2

    // старые строки лежат ровно там, где лежали, с теми же значениями
    expect((await db.settings.get('birthAt'))?.value).toBe('2026-10-01')
    expect((await db.settings.get('edd'))?.value).toBe('2026-10-08')
    // прежний API читает даты, а не JSON ребёнка
    expect(await readChild()).toEqual({ birthAt: '2026-10-01', edd: '2026-10-08' })
    // новый API видит те же даты
    const child = await readChildSettings()
    expect(child.birthAt).toBe('2026-10-01')
    expect(child.edd).toBe('2026-10-08')
    expect(child.name).toBe('')
    // строка ребёнка — отдельная строка, а не псевдоним даты
    const childRow = await db.settings.get('child')
    expect(childRow).toBeDefined()
    expect(JSON.parse(childRow!.value)).toMatchObject({ birthAt: '2026-10-01', edd: '2026-10-08' })
    // ключи child/member/birthAt/edd не слипаются в один (плюс служебные метки)
    expect((await db.settings.toCollection().primaryKeys()).sort()).toEqual(
      expect.arrayContaining(['birthAt', 'child', 'edd', 'member']),
    )
  })

  it('миграция не перезаписывает уже существующую строку child', async () => {
    const stored: ChildSettings = { ...DEFAULT_CHILD, name: 'Мира', birthAt: '2026-09-01', edd: '2026-09-20' }
    await seedV1([], { birthAt: '2026-09-01', edd: '2026-09-20', child: JSON.stringify(stored) })
    await db.sleeps.toArray()
    expect((await db.settings.get('child'))?.value).toBe(JSON.stringify(stored))
    expect(await readChildSettings()).toEqual(stored)
    expect((await db.settings.get('birthAt'))?.value).toBe('2026-09-01')
  })

  it('записи child / member / birthAt / edd не перетирают друг друга', async () => {
    await db.open()
    await saveSettings({ ...DEFAULT_CHILD, name: 'Мира', birthAt: '2026-10-01T08:00:00.000Z', edd: '2026-10-08T00:00:00.000Z' })
    const member = await currentMemberId()

    // старый API меняет только даты — имя и member на месте
    await saveChild('2026-09-16', null)
    expect(await readChild()).toEqual({ birthAt: '2026-09-16', edd: null })
    expect(await readChildSettings()).toMatchObject({ name: 'Мира', birthAt: '2026-09-16', edd: null })
    expect((await db.settings.get('member'))?.value).toBe(member)

    // новый API меняет ребёнка целиком — legacy-ключи следуют за ним, member не тронут
    await writeChildSettings({ ...DEFAULT_CHILD, name: 'Лев', birthAt: '2026-08-01T08:00:00.000Z', edd: '2026-08-10T00:00:00.000Z' })
    expect(await readChild()).toEqual({ birthAt: '2026-08-01T08:00:00.000Z', edd: '2026-08-10T00:00:00.000Z' })
    expect(await readChildSettings()).toMatchObject({ name: 'Лев' })
    expect((await db.settings.get('member'))?.value).toBe(member)

    // повторный вызов id автора не меняет ни ребёнка, ни даты
    expect(await currentMemberId()).toBe(member)
    expect(await readChildSettings()).toMatchObject({ name: 'Лев', birthAt: '2026-08-01T08:00:00.000Z' })
    expect(await readChild()).toEqual({ birthAt: '2026-08-01T08:00:00.000Z', edd: '2026-08-10T00:00:00.000Z' })
    expect((await db.settings.toCollection().primaryKeys()).sort()).toEqual(
      expect.arrayContaining(['birthAt', 'child', 'edd', 'member']),
    )
  })

  it('id автора стабилен и переживает перезапуск модуля', async () => {
    db.close({ disableAutoOpen: false })
    const first = currentMemberId()
    const id = await first
    expect(id).toMatch(/^[0-9a-f-]{36}$/i)
    expect((await db.settings.get('member'))?.value).toBe(id)
    // localStorage — источник истины: при чистой базе id тот же
    await wipeDb()
    expect(await currentMemberId()).toBe(id)
  })
})

describe('D3: хуки creating не портят переданные метаданные', () => {
  const stamp = '2026-01-01T00:00:00.000Z'
  const by = '22222222-2222-4222-8222-222222222222'

  it('bulkAdd/bulkPut сохраняют updatedAt, rev, byMember, tz и tombstone', async () => {
    await db.open()
    const feedId = uuidv4()
    await db.feeds.bulkAdd([
      {
        id: feedId,
        at: '2026-12-01T10:00:00.000Z',
        kind: 'bottle',
        amountMl: 100,
        durationSec: null,
        note: '',
        byMember: by,
        rev: 7,
        updatedAt: stamp,
        deletedAt: null,
        tz: 'Asia/Jerusalem',
      },
    ])
    expect(await db.feeds.get(feedId)).toMatchObject({ byMember: by, rev: 7, updatedAt: stamp, tz: 'Asia/Jerusalem' })

    const sleepUid = uuidv4()
    await db.sleeps.bulkAdd([
      { uid: sleepUid, startAt: '2026-12-01T03:00:00.000Z', endAt: null, kind: 'nap', byMember: by, rev: 3, updatedAt: stamp, deletedAt: null, tz: 'Asia/Jerusalem' },
    ])
    const sleep = await db.sleeps.where('uid').equals(sleepUid).first()
    expect(sleep).toMatchObject({ byMember: by, rev: 3, updatedAt: stamp, tz: 'Asia/Jerusalem', deletedAt: null })

    const diaperId = uuidv4()
    await db.diapers.bulkPut([
      {
        id: diaperId,
        at: '2026-12-01T11:00:00.000Z',
        kind: 'wet',
        byMember: by,
        rev: 2,
        updatedAt: stamp,
        deletedAt: stamp,
        tz: 'Asia/Jerusalem',
      },
    ])
    expect(await db.diapers.get(diaperId)).toMatchObject({ rev: 2, updatedAt: stamp, deletedAt: stamp })
  })

  it('строка без метаданных всё ещё получает их от хука', async () => {
    await db.open()
    const id = uuidv4()
    await db.feeds.bulkAdd([{ id, at: '2026-12-01T10:00:00.000Z', kind: 'solid', amountMl: null, durationSec: null, note: '' } as never])
    const row = await db.feeds.get(id)
    expect(row).toMatchObject({ rev: 1, deletedAt: null })
    expect(row!.updatedAt).not.toBe(stamp)
    expect(row!.byMember).toMatch(/^[0-9a-f-]{36}$/i)
    expect(row!.tz).toBeTruthy()
  })
})

describe('свежая установка (без v1)', () => {
  it('сидирует нормы и строку автора при создании базы', async () => {
    await db.open()
    const bands = await db.norms.where('id').startsWith('band:').toArray()
    expect(bands.length).toBeGreaterThan(10)
    expect((await db.norms.get('meta'))?.data).toMatchObject({ minutesPerDay: 1440 })
    const member = await db.settings.get('member')
    expect(member?.value).toMatch(/^[0-9a-f-]{36}$/i)
  })
})

describe('id автора в localStorage', () => {
  const id = '11111111-1111-4111-8111-111111111111'

  function shim(store: Map<string, string>): void {
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    })
  }

  it('id, записанный промежуточной сборкой под ключом «***», подхватывается и переносится', async () => {
    const store = new Map<string, string>([['***', id]])
    shim(store)
    vi.resetModules()
    const fresh = await import('./db.ts')
    expect(fresh.memberIdSync()).toBe(id)
    expect(store.get('rezhim.memberId')).toBe(id)
    vi.unstubAllGlobals()
  })

  it('новый id пишется под нормальным ключом и читается обратно', async () => {
    const store = new Map<string, string>()
    shim(store)
    vi.resetModules()
    const fresh = await import('./db.ts')
    const minted = fresh.memberIdSync()
    expect(minted).toMatch(/^[0-9a-f-]{36}$/i)
    expect([...store.keys()]).toEqual(['rezhim.memberId'])
    vi.resetModules()
    shim(store)
    const again = await import('./db.ts')
    expect(again.memberIdSync()).toBe(minted)
    vi.unstubAllGlobals()
  })
})
