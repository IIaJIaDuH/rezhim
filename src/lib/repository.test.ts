import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { createRepository } from './repository.ts'
import { db } from './db.ts'
import {
  ValidationError,
  deleteEntry,
  loadSnapshot,
  restoreEntry,
  saveDiaper,
  saveFeed,
  saveSettings,
  saveSleep,
  startSleep,
  stopSleep,
} from './repository.ts'
import {
  FUTURE_TOLERANCE_MS,
  DEFAULT_CHILD,
  isIso,
  isIsoDateTime,
  isoKind,
  normalizeChild,
  type ChildSettings,
} from '@rezhim/core/model.ts'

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
  await db.open()
})

const child = (over: Partial<ChildSettings> = {}): ChildSettings => ({ ...DEFAULT_CHILD, ...over })

/** Отдельная in-memory база: тест не зависит от singleton и порядка запуска. */
async function freshDb() {
  const { RezhimDb } = await import('./db.ts')
  const instance = new RezhimDb(`test-${Math.random().toString(36).slice(2)}`)
  await instance.open()
  return instance
}

/** ISO на «минуту суток» от сегодняшней полуночи (локально). */
const iso = (minutes: number): string => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return new Date(d.getTime() + minutes * 60_000).toISOString()
}

describe('настройки', () => {
  it('пустой ребёнок в начале — пустой, ничего не выдумано', async () => {
    const snap = await loadSnapshot()
    expect(snap.child.birthAt).toBe('')
    expect(snap.child.edd).toBeNull()
    expect(snap.child.name).toBe('')
    expect(snap.sleeps).toEqual([])
    expect(snap.feeds).toEqual([])
    expect(snap.diapers).toEqual([])
  })

  it('сохраняет и читает настройки, синхронизируя прежние ключи', async () => {
    await saveSettings(child({ name: 'Мира', birthAt: '2026-10-01T08:00:00.000Z', edd: '2026-10-08T00:00:00.000Z' }))
    const snap = await loadSnapshot()
    expect(snap.child.name).toBe('Мира')
    expect((await db.settings.get('birthAt'))?.value).toBe('2026-10-01T08:00:00.000Z')
    expect((await db.settings.get('edd'))?.value).toBe('2026-10-08T00:00:00.000Z')
  })

  it('ПДР обязательна при сроке < 37 недель', async () => {
    await expect(saveSettings(child({ birthAt: '2026-10-01', gestationWeeks: 33 }))).rejects.toThrow(ValidationError)
    await expect(
      saveSettings(child({ birthAt: '2026-10-01', gestationWeeks: 33, edd: '2026-11-05' })),
    ).resolves.toBeUndefined()
    await expect(saveSettings(child({ birthAt: '2026-10-01', gestationWeeks: 40 }))).resolves.toBeUndefined()
  })
})

describe('сон', () => {
  it('старт/стоп дают UUID и закрытый сон', async () => {
    const id = await startSleep('nap', '2026-12-05T09:00:00.000Z')
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    await stopSleep(id, '2026-12-05T10:00:00.000Z')
    const snap = await loadSnapshot()
    expect(snap.sleeps[0]).toMatchObject({ id, startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' })
  })

  it('второй старт при идущем сне невозможен', async () => {
    await startSleep('nap', '2026-12-05T09:00:00.000Z')
    await expect(startSleep('nap', '2026-12-05T09:30:00.000Z')).rejects.toThrow(ValidationError)
    const snap = await loadSnapshot()
    expect(snap.sleeps).toHaveLength(1)
  })

  it('гонка двух вкладок: ровно один сон', async () => {
    const results = await Promise.allSettled([
      startSleep('nap', '2026-12-05T09:00:00.000Z'),
      startSleep('nap', '2026-12-05T09:00:00.000Z'),
      startSleep('night', '2026-12-05T09:05:00.000Z'),
    ])
    const ok = results.filter((r) => r.status === 'fulfilled')
    expect(ok).toHaveLength(1)
    const snap = await loadSnapshot()
    expect(snap.sleeps).toHaveLength(1)
  })

  it('saveSleep не даёт пересечь сны, но стык разрешает', async () => {
    await saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' })
    await expect(
      saveSleep({ startAt: '2026-12-05T09:30:00.000Z', endAt: '2026-12-05T11:00:00.000Z', kind: 'nap' }),
    ).rejects.toThrow(ValidationError)
    await expect(
      saveSleep({ startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T11:00:00.000Z', kind: 'nap' }),
    ).resolves.toBeTruthy()
    expect((await loadSnapshot()).sleeps).toHaveLength(2)
  })

  it('правка сна проверяется на пересечение с остальными', async () => {
    const a = await saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' })
    await saveSleep({ startAt: '2026-12-05T12:00:00.000Z', endAt: '2026-12-05T13:00:00.000Z', kind: 'nap' })
    await expect(
      saveSleep({ id: a, startAt: '2026-12-05T12:30:00.000Z', endAt: '2026-12-05T14:00:00.000Z', kind: 'nap' }),
    ).rejects.toThrow(ValidationError)
    // правка конца сна на 20 минут проходит
    await expect(
      saveSleep({ id: a, startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:20:00.000Z', kind: 'nap' }),
    ).resolves.toBe(a)
  })

  it('конец раньше начала отклоняется', async () => {
    await expect(
      saveSleep({ startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T09:00:00.000Z', kind: 'nap' }),
    ).rejects.toThrow(ValidationError)
  })

  it('stopSleep повторный — ошибка, а не порча данных', async () => {
    const id = await startSleep('nap', '2026-12-05T09:00:00.000Z')
    await stopSleep(id, '2026-12-05T10:00:00.000Z')
    await expect(stopSleep(id, '2026-12-05T11:00:00.000Z')).rejects.toThrow(ValidationError)
    expect((await loadSnapshot()).sleeps[0]!.endAt).toBe('2026-12-05T10:00:00.000Z')
  })
})

describe('кормление и подгузник', () => {
  it('кормление внутрь сна — норма, не конфликт', async () => {
    await saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' })
    const id = await saveFeed({ at: '2026-12-05T09:20:00.000Z', kind: 'breast_l', amountMl: null, durationSec: 600, note: '' })
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    const snap = await loadSnapshot()
    expect(snap.feeds).toHaveLength(1)
  })

  it('объём и длительность вне диапазона отклоняются', async () => {
    await expect(saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'bottle', amountMl: -5, durationSec: null, note: '' })).rejects.toThrow(ValidationError)
    await expect(saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'bottle', amountMl: 9999, durationSec: null, note: '' })).rejects.toThrow(ValidationError)
    await expect(saveFeed({ at: 'не дата', kind: 'bottle', amountMl: 100, durationSec: null, note: '' })).rejects.toThrow(ValidationError)
    expect((await loadSnapshot()).feeds).toHaveLength(0)
  })

  it('правка кормления поднимает rev и не создаёт дубль', async () => {
    const id = await saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'bottle', amountMl: 100, durationSec: null, note: '' })
    await saveFeed({ id, at: '2026-12-05T09:10:00.000Z', kind: 'bottle', amountMl: 120, durationSec: null, note: 'доел' })
    const snap = await loadSnapshot()
    expect(snap.feeds).toHaveLength(1)
    expect(snap.feeds[0]).toMatchObject({ id, amountMl: 120, note: 'доел', rev: 2 })
  })

  it('подгузник: создание и правка', async () => {
    const id = await saveDiaper({ at: '2026-12-05T09:00:00.000Z', kind: 'wet' })
    await saveDiaper({ id, at: '2026-12-05T09:00:00.000Z', kind: 'mixed' })
    const snap = await loadSnapshot()
    expect(snap.diapers[0]).toMatchObject({ id, kind: 'mixed', rev: 2 })
  })
})

describe('мягкое удаление и восстановление', () => {
  it('удаление оставляет строку и аудит, восстановление возвращает её', async () => {
    const id = await saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'bottle', amountMl: 100, durationSec: null, note: '' })
    await deleteEntry('feed', id)
    expect((await loadSnapshot()).feeds).toHaveLength(0)
    const raw = await db.feeds.get(id)
    expect(raw).toBeDefined()
    expect(raw!.deletedAt).not.toBeNull()
    expect(raw!.rev).toBe(2)

    await restoreEntry('feed', id)
    const snap = await loadSnapshot()
    expect(snap.feeds).toHaveLength(1)
    expect(snap.feeds[0]!.rev).toBe(3)
    const revs = await db.revisions.where('entityId').equals(id).toArray()
    expect(revs.map((r) => r.rev)).toEqual([1, 2, 3])
  })

  it('удалённый сон не участвует в проверке пересечения', async () => {
    const a = await saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' })
    await deleteEntry('sleep', a)
    await expect(saveSleep({ startAt: '2026-12-05T09:30:00.000Z', endAt: '2026-12-05T11:00:00.000Z', kind: 'nap' })).resolves.toBeTruthy()
    // но восстановить его поверх нового нельзя
    await expect(restoreEntry('sleep', a)).rejects.toThrow(ValidationError)
  })

  it('undo-путь: удалить и восстановить сон можно', async () => {
    const a = await saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' })
    await deleteEntry('sleep', a)
    await restoreEntry('sleep', a)
    const snap = await loadSnapshot()
    expect(snap.sleeps).toHaveLength(1)
    expect(snap.sleeps[0]!.id).toBe(a)
  })
})

describe('аудит ревизий', () => {
  it('каждое изменение сна — своя строка аудита с полным состоянием', async () => {
    const id = await startSleep('nap', '2026-12-05T09:00:00.000Z')
    await stopSleep(id, '2026-12-05T10:00:00.000Z')
    await saveSleep({ id, startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:20:00.000Z', kind: 'nap' })
    const revs = await db.revisions.where('entityId').equals(id).toArray()
    expect(revs.map((r) => r.rev)).toEqual([1, 2, 3])
    expect(revs[2]!.after).toMatchObject({ endAt: '2026-12-05T10:20:00.000Z', kind: 'nap' })
    expect(revs.every((r) => r.entity === 'sleep')).toBe(true)
  })

  it('аудит append-only: старые строки не меняются', async () => {
    const id = await saveDiaper({ at: '2026-12-05T09:00:00.000Z', kind: 'wet' })
    const first = (await db.revisions.where('entityId').equals(id).toArray())[0]!
    const snapshotOfFirst = JSON.stringify(first)
    await saveDiaper({ id, at: '2026-12-05T09:00:00.000Z', kind: 'dirty' })
    const again = await db.revisions.get(first.seq!)
    expect(JSON.stringify(again)).toBe(snapshotOfFirst)
  })
})

/* ------------------------------------------- D2: строгие даты и границы */

describe('D2: реальные даты', () => {
  it('isoKind проверяет календарь, а не Date.parse', () => {
    expect(Date.parse('2026-02-31')).not.toBeNaN() // сам дефект: «красивая» дата прокручивается на 3 марта
    expect(isoKind('2026-02-28')).toBe('date')
    expect(isoKind('2026-02-29')).toBeNull()
    expect(isoKind('2026-02-31')).toBeNull()
    expect(isoKind('2026-04-31')).toBeNull()
    expect(isoKind('2026-13-01')).toBeNull()
    expect(isoKind('2026-00-10')).toBeNull()
    expect(isoKind('2026-12-00')).toBeNull()
    expect(isoKind('1900-02-29')).toBeNull() // 1900 не високосный
    expect(isoKind('2024-02-29')).toBe('date') // 2024 високосный
    expect(isoKind('2000-02-29')).toBe('date') // 2000 високосный
    expect(isoKind('2026-12-05T10:00:00.000Z')).toBe('datetime')
    expect(isoKind('2026-12-05T10:00:00Z')).toBe('datetime')
    expect(isoKind('2026-12-05T10:00Z')).toBe('datetime')
    expect(isoKind('2026-12-05T10:00:00+03:00')).toBe('datetime')
    expect(isoKind('2026-12-05T10:00:00.5-05:30')).toBe('datetime')
    expect(isoKind('2026-12-05T24:00:00Z')).toBeNull()
    expect(isoKind('2026-12-05T10:60:00Z')).toBeNull()
    expect(isoKind('2026-12-05T10:00:60Z')).toBeNull()
    expect(isoKind('2026-12-05T10:00:00+25:00')).toBeNull()
    expect(isoKind('2026-12-05T10:00')).toBeNull() // без зоны: неоднозначно между поясами
    expect(isoKind('Dec 5, 2026')).toBeNull()
    expect(isoKind('2026')).toBeNull()
    expect(isoKind('12/05/2026')).toBeNull()
    expect(isoKind(' 2026-12-05')).toBeNull()
    expect(isoKind('')).toBeNull()
    expect(isoKind(null)).toBeNull()
    expect(isoKind(20261205)).toBeNull()
    expect(isIso('2026-12-05')).toBe(true)
    expect(isIso('2026-02-31')).toBe(false)
    expect(isIsoDateTime('2026-12-05')).toBe(false)
    expect(isIsoDateTime('2026-12-05T10:00:00Z')).toBe(true)
  })
})

describe('D2: настройки ребёнка', () => {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const dayOf = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

  it('будущая дата, невозможный день, NaN, дроби и чужие enum отвергаются', async () => {
    const at = { birthAt: '2026-10-01' }
    await expect(saveSettings(child({ birthAt: '2099-01-01' }))).rejects.toThrow(/в будущем/)
    await expect(saveSettings(child({ birthAt: dayOf(new Date(Date.now() + 3 * 86_400_000)) }))).rejects.toThrow(/в будущем/)
    await expect(saveSettings(child({ birthAt: '2026-02-31' }))).rejects.toThrow(/birthAt/)
    await expect(saveSettings(child({ birthAt: 'вчера' }))).rejects.toThrow(/birthAt/)
    await expect(saveSettings(child({ birthAt: '2026-10-01', edd: '2026-02-30' }))).rejects.toThrow(/edd/)
    await expect(saveSettings(child({ ...at, gestationWeeks: NaN }))).rejects.toThrow(/gestationWeeks/)
    await expect(saveSettings(child({ ...at, gestationWeeks: 19 }))).rejects.toThrow(/gestationWeeks/)
    await expect(saveSettings(child({ ...at, gestationWeeks: 46 }))).rejects.toThrow(/gestationWeeks/)
    await expect(saveSettings(child({ ...at, gestationWeeks: 32.5 }))).rejects.toThrow(/gestationWeeks/)
    await expect(saveSettings(child({ ...at, manualWindowMin: NaN }))).rejects.toThrow(/manualWindowMin/)
    await expect(saveSettings(child({ ...at, manualWindowMin: Infinity }))).rejects.toThrow(/manualWindowMin/)
    await expect(saveSettings(child({ ...at, manualWindowMin: 97 }))).rejects.toThrow(/manualWindowMin/)
    await expect(saveSettings(child({ ...at, manualWindowMin: 0 }))).rejects.toThrow(/manualWindowMin/)
    await expect(saveSettings(child({ ...at, manualWindowMin: 605 }))).rejects.toThrow(/manualWindowMin/)
    await expect(saveSettings(child({ ...at, manualWindowMin: 95.5 }))).rejects.toThrow(/manualWindowMin/)
    await expect(saveSettings(child({ ...at, theme: 'neon' as never }))).rejects.toThrow(/theme/)
    await expect(saveSettings(child({ ...at, sex: 'x' as never }))).rejects.toThrow(/sex/)
    await expect(saveSettings(child({ ...at, softMode: 'да' as never }))).rejects.toThrow(/softMode/)
    await expect(saveSettings(child({ ...at, regressionEnabled: 1 as never }))).rejects.toThrow(/regressionEnabled/)
    await expect(saveSettings(child({ ...at, riseTime: '7:00' }))).rejects.toThrow(/riseTime/)
    await expect(saveSettings(child({ ...at, bedtime: '24:00' }))).rejects.toThrow(/bedtime/)
    await expect(saveSettings(child({ ...at, quietEnd: '07:60' }))).rejects.toThrow(/quietEnd/)
    await expect(saveSettings(child({ ...at, name: 5 as never }))).rejects.toThrow(/name/)
    await expect(saveSettings(child({ ...at, name: 'x'.repeat(121) }))).rejects.toThrow(/name/)
    await expect(
      saveSettings(child({ ...at, notifications: { early: true, settle: true, late: true, wake: 'нет' as never } })),
    ).rejects.toThrow(/wake/)
    await expect(
      saveSettings(child({ ...at, notifications: { early: true, settle: true, late: true, wake: false, sms: true } as never })),
    ).rejects.toThrow(/неизвестный флаг/)
    await expect(saveSettings(child({ ...at, notifications: null as never }))).rejects.toThrow(/notifications/)
    await expect(saveSettings(child({ ...at, bedtime: '06:00' }))).rejects.toThrow(/позже подъёма/)
    await expect(saveSettings(child({ ...at, bedtime: '07:00' }))).rejects.toThrow(/позже подъёма/)
    // ни одна из попыток ничего не записала
    const snap = await loadSnapshot()
    expect(snap.child).toEqual(normalizeChild({}))
    expect(await db.settings.count()).toBe(1) // только строка автора
  })

  it('сегодня как дата родов, високосный день и окно, кратное 5, проходят', async () => {
    await expect(saveSettings(child({ birthAt: dayOf(new Date()) }))).resolves.toBeUndefined()
    // экран настроек кодирует день как местный полдень: утром «сегодня» метка впереди «сейчас»
    await expect(saveSettings(child({ birthAt: new Date().toISOString() }))).resolves.toBeUndefined()
    await expect(saveSettings(child({ birthAt: '2024-02-29' }))).resolves.toBeUndefined()
    await expect(saveSettings(child({ birthAt: '2026-10-01', manualWindowMin: 95 }))).resolves.toBeUndefined()
    await expect(saveSettings(child({ birthAt: '2026-10-01', manualWindowMin: 600, gestationWeeks: 20, edd: '2026-10-08' }))).resolves.toBeUndefined()
    await expect(saveSettings(child({ birthAt: '2026-10-01', manualWindowMin: 5, gestationWeeks: 45 }))).resolves.toBeUndefined()
    await expect(saveSettings(child({ birthAt: '2026-10-01', manualWindowMin: null }))).resolves.toBeUndefined()
    // пустой ребёнок — законное начальное состояние
    await expect(saveSettings(child({ birthAt: '' }))).resolves.toBeUndefined()
    expect((await loadSnapshot()).child.birthAt).toBe('')
  })

  it('ПДР может быть в будущем (недоношенный), но обязательна при сроке < 37', async () => {
    const futureEdd = dayOf(new Date(Date.now() + 30 * 86_400_000))
    await expect(saveSettings(child({ birthAt: dayOf(new Date()), gestationWeeks: 32, edd: futureEdd }))).resolves.toBeUndefined()
    await expect(saveSettings(child({ birthAt: '2026-10-01', gestationWeeks: 36.9 as never }))).rejects.toThrow(/gestationWeeks/)
    await expect(saveSettings(child({ birthAt: '2026-10-01', gestationWeeks: 36, edd: null }))).rejects.toThrow(/ПДР/)
  })
})

describe('D2: события', () => {
  const soon = (): string => new Date(Date.now() + FUTURE_TOLERANCE_MS - 30_000).toISOString()
  const soonMs = (): string => new Date(Date.now() + FUTURE_TOLERANCE_MS + 60_000).toISOString()

  it('события за пределами допуска в будущее отвергаются, в пределах — проходят', async () => {
    await expect(startSleep('nap', new Date(Date.now() + 3_600_000).toISOString())).rejects.toThrow(/в будущем/)
    await expect(saveSleep({ startAt: new Date(Date.now() + 3_600_000).toISOString(), endAt: null, kind: 'nap' })).rejects.toThrow(/в будущем/)
    await expect(saveFeed({ at: soonMs(), kind: 'bottle', amountMl: 100, durationSec: null, note: '' })).rejects.toThrow(/в будущем/)
    await expect(saveDiaper({ at: new Date(Date.now() + 86_400_000).toISOString(), kind: 'wet' })).rejects.toThrow(/в будущем/)
    // конец в будущем нельзя, даже при нормальном начале
    await expect(
      saveSleep({ startAt: new Date(Date.now() - 60_000).toISOString(), endAt: new Date(Date.now() + 3_600_000).toISOString(), kind: 'nap' }),
    ).rejects.toThrow(/конец в будущем/)
    // stopSleep задним числом вперёд — тоже
    const id = await startSleep('nap')
    await expect(stopSleep(id, new Date(Date.now() + 3_600_000).toISOString())).rejects.toThrow(/в будущем/)
    await stopSleep(id)
    expect((await loadSnapshot()).feeds).toHaveLength(0)
    expect((await loadSnapshot()).diapers).toHaveLength(0)

    // допуск: «сейчас, округлённые вверх до минуты» — законно
    await expect(saveFeed({ at: soon(), kind: 'bottle', amountMl: 100, durationSec: null, note: '' })).resolves.toBeTruthy()
    await expect(saveDiaper({ at: soon(), kind: 'wet' })).resolves.toBeTruthy()
    const running = await startSleep('nap', soon())
    expect(running).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('невозможные даты и дата без времени/зоны у событий отвергаются', async () => {
    await expect(saveSleep({ startAt: '2026-02-31T10:00:00.000Z', endAt: '2026-02-31T11:00:00.000Z', kind: 'nap' })).rejects.toThrow(ValidationError)
    await expect(saveSleep({ startAt: '2026-12-01', endAt: null, kind: 'nap' })).rejects.toThrow(/временем и зоной/)
    await expect(saveSleep({ startAt: '2026-12-01T10:00', endAt: null, kind: 'nap' })).rejects.toThrow(/временем и зоной/)
    await expect(saveSleep({ startAt: '2026-12-01T10:00:00.000', endAt: null, kind: 'nap' })).rejects.toThrow(/временем и зоной/)
    await expect(saveFeed({ at: '2026-13-45T10:00:00.000Z', kind: 'bottle', amountMl: 1, durationSec: null, note: '' })).rejects.toThrow(ValidationError)
    await expect(saveFeed({ at: 'Dec 5, 2026 10:00', kind: 'bottle', amountMl: 1, durationSec: null, note: '' })).rejects.toThrow(ValidationError)
    await expect(saveDiaper({ at: '2026-12-05T10:00:00', kind: 'wet' })).rejects.toThrow(ValidationError)
    await expect(saveFeed({ at: '2026-12-05T09:00:00.000Z', kind: 'juice' as never, amountMl: 1, durationSec: null, note: '' })).rejects.toThrow(/kind/)
    await expect(saveDiaper({ at: '2026-12-05T09:00:00.000Z', kind: 'dry' as never })).rejects.toThrow(/kind/)
    await expect(saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: null, kind: 'rest' as never })).rejects.toThrow(/kind/)
  })

  it('объём и длительность: целое, не NaN, в диапазоне', async () => {
    const at = '2026-12-05T09:00:00.000Z'
    const bad: Array<[number | null, number | null]> = [
      [NaN, null], [Infinity, null], [-Infinity, null], [100.5, null], [-1, null], [5001, null],
      [null, NaN], [null, Infinity], [null, 1.5], [null, -5], [null, 86_401],
    ]
    for (const [amountMl, durationSec] of bad) {
      await expect(saveFeed({ at, kind: 'bottle', amountMl, durationSec, note: '' })).rejects.toThrow(ValidationError)
    }
    await expect(saveFeed({ at, kind: 'bottle', amountMl: 0, durationSec: 0, note: '' })).resolves.toBeTruthy()
    await expect(saveFeed({ at, kind: 'bottle', amountMl: 5000, durationSec: 86_400, note: '' })).resolves.toBeTruthy()
    await expect(saveFeed({ at, kind: 'breast_l', amountMl: null, durationSec: 600, note: 'x'.repeat(2000) })).resolves.toBeTruthy()
    await expect(saveFeed({ at, kind: 'breast_l', amountMl: null, durationSec: 600, note: 'x'.repeat(2001) })).rejects.toThrow(/note/)
    await expect(saveFeed({ at, kind: 'breast_l', amountMl: null, durationSec: 600, note: 5 as never })).rejects.toThrow(/note/)
    expect((await loadSnapshot()).feeds).toHaveLength(3)
  })
})

describe('гонка вкладок: Promise.all', () => {
  it('два пересекающихся закрытых сна параллельно: проходит ровно один', async () => {
    const results = await Promise.allSettled([
      saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' }),
      saveSleep({ startAt: '2026-12-05T09:30:00.000Z', endAt: '2026-12-05T11:00:00.000Z', kind: 'nap' }),
      saveSleep({ startAt: '2026-12-05T09:45:00.000Z', endAt: null, kind: 'night' }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(2)
    expect((await loadSnapshot()).sleeps).toHaveLength(1)
  })

  it('восемь одновременных стартов дают один сон и одну строку аудита', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => startSleep(i % 2 ? 'nap' : 'night', new Date(Date.now() + i * 1000).toISOString())),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect((await loadSnapshot()).sleeps).toHaveLength(1)
    expect(await db.revisions.count()).toBe(1)
  })

  it('непересекающиеся сны параллельно записываются оба', async () => {
    const results = await Promise.allSettled([
      saveSleep({ startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T10:00:00.000Z', kind: 'nap' }),
      saveSleep({ startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T11:00:00.000Z', kind: 'nap' }),
      saveSleep({ startAt: '2026-12-05T12:00:00.000Z', endAt: '2026-12-05T13:00:00.000Z', kind: 'night' }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    expect((await loadSnapshot()).sleeps).toHaveLength(3)
  })
})

/** ISO через N минут от «сейчас»: так две незакрытые записи не пересекаются. */
const soon = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString()

describe('инвариант снов держится на всех путях записи (ревью D4/D5)', () => {
  it('startSleep не начинает сон поверх записанного', async () => {
    const repo = createRepository(await freshDb())
    await repo.saveSleep({ startAt: iso(9 * 60), endAt: iso(10 * 60), kind: 'nap' })
    await expect(repo.startSleep('nap', iso(9 * 60 + 30))).rejects.toBeInstanceOf(ValidationError)
  })

  it('stopSleep не закрывает сон поверх следующего', async () => {
    const database = await freshDb()
    const repo = createRepository(database)
    const id = await repo.startSleep('nap')
    // Следующая запись пришла извне (другое устройство) — мимо локального guard.
    const { memberIdSync, revisionRow } = await import('./db.ts')
    const extra = {
      uid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      startAt: soon(1),
      endAt: soon(2),
      kind: 'nap' as const,
      byMember: memberIdSync(),
      rev: 1,
      updatedAt: new Date().toISOString(),
      deletedAt: null,
      tz: 'UTC',
    }
    await database.sleeps.add(extra)
    void revisionRow
    await expect(repo.stopSleep(id, soon(3))).rejects.toThrow(/пересекается/)
  })

  it('два будущих незакрытых сна не проходят, хотя по времени не пересекаются', async () => {
    const repo = createRepository(await freshDb())
    await repo.saveSleep({ startAt: soon(1), endAt: null, kind: 'nap' })
    await expect(repo.saveSleep({ startAt: soon(2), endAt: null, kind: 'nap' })).rejects.toThrow(/незакрытый/)
  })

  it('восстановление не создаёт второго идущего сна', async () => {
    const repo = createRepository(await freshDb())
    const first = await repo.saveSleep({ startAt: soon(1), endAt: null, kind: 'nap' })
    await repo.deleteEntry('sleep', first)
    await repo.startSleep('night', soon(2))
    await expect(repo.restoreEntry('sleep', first)).rejects.toThrow(/незакрытый/)
  })
})
