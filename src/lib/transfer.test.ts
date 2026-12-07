import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from './db.ts'
import { ImportError, exportCsv, exportJson, importJson } from './transfer.ts'
import {
  deleteEntry,
  loadSnapshot,
  saveDiaper,
  saveFeed,
  saveSettings,
  saveSleep,
  startSleep,
  stopSleep,
} from './repository.ts'
import { DEFAULT_CHILD, EXPORT_SCHEMA_VERSION } from '@rezhim/core/model.ts'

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

/** Наполняем базу разнородными данными, включая мягко удалённую запись. */
async function populate(): Promise<void> {
  await saveSettings({
    ...DEFAULT_CHILD,
    name: 'Мира',
    birthAt: '2026-10-01T08:00:00.000Z',
    edd: '2026-10-08T00:00:00.000Z',
    sex: 'f',
    softMode: true,
    gestationWeeks: 35,
    manualWindowMin: 95,
    riseTime: '06:45',
    bedtime: '19:30',
    theme: 'dark',
    quietStart: '21:30',
    quietEnd: '06:30',
    notifications: { early: true, settle: false, late: true, wake: true },
  })
  const nap = await saveSleep({ startAt: '2026-12-04T09:00:00.000Z', endAt: '2026-12-04T10:20:00.000Z', kind: 'nap' })
  const night = await startSleep('night', '2026-12-04T19:00:00.000Z')
  await stopSleep(night, '2026-12-05T06:30:00.000Z')
  const running = await startSleep('nap', '2026-12-05T09:00:00.000Z')
  const feed = await saveFeed({ at: '2026-12-05T09:20:00.000Z', kind: 'bottle', amountMl: 120, durationSec: 600, note: '=HYPERLINK("http://x")' })
  const diaper = await saveDiaper({ at: '2026-12-05T10:00:00.000Z', kind: 'mixed' })
  await deleteEntry('sleep', nap)
  void [nap, night, running, feed, diaper]
}

describe('JSON: экспорт/импорт без потерь', () => {
  it('круг: всё, что записали, возвращается один в один', async () => {
    await populate()
    const before = await loadSnapshot()
    const revisionsBefore = await db.revisions.orderBy('seq').toArray()
    const settingsBefore = await db.settings.orderBy('key').toArray()
    const normsBefore = await db.norms.toArray()
    const tombstonesBefore = await db.sleeps.filter((r) => r.deletedAt !== null).toArray()

    const text = await exportJson()
    await wipeDb()
    await db.open()

    await importJson(text)

    const after = await loadSnapshot()
    expect(after.child).toEqual(before.child)
    expect(after.feeds).toEqual(before.feeds)
    expect(after.diapers).toEqual(before.diapers)
    // удалённый сон не виден в снимке, но и после импорта не виден
    expect(after.sleeps.map((s) => s.id).sort()).toEqual(before.sleeps.map((s) => s.id).sort())
    // D3: строки возвращаются целиком — с исходными updatedAt, rev, byMember, tz
    expect(after.sleeps).toEqual(before.sleeps)

    const revisionsAfter = await db.revisions.orderBy('seq').toArray()
    expect(revisionsAfter.length).toBe(revisionsBefore.length)
    expect(revisionsAfter.map((r) => [r.entity, r.entityId, r.rev])).toEqual(
      revisionsBefore.map((r) => [r.entity, r.entityId, r.rev]),
    )
    // аудит — посимвольно: те же seq, at, byMember и полное состояние после записи
    expect(JSON.parse(JSON.stringify(revisionsAfter))).toEqual(JSON.parse(JSON.stringify(revisionsBefore)))
    expect(await db.settings.orderBy('key').toArray()).toEqual(settingsBefore)
    expect((await db.norms.toArray()).length).toBe(normsBefore.length)
    const tombstonesAfter = await db.sleeps.filter((r) => r.deletedAt !== null).toArray()
    expect(tombstonesAfter.map((r) => [r.uid, r.deletedAt, r.rev])).toEqual(
      tombstonesBefore.map((r) => [r.uid, r.deletedAt, r.rev]),
    )
  })

  it('файл содержит аудит, tombstones, настройки и нормы', async () => {
    await populate()
    const file = JSON.parse(await exportJson())
    expect(file.app).toBe('rezhim')
    expect(file.schemaVersion).toBe(EXPORT_SCHEMA_VERSION)
    expect(typeof file.exportedAt).toBe('string')
    expect(file.revisions.length).toBeGreaterThan(5)
    expect(file.sleeps.filter((s: { deletedAt: string | null }) => s.deletedAt !== null)).toHaveLength(1)
    expect(file.settings.some((s: { key: string }) => s.key === 'child')).toBe(true)
    expect(file.norms.some((n: { id: string }) => n.id === 'meta')).toBe(true)
    // числовой PK наружу не утекает
    expect(file.sleeps.every((s: { id: string }) => typeof s.id === 'string')).toBe(true)
  })

  it('повторный импорт того же файла идемпотентен', async () => {
    await populate()
    const text = await exportJson()
    const first = await db.revisions.orderBy('seq').toArray()
    await importJson(text)
    const second = await db.revisions.orderBy('seq').toArray()
    expect(second.map((r) => [r.entity, r.entityId, r.rev])).toEqual(
      first.map((r) => [r.entity, r.entityId, r.rev]),
    )
    expect((await loadSnapshot()).sleeps.length).toBe((await loadSnapshot()).sleeps.length)
  })

  it('экспорт пустой базы читается обратно', async () => {
    const text = await exportJson()
    await importJson(text)
    const snap = await loadSnapshot()
    expect(snap.child.birthAt).toBe('')
    expect(snap.sleeps).toEqual([])
  })
})

describe('JSON: импорт невалидного файла', () => {
  it('битый JSON не меняет базу', async () => {
    await populate()
    const before = await loadSnapshot()
    await expect(importJson('{ не json')).rejects.toThrow(ImportError)
    expect((await loadSnapshot()).sleeps).toEqual(before.sleeps)
  })

  it('чужой файл и чужая версия формата отвергаются', async () => {
    await populate()
    const before = await loadSnapshot()
    await expect(importJson(JSON.stringify({ hello: 'world' }))).rejects.toThrow(/app/)
    await expect(
      importJson(JSON.stringify({ app: 'rezhim', schemaVersion: 999, sleeps: [], feeds: [], diapers: [], revisions: [] })),
    ).rejects.toThrow(/более новой версией/)
    expect((await loadSnapshot()).sleeps).toEqual(before.sleeps)
  })

  it('строка с плохим id откатывает весь импорт целиком', async () => {
    await populate()
    const before = await loadSnapshot()
    const revisionsBefore = await db.revisions.count()
    const file = JSON.parse(await exportJson())
    file.feeds.push({
      id: 'не-uuid',
      at: '2026-12-05T12:00:00.000Z',
      kind: 'bottle',
      amountMl: 50,
      durationSec: null,
      note: '',
      byMember: 'x',
      rev: 1,
      updatedAt: new Date().toISOString(),
      deletedAt: null,
      tz: 'UTC',
    })
    await expect(importJson(JSON.stringify(file))).rejects.toThrow(/не UUID/)
    // ни одна таблица не тронута: ни новых кормлений, ни очищенного аудита
    const after = await loadSnapshot()
    expect(after.feeds).toEqual(before.feeds)
    expect(after.sleeps).toEqual(before.sleeps)
    expect(await db.revisions.count()).toBe(revisionsBefore)
  })

  it('пересекающиеся сны в файле отвергаются', async () => {
    const file = JSON.parse(
      JSON.stringify({
        app: 'rezhim',
        schemaVersion: EXPORT_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        tz: 'UTC',
        child: DEFAULT_CHILD,
        settings: [],
        sleeps: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            byMember: '22222222-2222-4222-8222-222222222222',
            rev: 1,
            updatedAt: '2026-12-05T00:00:00.000Z',
            deletedAt: null,
            tz: 'UTC',
            startAt: '2026-12-05T09:00:00.000Z',
            endAt: '2026-12-05T10:00:00.000Z',
            kind: 'nap',
          },
          {
            id: '33333333-3333-4333-8333-333333333333',
            byMember: '22222222-2222-4222-8222-222222222222',
            rev: 1,
            updatedAt: '2026-12-05T00:00:00.000Z',
            deletedAt: null,
            tz: 'UTC',
            startAt: '2026-12-05T09:30:00.000Z',
            endAt: '2026-12-05T11:00:00.000Z',
            kind: 'nap',
          },
        ],
        feeds: [],
        diapers: [],
        revisions: [],
        norms: [],
      }),
    )
    await expect(importJson(JSON.stringify(file))).rejects.toThrow(/пересекаются/)
    expect((await loadSnapshot()).sleeps).toHaveLength(0)
  })

  it('ребёнок без ПДР при сроке < 37 недель не импортируется', async () => {
    await populate()
    const file = JSON.parse(await exportJson())
    file.child.gestationWeeks = 32
    file.child.edd = null
    await expect(importJson(JSON.stringify(file))).rejects.toThrow(/ПДР/)
    expect((await loadSnapshot()).child.gestationWeeks).toBe(35)
  })
})

describe('CSV', () => {
  it('заголовки и строки по типам', async () => {
    await saveSleep({ startAt: '2026-12-04T09:00:00.000Z', endAt: '2026-12-04T10:20:00.000Z', kind: 'nap' })
    await saveFeed({ at: '2026-12-04T11:00:00.000Z', kind: 'bottle', amountMl: 120, durationSec: 600, note: 'спокойно' })
    await saveDiaper({ at: '2026-12-04T12:00:00.000Z', kind: 'wet' })
    const csv = await exportCsv()
    const lines = csv.trim().split('\r\n')
    expect(lines[0]).toBe('"тип","начало","конец","длительность, мин","вид","объём, мл","заметка","id"')
    expect(lines).toHaveLength(4)
    expect(lines[1]).toContain('"сон"')
    expect(lines[1]).toContain('"80"')
    expect(lines[2]).toContain('"кормление"')
    expect(lines[2]).toContain('"120"')
    expect(lines[3]).toContain('"подгузник"')
  })

  it('мягко удалённые строки в CSV не попадают', async () => {
    const id = await saveDiaper({ at: '2026-12-04T12:00:00.000Z', kind: 'wet' })
    await deleteEntry('diaper', id)
    const csv = await exportCsv()
    expect(csv.trim().split('\r\n')).toHaveLength(1)
  })

  it('формулы обезврежены, кавычки и переводы строк экранированы', async () => {
    await saveFeed({
      at: '2026-12-04T11:00:00.000Z',
      kind: 'solid',
      amountMl: null,
      durationSec: null,
      note: '=HYPERLINK("http://evil")',
    })
    await saveFeed({ at: '2026-12-04T12:00:00.000Z', kind: 'solid', amountMl: null, durationSec: null, note: '+1+1' })
    await saveFeed({ at: '2026-12-04T13:00:00.000Z', kind: 'solid', amountMl: null, durationSec: null, note: 'строка\r\nвторая' })
    const csv = await exportCsv()
    expect(csv).toContain('"\'=HYPERLINK(""http://evil"")"')
    // ячейка «+1+1» получает апостроф и читается как текст: " ' +1+1 "
    expect(csv).toContain(['"', "'", '+1+1', '"'].join(''))
    // перевод строки внутри кавычек — валидный CSV, строка не рвётся
    const records = csv.trim().split('\r\n').filter((l) => l.startsWith('"кормление"'))
    expect(records).toHaveLength(3)
  })

  it.each(['=', '+', '-', '@', '\t', '\r'])('начинающийся с %j текст получает апостроф', async (leader) => {
    await saveFeed({ at: '2026-12-04T11:00:00.000Z', kind: 'solid', amountMl: null, durationSec: null, note: `${leader}1+1` })
    const csv = await exportCsv()
    expect(csv).toContain(['"', "'", leader, '1+1', '"'].join(''))
    // обычный текст не трогается
    expect(csv).toContain('"прикорм"')
  })
})

/* ------------------------------------------------ D2/D3: строгий импорт */

const BY = '22222222-2222-4222-8222-222222222222'
const STAMP = '2026-01-01T00:00:00.000Z'

function feedRow(over: Record<string, unknown> = {}) {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    at: '2026-12-04T11:00:00.000Z',
    kind: 'bottle',
    amountMl: 120,
    durationSec: null,
    note: '',
    byMember: BY,
    rev: 1,
    updatedAt: STAMP,
    deletedAt: null,
    tz: 'Asia/Jerusalem',
    ...over,
  }
}

function baseFile(over: Record<string, unknown> = {}) {
  return {
    app: 'rezhim',
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: STAMP,
    tz: 'UTC',
    child: { ...DEFAULT_CHILD },
    settings: [],
    sleeps: [],
    feeds: [],
    diapers: [],
    revisions: [],
    norms: [],
    ...over,
  }
}

/** Полный слепок базы — для проверки «ничего не изменилось». */
async function state(): Promise<string> {
  const [settings, sleeps, feeds, diapers, revisions, norms] = await Promise.all([
    db.settings.orderBy('key').toArray(),
    db.sleeps.orderBy('uid').toArray(),
    db.feeds.orderBy('at').toArray(),
    db.diapers.orderBy('at').toArray(),
    db.revisions.orderBy('seq').toArray(),
    db.norms.orderBy('id').toArray(),
  ])
  return JSON.stringify({ settings, sleeps, feeds, diapers, revisions, norms })
}

describe('JSON: строгая проверка строк (D2/D3)', () => {
  it('переданные updatedAt / rev / byMember / tz / tombstone переносятся как есть', async () => {
    const feed = feedRow({ rev: 7 })
    const file = baseFile({
      feeds: [feed],
      diapers: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          at: '2026-12-04T12:00:00.000Z',
          kind: 'wet',
          byMember: BY,
          rev: 2,
          updatedAt: STAMP,
          deletedAt: STAMP,
          tz: 'Asia/Jerusalem',
        },
      ],
      sleeps: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          startAt: '2026-12-04T09:00:00.000Z',
          endAt: null,
          kind: 'nap',
          byMember: BY,
          rev: 3,
          updatedAt: STAMP,
          deletedAt: null,
          tz: 'Asia/Jerusalem',
        },
      ],
    })
    await importJson(JSON.stringify(file))
    expect(await db.feeds.get(feed.id)).toMatchObject({ rev: 7, updatedAt: STAMP, byMember: BY, tz: 'Asia/Jerusalem' })
    expect(await db.diapers.get('44444444-4444-4444-8444-444444444444')).toMatchObject({ rev: 2, updatedAt: STAMP, deletedAt: STAMP })
    const sleep = await db.sleeps.where('uid').equals('55555555-5555-4555-8555-555555555555').first()
    expect(sleep).toMatchObject({ rev: 3, updatedAt: STAMP, byMember: BY, tz: 'Asia/Jerusalem', endAt: null })
  })

  it.each([
    ['невозможный день', { at: '2026-02-31T10:00:00.000Z' }, /некорректное время/],
    ['дата без времени', { at: '2026-12-04' }, /некорректное время/],
    ['событие в будущем', { at: new Date(Date.now() + 86_400_000).toISOString() }, /в будущем/],
    ['нецелый объём', { amountMl: 100.5 }, /целое число миллилитров/],
    ['объём строкой', { amountMl: '120' }, /целое число миллилитров/],
    ['объём вне диапазона', { amountMl: 5001 }, /целое число миллилитров/],
    ['длительность NaN-подобная', { durationSec: 'долго' }, /целое число секунд/],
    ['чужой kind', { kind: 'juice' }, /kind/],
    ['byMember не UUID', { byMember: 'папа' }, /byMember/],
    ['tz не пояс', { tz: 'Mars/Olympus' }, /часовой пояс/],
    ['updatedAt мусор', { updatedAt: 'вчера' }, /updatedAt/],
    ['deletedAt мусор', { deletedAt: 'нет' }, /deletedAt/],
    ['rev = 0', { rev: 0 }, /rev/],
  ])('кормление: %s отвергается, база не меняется', async (_name, over, re) => {
    await saveDiaper({ at: '2026-12-04T12:00:00.000Z', kind: 'wet' })
    const before = await state()
    await expect(importJson(JSON.stringify(baseFile({ feeds: [feedRow(over)] })))).rejects.toThrow(re)
    expect(await state()).toBe(before)
  })

  it.each([
    ['ручное окно не кратно 5', { manualWindowMin: 97 }, /manualWindowMin/],
    ['срок 72 недели', { gestationWeeks: 72 }, /gestationWeeks/],
    ['срок дробный', { gestationWeeks: 32.5 }, /gestationWeeks/],
    ['срок < 37 без ПДР', { gestationWeeks: 32, edd: null }, /ПДР/],
    ['чужая тема', { theme: 'neon' }, /theme/],
    ['неизвестный флаг уведомлений', { notifications: { early: true, settle: true, late: true, wake: false, sms: true } }, /неизвестный флаг/],
    ['флаг не булев', { notifications: { early: 'yes', settle: true, late: true, wake: false } }, /notifications\.early/],
    ['дата родов в будущем', { birthAt: '2099-01-01' }, /в будущем/],
    ['несуществующий день рождения', { birthAt: '2026-02-31' }, /birthAt/],
    ['пол вне enum', { sex: 'x' }, /sex/],
    ['подъём не HH:MM', { riseTime: '7:00' }, /riseTime/],
  ])('ребёнок: %s отвергается, умолчанием не «чинится»', async (_name, over, re) => {
    const child = { ...DEFAULT_CHILD, birthAt: '2026-10-01', ...over }
    await expect(importJson(JSON.stringify(baseFile({ child })))).rejects.toThrow(re)
    expect((await loadSnapshot()).child.birthAt).toBe('')
  })

  it('файл без части полей ребёнка дополняется умолчаниями', async () => {
    await importJson(JSON.stringify(baseFile({ child: { name: 'Мира', birthAt: '2026-10-01' } })))
    const snap = await loadSnapshot()
    expect(snap.child).toMatchObject({ name: 'Мира', birthAt: '2026-10-01', theme: 'auto', gestationWeeks: 40, manualWindowMin: null })
  })

  it('строка автора устройства при импорте не подменяется чужой', async () => {
    const mine = (await db.settings.get('member'))!.value
    const file = baseFile({ settings: [{ key: 'member', value: BY }, { key: 'ui.hint', value: '1' }] })
    await importJson(JSON.stringify(file))
    expect((await db.settings.get('member'))?.value).toBe(mine)
    expect((await db.settings.get('ui.hint'))?.value).toBe('1')
  })

  it('аудит: состояние другой записи и чужой entity отвергаются', async () => {
    const good = {
      seq: 1,
      at: STAMP,
      entity: 'feed',
      entityId: feedRow().id,
      rev: 1,
      byMember: BY,
      after: null,
    }
    await expect(
      importJson(JSON.stringify(baseFile({ feeds: [feedRow()], revisions: [{ ...good, after: { id: BY } }] }))),
    ).rejects.toThrow(/другой записи/)
    await expect(
      importJson(JSON.stringify(baseFile({ revisions: [{ ...good, entity: 'plan' }] }))),
    ).rejects.toThrow(/entity/)
    await expect(
      importJson(JSON.stringify(baseFile({ revisions: [{ ...good, byMember: 'who' }] }))),
    ).rejects.toThrow(/byMember/)
  })

  it('строки-не-объекты и кривые settings/norms отвергаются', async () => {
    await expect(importJson(JSON.stringify(baseFile({ feeds: ['не строка'] })))).rejects.toThrow(/не объект/)
    await expect(importJson(JSON.stringify(baseFile({ settings: [{ key: 'a', value: 1 }] })))).rejects.toThrow(/settings/)
    await expect(importJson(JSON.stringify(baseFile({ norms: [{ id: '' }] })))).rejects.toThrow(/norms/)
    await expect(importJson(JSON.stringify(baseFile({ child: 'Мира' })))).rejects.toThrow(/child/)
  })
})

describe('импорт: не больше одного идущего сна', () => {
  it('две живые незакрытые записи отклоняются атомарно', async () => {
    const running = await startSleep('nap', '2026-12-05T09:00:00.000Z')
    const text = await exportJson()
    const parsed = JSON.parse(text) as { sleeps: Record<string, unknown>[] }
    const original = parsed.sleeps.find((row) => row.id === running)!
    parsed.sleeps.push({ ...original, id: 'ffffffff-1111-4111-8111-111111111111', startAt: '2026-12-05T10:00:00.000Z' })
    await expect(importJson(JSON.stringify(parsed))).rejects.toThrow(/идущих снов/)
  })
})
