import { uiHelpers } from './ui.mjs'

const TABS = ['Сейчас', 'План', 'Журнал', 'Статистика', 'Настройки']
const SLUGS = ['now', 'plan', 'journal', 'statistics', 'settings']

export async function runScenarios(h) {
  const { assert, test, createSession, closeSession, visible, screenshot, report, baseURL, auditLayout, poll } = h
  const u = uiHelpers(h)
  const fresh = async (fn, configure = true) => {
    let s
    try { s = await createSession(); if (configure) await u.profile(s.page); return await fn(s) }
    catch (error) { if (s?.page && !s.page.isClosed()) await screenshot(s.page, `failure-${report.tests.length + 1}`).catch(() => {}); throw error }
    finally { await closeSession(s) }
  }

  await test('production: service worker cache, offline reload and persisted sleep', () => fresh(async (s) => {
    const { page, context } = s
    await page.getByRole('button', { name: 'Заснул', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Проснулся', exact: true }))
    assert.equal(await page.locator('script[src*="@vite/client"]').count(), 0, 'Production PWA required')
    const worker = await context.request.get(`${baseURL}/sw.js`)
    assert.equal(worker.status(), 200); assert.match(await worker.text(), /precacheAndRoute|precache/)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 })
    const cache = await page.evaluate(async () => ({ controller: navigator.serviceWorker.controller?.scriptURL, names: await caches.keys(), urls: (await Promise.all((await caches.keys()).map(async (key) => (await (await caches.open(key)).keys()).map((request) => request.url)))).flat() }))
    assert(cache.urls.some((url) => /\/index\.html$|\/$/.test(new URL(url).pathname)), 'Production HTML not precached')
    assert(cache.urls.some((url) => /\/assets\/.*\.js$/.test(new URL(url).pathname)), 'Production JS not precached')
    s.offline = true; await context.setOffline(true)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await visible(page.getByRole('button', { name: 'Проснулся', exact: true }))
    await page.clock.fastForward(60_000)
    await page.getByRole('button', { name: 'Проснулся', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Заснул', exact: true }))
    await page.reload({ waitUntil: 'domcontentloaded' })
    const data = await u.exportFile(page)
    assert.equal(data.sleeps.length, 1); assert(data.sleeps[0].endAt)
    await screenshot(page, 'production-offline-persisted')
    return { ...cache, offlineSleepCount: data.sleeps.length, stoppedSleepPersisted: true }
  }))

  await test('profile: invalid gestation and required EDD rejected, valid premature profile persists', () => fresh(async ({ page }) => {
    await u.tab(page, 'Настройки')
    await page.getByLabel('Имя', { exact: true }).fill('QA Fixture')
    await page.getByLabel('Дата родов', { exact: true }).fill('2026-11-20')
    await page.getByLabel('Срок родов, недель', { exact: true }).fill('19')
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await visible(page.getByText(/срок беременности.*20–45/))
    await page.getByLabel('Срок родов, недель', { exact: true }).fill('36')
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await visible(page.getByText(/ПДР \(edd\) обязательна/))
    await page.reload({ waitUntil: 'networkidle' })
    await u.tab(page, 'Настройки')
    assert.equal(await page.getByLabel('Дата родов', { exact: true }).inputValue(), '', 'Invalid draft must not be persisted')
    await u.profile(page, { birth: '2026-11-20', gestation: '36', edd: '2026-12-01' })
    await page.reload({ waitUntil: 'networkidle' })
    await u.tab(page, 'Настройки')
    assert.equal(await page.getByLabel('Срок родов, недель', { exact: true }).inputValue(), '36')
    assert.equal(await page.getByLabel('ПДР', { exact: true }).inputValue(), '2026-12-01')
    return { rejectedGestation: 19, rejectedMissingEDD: true, persistedGestation: 36 }
  }, false))

  await test('profile: born today is usable before local noon', () => fresh(async ({ page }) => {
    await u.profile(page, { birth: '2026-12-05' })
    await visible(page.getByText(/До 8 недель расписания нет: цикл/))
    await visible(page.getByRole('button', { name: 'Заснул', exact: true }))
    return { browserHour: 10, birthDay: '2026-12-05', loggingAvailable: true }
  }, false))

  await test('newborn: cycle, no hourly schedule before day56, older profile shows plan', () => fresh(async ({ page }) => {
    await u.profile(page, { birth: '2026-11-20' })
    await visible(page.getByText(/До 8 недель расписания нет: цикл/))
    await u.tab(page, 'План')
    await visible(page.getByText('До 8 недель плана по часам нет', { exact: true }))
    const newbornRows = await page.locator('main ol li').allTextContents()
    await screenshot(page, 'newborn-plan')
    // TZ §2/§5.6: no hourly schedule, not merely a disclaimer above one.
    const hourlyRows = newbornRows.filter((text) => /\d\d:\d\d.*[–—].*\d\d:\d\d/.test(text))
    const violations = [...hourlyRows]
    await u.profile(page, { birth: '2026-08-01' })
    await u.tab(page, 'План'); const older = await u.assertPlan(page)
    assert.equal(violations.length, 0, `Newborn incorrectly receives hourly schedule: ${JSON.stringify(violations)}`)
    return { newbornRows, olderBlockCount: older.length }
  }, false))

  await test('navigation: five functional tabs and selected state', () => fresh(async ({ page }) => {
    assert.equal(await page.getByRole('tab').count(), 5)
    for (const label of TABS) {
      await u.tab(page, label)
      assert.equal(await page.getByRole('tab', { selected: true }).count(), 1)
      assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1)
    }
    return TABS
  }))

  await test('sleep: nap/night, real double click, reload and one active record', () => fresh(async ({ page }) => {
    await page.getByRole('button', { name: 'Заснул', exact: true }).dblclick()
    await visible(page.getByRole('button', { name: 'Проснулся', exact: true }))
    await page.reload({ waitUntil: 'networkidle' })
    await visible(page.getByRole('button', { name: 'Проснулся', exact: true }))
    let file = await u.exportFile(page)
    assert.equal(file.sleeps.length, 1); assert.equal(file.sleeps.filter((row) => row.endAt === null && !row.deletedAt).length, 1)
    await u.tab(page, 'Сейчас'); await page.clock.fastForward(60_000)
    await page.getByRole('button', { name: 'Проснулся', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Заснул', exact: true }))
    await page.getByRole('group', { name: 'Тип сна' }).getByRole('button', { name: 'ночной сон', exact: true }).click()
    await page.getByRole('button', { name: 'Заснул', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Проснулся', exact: true }))
    await page.clock.fastForward(60_000)
    await page.getByRole('button', { name: 'Проснулся', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Заснул', exact: true }))
    file = await u.exportFile(page)
    assert.equal(file.sleeps.length, 2); assert.deepEqual(file.sleeps.map((row) => row.kind).sort(), ['nap', 'night'])
    assert(file.sleeps.every((row) => Date.parse(row.endAt) > Date.parse(row.startAt)))
    return { records: 2, kinds: ['nap', 'night'], duplicateStarts: 0 }
  }))

  await test('sleep concurrency: two tabs racing start create exactly one active sleep', () => fresh(async ({ page, context }) => {
    const other = await context.newPage()
    await other.goto(baseURL, { waitUntil: 'networkidle' })
    await visible(other.getByRole('button', { name: 'Заснул', exact: true }))
    // Resolve both genuine controls first; dispatch in the same turn without a retry.
    const first = await page.getByRole('button', { name: 'Заснул', exact: true }).elementHandle()
    const second = await other.getByRole('button', { name: 'Заснул', exact: true }).elementHandle()
    await Promise.all([first.evaluate((el) => el.click()), second.evaluate((el) => el.click())])
    await visible(page.getByRole('button', { name: 'Проснулся', exact: true }))
    await visible(other.getByRole('button', { name: 'Проснулся', exact: true }))
    const file = await u.exportFile(page)
    assert.equal(file.sleeps.length, 1); assert.equal(file.sleeps[0].endAt, null)
    return { tabs: 2, records: 1, active: 1 }
  }))

  await test('feeding: breastfeeding timer persists, bottle and solid CRUD', () => fresh(async ({ page }) => {
    await page.getByRole('button', { name: 'ГВ слева', exact: true }).click()
    await page.clock.fastForward(120_000)
    await page.reload({ waitUntil: 'networkidle' })
    await visible(page.getByRole('button', { name: 'Записать', exact: true }))
    await page.getByRole('button', { name: 'Записать', exact: true }).click()
    await visible(page.getByRole('button', { name: 'ГВ справа', exact: true }))
    await page.getByRole('button', { name: 'ГВ справа', exact: true }).click()
    await page.clock.fastForward(60_000)
    await page.getByRole('button', { name: 'Записать', exact: true }).click()
    await visible(page.getByRole('button', { name: 'ГВ слева', exact: true }))
    await page.getByRole('button', { name: 'Бутылка', exact: true }).click()
    let dialog = page.getByRole('dialog')
    await dialog.getByLabel('Объём, мл', { exact: true }).fill('120')
    await dialog.getByLabel('Заметка', { exact: true }).fill('QA bottle')
    await dialog.getByRole('button', { name: 'Записать', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Прикорм', exact: true }).click()
    dialog = page.getByRole('dialog')
    await dialog.getByLabel('Заметка', { exact: true }).fill('QA solid')
    await dialog.getByRole('button', { name: 'Записать', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await u.tab(page, 'Журнал')
    await u.journalRow(page, 'QA bottle').click()
    dialog = page.getByRole('dialog')
    await dialog.getByLabel('Время', { exact: true }).fill('2026-12-05T09:15')
    await dialog.getByLabel('Объём, мл', { exact: true }).fill('150')
    await dialog.getByLabel('Заметка', { exact: true }).fill('QA bottle edited')
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await visible(u.journalRow(page, /09:15.*150 мл.*QA bottle edited/))
    await u.journalRow(page, 'QA solid').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Вернуть', exact: true }))
    const file = await u.exportFile(page)
    assert.equal(file.feeds.length, 4)
    assert(file.feeds.find((row) => row.kind === 'breast_l').durationSec >= 120)
    assert(file.feeds.find((row) => row.kind === 'breast_r').durationSec >= 60)
    const bottle = file.feeds.find((row) => row.kind === 'bottle')
    assert.equal(bottle.amountMl, 150); assert.equal(bottle.at, '2026-12-05T09:15:00.000Z'); assert(bottle.rev >= 2)
    assert(file.feeds.find((row) => row.kind === 'solid').deletedAt)
    return { feeds: 4, editedBottleMl: 150, deletedSolid: true }
  }))

  await test('diaper: all kinds, datetime edit, soft delete and undo', () => fresh(async ({ page }) => {
    for (const label of ['мокрый', 'грязный', 'смешанный']) {
      await page.getByRole('button', { name: label, exact: true }).click()
      await visible(page.getByRole('status').filter({ hasText: 'подгузник записан' }))
      // A liveQuery/transaction boundary, not a blind delay.
      await poll(() => page.getByRole('button', { name: label, exact: true }).isEnabled(), Boolean, 'diaper save settled')
    }
    await u.tab(page, 'Журнал')
    await u.journalRow(page, /мокрый/).click()
    let dialog = page.getByRole('dialog')
    await dialog.getByLabel('Время', { exact: true }).fill('2026-12-05T09:35')
    await dialog.getByLabel('Тип', { exact: true }).selectOption('mixed')
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await visible(u.journalRow(page, /09:35.*смешанный/))
    await u.journalRow(page, /грязный/).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Вернуть', exact: true }))
    await page.getByRole('button', { name: 'Вернуть', exact: true }).click()
    await visible(u.journalRow(page, /грязный/))
    const file = await u.exportFile(page)
    assert.equal(file.diapers.length, 3); assert(file.diapers.every((row) => row.deletedAt === null))
    assert(file.diapers.some((row) => row.kind === 'mixed' && row.at === '2026-12-05T09:35:00.000Z' && row.rev >= 2))
    assert(file.diapers.some((row) => row.kind === 'dirty' && row.rev >= 3))
    return { records: 3, edited: true, restored: true }
  }))

  await test('journal: sleep datetime validation, same UUID revision, undo lasts10seconds', () => fresh(async ({ page }) => {
    await u.addSleep(page)
    await page.locator('main li button').first().click()
    let dialog = page.getByRole('dialog')
    await dialog.getByLabel('Конец', { exact: true }).fill('2026-12-05T07:55')
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await visible(dialog.getByText('конец раньше начала', { exact: true }))
    await dialog.getByLabel('Конец', { exact: true }).fill('2026-12-05T08:40')
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const before = await u.exportFile(page)
    assert.equal(before.sleeps.length, 1); assert.equal(before.sleeps[0].endAt, '2026-12-05T08:40:00.000Z')
    await u.tab(page, 'Журнал'); await page.locator('main li button').first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Вернуть', exact: true }))
    // Keep the virtual clock running so Dexie liveQuery's zero-delay scheduler
    // can render the restored record; pauseAt would freeze that scheduler.
    await page.clock.fastForward(9000)
    await visible(page.getByRole('button', { name: 'Вернуть', exact: true }))
    await page.getByRole('button', { name: 'Вернуть', exact: true }).click()
    await visible(page.locator('main li button').first())
    await page.locator('main li button').first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Вернуть', exact: true }))
    await page.clock.fastForward(10_001)
    await poll(() => page.getByRole('button', { name: 'Вернуть', exact: true }).count(), (count) => count === 0, 'Undo expires after10seconds')
    const after = await u.exportFile(page)
    assert.equal(after.sleeps.length, 1); assert.equal(after.sleeps[0].id, before.sleeps[0].id)
    assert(after.sleeps[0].deletedAt); assert(after.sleeps[0].rev > before.sleeps[0].rev)
    assert(after.revisions.length >= 5)
    return { stableUUID: true, retainedSoftDeleted: true, undoVisibleAtMs: 9000, undoGoneAfterMs: 10001 }
  }))

  await test('statistics: today7/30 and cross-midnight sleep split once', () => fresh(async ({ page }) => {
    await u.addSleep(page, { start: '2026-12-04T23:00', end: '2026-12-05T01:00', kind: 'night' })
    await u.tab(page, 'Статистика')
    await page.getByRole('group', { name: 'Диапазон' }).getByRole('button', { name: 'сегодня', exact: true }).click()
    const total = page.locator('main dl > div').filter({ has: page.getByText('сон в сутки', { exact: true }) })
    await visible(total.getByText('1 ч', { exact: true }))
    await visible(page.getByText('сегодня: сон 1 ч, днём 0 мин, ночью 1 ч', { exact: true }))
    for (const label of ['7 дней', '30 дней']) {
      await page.getByRole('group', { name: 'Диапазон' }).getByRole('button', { name: label, exact: true }).click()
      const rows = await page.locator('main ul li').allTextContents()
      assert(rows.some((text) => /сегодня.*сон 1 ч/.test(text)))
      assert(rows.some((text) => /вчера.*сон 1 ч/.test(text)))
      assert.equal(rows.filter((text) => /сон 1 ч/.test(text)).length, 2)
      assert(!/NaN|Invalid Date|undefined/.test(await page.locator('main').innerText()))
    }
    return { fullNightMinutes: 120, todayMinutes: 60, yesterdayMinutes: 60, ranges: [1, 7, 30] }
  }))

  await test('transfer: real JSON download, malformed atomic import and complete restore', () => fresh(async ({ page }) => {
    await u.addSleep(page)
    await u.tab(page, 'Сейчас')
    await page.getByRole('button', { name: 'мокрый', exact: true }).click()
    await visible(page.getByRole('status').filter({ hasText: 'подгузник записан' }))
    await page.getByRole('button', { name: 'Бутылка', exact: true }).click()
    await page.getByRole('dialog').getByLabel('Объём, мл', { exact: true }).fill('125')
    await page.getByRole('dialog').getByRole('button', { name: 'Записать', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const original = await u.exportFile(page)
    assert.equal(original.sleeps.length, 1); assert.equal(original.feeds.length, 1); assert.equal(original.diapers.length, 1)
    assert(original.revisions.length >= 3); assert(original.norms.length > 0)
    await u.importFile(page, '{ broken JSON', { valid: false })
    assert.deepEqual(u.cleanExport(await u.exportFile(page)), u.cleanExport(original), 'Malformed JSON partially modified database')
    const invalid = structuredClone(original); invalid.child.name = 'MUST NOT COMMIT'; invalid.feeds[0].amountMl = -1
    await u.importFile(page, invalid, { valid: false })
    assert.deepEqual(u.cleanExport(await u.exportFile(page)), u.cleanExport(original), 'Schema-invalid import partially modified database')
    await page.getByLabel('Имя', { exact: true }).fill('QA CHANGED')
    await u.saveProfile(page)
    await u.tab(page, 'Сейчас'); await page.getByRole('button', { name: 'грязный', exact: true }).click()
    await visible(page.getByRole('status').filter({ hasText: 'подгузник записан' }))
    await u.importFile(page, original)
    const restored = await u.exportFile(page)
    assert.deepEqual(u.cleanExport(restored), u.cleanExport(original), 'Full JSON roundtrip lost rows/settings/revisions/norms')
    const csvEvent = page.waitForEvent('download'); await page.getByRole('button', { name: 'Скачать CSV', exact: true }).click()
    const csv = await csvEvent; assert.match(csv.suggestedFilename(), /\.csv$/); assert.equal(await csv.failure(), null)
    return { sleeps: 1, feeds: 1, diapers: 1, revisions: original.revisions.length, norms: original.norms.length, atomicFailures: 2, jsonRoundtrip: 'deepEqual except exportedAt', csvDownloaded: true }
  }))

  await test('plan: actual sleep anchor, end+20 changes recommendation, continuous1440', () => fresh(async ({ page }) => {
    await u.addSleep(page)
    await u.tab(page, 'План')
    const before = await u.assertPlan(page)
    assert(before.some((block) => block.kind === 'сон' && block.start === 480 && block.end === 500))
    await u.tab(page, 'Сейчас')
    const settleBefore = await page.locator('main p').filter({ hasText: 'пора укладывать около' }).innerText()
    await u.editSleep(page, { end: '2026-12-05T08:40' })
    await u.tab(page, 'План'); const after = await u.assertPlan(page)
    assert(after.some((block) => block.kind === 'сон' && block.start === 480 && block.end === 520))
    assert.notDeepEqual(after, before)
    await u.tab(page, 'Сейчас')
    const settleAfter = await page.locator('main p').filter({ hasText: 'пора укладывать около' }).innerText()
    assert.notEqual(settleAfter, settleBefore, 'Sleep end+20 did not change next-sleep recommendation')
    return { settleBefore, settleAfter, planMinutes: 1440 }
  }))

  await test('plan: short nap offers two actual different compensation outcomes', () => fresh(async ({ page }) => {
    await u.addSleep(page)
    await u.tab(page, 'План')
    await visible(page.getByRole('heading', { name: 'Короткий сон — два выхода', exact: true }))
    await visible(page.getByRole('button', { name: 'следующий сон раньше', exact: true }))
    await visible(page.getByRole('button', { name: 'отбой раньше', exact: true }))
    const base = await u.assertPlan(page)
    await page.getByRole('button', { name: 'следующий сон раньше', exact: true }).click()
    const sooner = await u.assertPlan(page)
    assert.notDeepEqual(sooner, base)
    await page.getByRole('button', { name: 'Вернуть план', exact: true }).click()
    await page.getByRole('button', { name: 'отбой раньше', exact: true }).click()
    const earlier = await u.assertPlan(page)
    assert(earlier.find((row) => row.kind === 'ночь').start < base.find((row) => row.kind === 'ночь').start, 'Earlier-bedtime option did not bring bedtime earlier')
    assert.notDeepEqual(earlier, sooner)
    return { baseBedtime: base.find((row) => row.kind === 'ночь').start, earlierBedtime: earlier.find((row) => row.kind === 'ночь').start }
  }))

  await test('plan: real trip inserts requested sleep and preserves1440', () => fresh(async ({ page }) => {
    await u.tab(page, 'План'); const before = await u.assertPlan(page)
    await page.getByRole('button', { name: 'Выезд', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Во сколько выезд', { exact: true }).fill('12:00')
    await dialog.getByLabel('Сколько минут ребёнок спит на выезде', { exact: true }).fill('60')
    await dialog.getByRole('button', { name: 'Пересобрать день', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const after = await u.assertPlan(page)
    assert.notDeepEqual(after, before)
    assert(after.some((block) => block.kind === 'сон' && block.start === 720 && block.end === 780), 'Trip must create 12:00–13:00 sleep, not60minutes of wake')
    return { requestedStart: 720, requestedMinutes: 60, planMinutes: 1440 }
  }))

  await test('plan: applied trip still refreshes actual anchors from another tab', () => fresh(async ({ page, context }) => {
    await u.addSleep(page)
    await u.tab(page, 'План')
    await page.getByRole('button', { name: 'Выезд', exact: true }).click()
    await page.getByRole('dialog').getByLabel('Сколько минут ребёнок спит на выезде', { exact: true }).fill('60')
    await page.getByRole('dialog').getByRole('button', { name: 'Пересобрать день', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const other = await context.newPage(); await other.goto(baseURL, { waitUntil: 'networkidle' })
    await u.editSleep(other, { end: '2026-12-05T08:40' })
    const actual = page.locator('main dl > div').filter({ has: page.getByText('сон всего', { exact: true }) })
    await visible(actual.getByText('40 мин', { exact: true }))
    const blocks = await u.assertPlan(page)
    assert(blocks.some((block) => block.kind === 'сон' && block.start === 480 && block.end === 520), 'Applied trip froze the old actual sleep despite live40minute totals')
    return { crossTabLiveActualMinutes: 40, anchoredSleepEnd: 520 }
  }))

  await test('accessibility: dialogs expose their visible title as accessible name', () => fresh(async ({ page }) => {
    await page.getByRole('button', { name: 'Бутылка', exact: true }).click()
    await visible(page.getByRole('dialog', { name: 'Бутылка', exact: true }))
    return { dialogName: 'Бутылка' }
  }))

  await test('accessibility: keyboard navigation, visible focus and native dialog escape/return', () => fresh(async ({ page }) => {
    const tab = page.getByRole('tab', { name: 'План', exact: true })
    await tab.focus(); await page.keyboard.press('Tab')
    const focus = await page.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return { text: el.textContent, outline: s.outlineStyle, width: parseFloat(s.outlineWidth) } })
    assert(focus.outline !== 'none' && focus.width >= 2, `Keyboard focus is not visible: ${JSON.stringify(focus)}`)
    await page.keyboard.press('Enter')
    await visible(page.getByRole('heading', { name: 'Журнал', level: 1, exact: true }))
    await u.tab(page, 'Сейчас')
    const launch = page.getByRole('button', { name: 'Бутылка', exact: true })
    await launch.focus(); await page.keyboard.press('Enter')
    await visible(page.getByRole('dialog'))
    assert(await page.evaluate(() => !!document.activeElement.closest('dialog')), 'Dialog did not take focus')
    await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.equal(await launch.evaluate((el) => el === document.activeElement), true, 'Escape did not restore launcher focus')
    return focus
  }))

  for (const theme of ['light', 'dark']) await test(`accessibility: primary sleep action contrast ${theme}`, () => fresh(async ({ page }) => {
    await u.setTheme(page, theme); await u.tab(page, 'Сейчас')
    const style = await page.getByRole('button', { name: 'Заснул', exact: true }).evaluate((el) => { const s = getComputedStyle(el); return { color: s.color, background: s.backgroundColor, fontSize: parseFloat(s.fontSize), fontWeight: Number(s.fontWeight), className: el.className, accent: s.getPropertyValue('--accent').trim(), accentInk: s.getPropertyValue('--accent-ink').trim() } })
    const luminance = (color) => {
      const rgb = color.match(/[0-9.]+/g).slice(0, 3).map(Number).map((n) => { const s = n / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
      return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722
    }
    const a = luminance(style.color), b = luminance(style.background)
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    const minimum = style.fontSize >= 24 || style.fontSize >= 18.66 && style.fontWeight >= 700 ? 3 : 4.5
    assert(ratio >= minimum, `WCAG AA action contrast ${ratio.toFixed(2)} < ${minimum}: ${JSON.stringify(style)}`)
    return { ...style, ratio, minimum }
  }))

  await test('family: backdated feeding appears in handoff and can be undone', () => fresh(async ({ page }) => {
    const handoff = page.getByRole('heading', { name: 'Передача смены', exact: true })
    await visible(handoff)
    await page.getByRole('button', { name: 'Записать задним числом', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Записать задним числом', exact: true })
    await dialog.getByRole('button', { name: '30 мин назад', exact: true }).click()
    await dialog.getByLabel('Объём, мл (необязательно)', { exact: true }).fill('70')
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const recent = handoff.locator('../..').getByRole('listitem').filter({ hasText: 'Кормление' })
    await visible(recent.getByText('09:30', { exact: true }))
    await visible(recent.getByText(/70 мл/))
    await page.getByRole('button', { name: 'Отменить', exact: true }).click()
    await visible(recent.getByText('Нет записей', { exact: true }))
  }))

  await test('muse: preview minimum local aggregates and copy only on click', () => fresh(async ({ page }) => {
    await u.addSleep(page)
    await u.tab(page, 'Настройки')
    await page.evaluate(() => {
      window.summaryCopies = []
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => {
        window.summaryCopies.push(text)
      } } })
    })
    const outgoing = []
    page.on('request', (request) => {
      if (!request.url().startsWith(baseURL + '/')) outgoing.push(request.url())
    })
    await page.getByRole('button', { name: 'Подготовить сводку', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Сводка для Muse', exact: true })
    const preview = dialog.getByLabel('Текст сводки', { exact: true })
    await visible(preview)
    const text = await preview.inputValue()
    assert.match(text, /Сон по записям: 20 мин/)
    assert.doesNotMatch(text, /QA Fixture|2026-|Кормлени|подгузни/i)
    assert.deepEqual(await page.evaluate(() => window.summaryCopies), [])
    await dialog.getByRole('button', { name: 'Скопировать текст', exact: true }).click()
    await visible(dialog.getByText(/Скопировано\. Ничего не отправлено/))
    assert.deepEqual(await page.evaluate(() => window.summaryCopies), [text])
    assert.deepEqual(outgoing, [])
  }))

  await test('camera: user gesture only, live preview, one local still and cleanup', () => fresh(async ({ page }) => {
    const outgoing = []
    page.on('request', (request) => {
      if (!request.url().startsWith(baseURL + '/')) outgoing.push(request.url())
    })
    await page.evaluate(() => {
      const media = navigator.mediaDevices
      const capture = media.getUserMedia.bind(media)
      window.cameraProbe = { requests: [], streams: [] }
      media.getUserMedia = async (constraints) => {
        window.cameraProbe.requests.push(constraints)
        const stream = await capture(constraints)
        window.cameraProbe.streams.push(stream)
        return stream
      }
    })
    await u.tab(page, 'Настройки')
    await page.getByRole('button', { name: 'Открыть лупу', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Лупа', exact: true })
    await visible(dialog)
    assert.equal(await page.evaluate(() => window.cameraProbe.requests.length), 0)
    await dialog.getByRole('button', { name: 'Включить камеру', exact: true }).click()
    const shot = dialog.getByRole('button', { name: 'Стоп-кадр', exact: true })
    await visible(shot)
    await shot.click()
    await visible(dialog.getByRole('img', { name: 'Временный стоп-кадр', exact: true }))
    const result = await page.evaluate(() => ({
      captures: window.cameraProbe.requests,
      tracks: window.cameraProbe.streams.flatMap((stream) => stream.getTracks().map((track) => [track.kind, track.readyState])),
    }))
    assert.equal(result.captures.length, 1)
    assert.equal(result.captures[0].audio, false)
    assert.deepEqual(result.tracks, [['video', 'ended']])
    await dialog.getByRole('button', { name: 'Убрать кадр', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await page.getByRole('img', { name: 'Временный стоп-кадр', exact: true }).count(), 0)
    assert.deepEqual(outgoing, [])
    return { requests: result.captures.length, tracks: result.tracks, outgoing: outgoing.length }
  }))

  // Each geometry assertion has its own result. A failing narrow screen does not
  // suppress screenshots of the remaining screens/breakpoints/themes.
  for (const width of [360, 768, 1024, 1440]) for (const theme of ['light', 'dark']) {
    if (process.env.QA_ONLY && !TABS.some((_, index) => new RegExp(process.env.QA_ONLY).test(`visual: ${SLUGS[index]} ${width} ${theme}`))) continue
    let s, setupError
    try { s = await createSession({ width, theme }); await u.profile(s.page); await u.addSleep(s.page); await u.setTheme(s.page, theme) }
    catch (error) { setupError = error }
    try {
      for (let index = 0; index < TABS.length; index++) await test(`visual: ${SLUGS[index]} ${width} ${theme}`, async () => {
        if (setupError) throw setupError
        s.name = `visual ${SLUGS[index]} ${width} ${theme}`
        await u.tab(s.page, TABS[index])
        await s.page.evaluate(() => { for (const el of document.querySelectorAll('*')) if (el.scrollHeight > el.clientHeight && ['auto', 'scroll'].includes(getComputedStyle(el).overflowY)) el.scrollTop = 0 })
        await screenshot(s.page, `${SLUGS[index]}-${width}-${theme}`)
        const geometry = await auditLayout(s.page, SLUGS[index], width, theme)
        assert.equal(await s.page.locator('html').evaluate((el) => el.classList.contains('night')), theme === 'dark')
        return geometry
      })
    } finally { await closeSession(s) }
  }
}
