import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Dexie from 'dexie'
import { db } from '../lib/db.ts'
import { createDataStore } from './useData.ts'
import { saveFeed, saveSettings, startSleep, stopSleep } from '../lib/repository.ts'
import { DEFAULT_CHILD } from '@rezhim/core/model.ts'

async function wipeDb(): Promise<void> {
  db.close({ disableAutoOpen: false })
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase('rezhim')
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
    req.onblocked = () => reject(new Error('deleteDatabase blocked'))
  })
}

/** Дождаться, пока магазин сообщит об изменении (liveQuery сигналит асинхронно). */
function nextChange(store: ReturnType<typeof createDataStore>): Promise<void> {
  return new Promise((resolve) => {
    const off = store.subscribe(() => {
      off()
      resolve()
    })
  })
}

beforeEach(async () => {
  await wipeDb()
  await db.open()
})

afterEach(async () => {
  await db.close({ disableAutoOpen: false })
})

describe('useData (liveQuery)', () => {
  it('стартовое состояние — loading, затем снимок', async () => {
    const store = createDataStore()
    const off = store.subscribe(() => {})
    expect(store.getSnapshot().loading).toBe(true)
    await nextChange(store)
    const state = store.getSnapshot()
    expect(state.loading).toBe(false)
    expect(state.error).toBeNull()
    expect(state.snapshot).not.toBeNull()
    expect(state.snapshot!.child.birthAt).toBe('')
    off()
  })

  it('реактивен на запись репозитория', async () => {
    const store = createDataStore()
    const off = store.subscribe(() => {})
    await nextChange(store)
    expect(store.getSnapshot().snapshot!.sleeps).toHaveLength(0)

    const id = await startSleep('nap', '2026-12-05T09:00:00.000Z')
    await nextChange(store)
    const snap = store.getSnapshot().snapshot!
    expect(snap.sleeps).toHaveLength(1)
    expect(snap.sleeps[0]!.id).toBe(id)
    expect(snap.sleeps[0]!.endAt).toBeNull()

    await stopSleep(id, '2026-12-05T10:00:00.000Z')
    await nextChange(store)
    expect(store.getSnapshot().snapshot!.sleeps[0]!.endAt).toBe('2026-12-05T10:00:00.000Z')
    off()
  })

  it('реактивен на настройки ребёнка', async () => {
    const store = createDataStore()
    const off = store.subscribe(() => {})
    await nextChange(store)
    await saveSettings({ ...DEFAULT_CHILD, name: 'Мира', birthAt: '2026-10-01' })
    await nextChange(store)
    expect(store.getSnapshot().snapshot!.child.name).toBe('Мира')
    off()
  })

  it('реактивен на запись из другой вкладки (второе соединение Dexie)', async () => {
    const store = createDataStore()
    const off = store.subscribe(() => {})
    await nextChange(store)
    expect(store.getSnapshot().snapshot!.feeds).toHaveLength(0)

    // Другая вкладка = своё соединение с той же базой.
    const other = new Dexie('rezhim') as Dexie & { feeds: Dexie.Table<Record<string, unknown>, string> }
    other.version(2).stores({
      sleeps: '++id, &uid, startAt, endAt, kind, deletedAt',
      settings: 'key',
      feeds: 'id, at, kind, deletedAt',
      diapers: 'id, at, kind, deletedAt',
      revisions: '++seq, entity, entityId, at',
      norms: 'id',
    })
    await other.open()
    await other.feeds.add({
      id: '11111111-1111-4111-8111-111111111111',
      at: '2026-12-05T09:00:00.000Z',
      kind: 'bottle',
      amountMl: 100,
      durationSec: null,
      note: '',
      byMember: '22222222-2222-4222-8222-222222222222',
      rev: 1,
      updatedAt: new Date().toISOString(),
      deletedAt: null,
      tz: 'UTC',
    })
    await nextChange(store)
    const snap = store.getSnapshot().snapshot!
    expect(snap.feeds).toHaveLength(1)
    expect(snap.feeds[0]!.byMember).toBe('22222222-2222-4222-8222-222222222222')
    await other.close()
    off()
  })

  it('мягкое удаление исчезает из снимка', async () => {
    const id = await saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'bottle', amountMl: 100, durationSec: null, note: '' })
    const store = createDataStore()
    const off = store.subscribe(() => {})
    await nextChange(store)
    expect(store.getSnapshot().snapshot!.feeds).toHaveLength(1)

    const { deleteEntry } = await import('../lib/repository.ts')
    await deleteEntry('feed', id)
    await nextChange(store)
    expect(store.getSnapshot().snapshot!.feeds).toHaveLength(0)
    off()
  })

  it('refresh() отдаёт свежий снимок сразу после записи', async () => {
    const store = createDataStore()
    const off = store.subscribe(() => {})
    await nextChange(store)
    await saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'solid', amountMl: null, durationSec: null, note: 'каша' })
    await store.refresh()
    expect(store.getSnapshot().snapshot!.feeds).toHaveLength(1)
    off()
  })

  it('после отписки новые записи не приводят к выбросам, повторная подписка работает', async () => {
    const store = createDataStore()
    const off = store.subscribe(() => {})
    await nextChange(store)
    off()
    const seen = store.getSnapshot()
    await saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'bottle', amountMl: 50, durationSec: null, note: '' })
    await new Promise((r) => setTimeout(r, 30))
    expect(store.getSnapshot()).toBe(seen)

    const off2 = store.subscribe(() => {})
    await nextChange(store)
    expect(store.getSnapshot().snapshot!.feeds).toHaveLength(1)
    off2()
  })
})
