import { readFile } from 'node:fs/promises'

export function uiHelpers(h) {
  const { assert, visible, poll } = h
  const tab = async (page, label) => {
    const control = page.getByRole('tab', { name: label, exact: true })
    await control.click()
    await poll(() => control.getAttribute('aria-selected'), (value) => value === 'true', `${label} tab selected`)
    await visible(page.getByRole('heading', { name: label, exact: true, level: 1 }))
  }
  const saveProfile = async (page) => {
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await visible(page.getByRole('status').filter({ hasText: /^сохранено$/ }))
    await visible(page.getByRole('button', { name: 'нет изменений', exact: true }))
  }
  const profile = async (page, { birth = '2026-08-01', gestation = '40', edd = '', theme = 'день' } = {}) => {
    await tab(page, 'Настройки')
    await page.getByLabel('Имя', { exact: true }).fill('QA Fixture')
    await page.getByLabel('Дата родов', { exact: true }).fill(birth)
    await page.getByLabel('Срок родов, недель', { exact: true }).fill(gestation)
    await page.getByLabel('ПДР', { exact: true }).fill(edd)
    await page.getByLabel('Подъём', { exact: true }).fill('07:00')
    await page.getByLabel('Отбой', { exact: true }).fill('20:00')
    await page.getByLabel('Метка регрессов', { exact: false }).uncheck()
    await page.getByRole('group', { name: 'Тема', exact: true }).getByRole('button', { name: theme, exact: true }).click()
    await saveProfile(page)
    await tab(page, 'Сейчас')
    await visible(page.getByRole('button', { name: 'Заснул', exact: true }))
  }
  const exportFile = async (page) => {
    await tab(page, 'Настройки')
    const downloadEvent = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Скачать JSON', exact: true }).click()
    const download = await downloadEvent
    assert.match(download.suggestedFilename(), /^rezhim-.*\.json$/)
    assert.equal(await download.failure(), null)
    const file = JSON.parse(await readFile(await download.path(), 'utf8'))
    assert.equal(file.app, 'rezhim'); assert.equal(file.schemaVersion, 1)
    return file
  }
  const importFile = async (page, text, { valid = true } = {}) => {
    await tab(page, 'Настройки')
    const chooserEvent = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Импортировать JSON', exact: true }).click()
    const chooser = await chooserEvent
    await chooser.setFiles({ name: 'qa-synthetic.json', mimeType: 'application/json', buffer: Buffer.from(typeof text === 'string' ? text : JSON.stringify(text)) })
    const dialog = page.getByRole('dialog')
    await visible(dialog.getByRole('heading', { name: 'Заменить данные?', exact: true }))
    await dialog.getByRole('button', { name: 'Заменить', exact: true }).click()
    if (valid) {
      await dialog.waitFor({ state: 'hidden' })
      await visible(page.getByRole('status').filter({ hasText: /^данные импортированы$/ }))
    } else {
      await visible(page.getByText(/файл не читается как JSON|feed: объём — целое число миллилитров/).last())
      await visible(dialog)
      await dialog.getByRole('button', { name: 'Отмена', exact: true }).click()
    }
  }
  const editSleep = async (page, { start, end, kind = 'nap', row = 0 } = {}) => {
    await tab(page, 'Журнал')
    await page.getByRole('group', { name: 'Фильтр записей' }).getByRole('button', { name: 'сон', exact: true }).click()
    await page.locator('main li button').nth(row).click()
    const dialog = page.getByRole('dialog')
    await visible(dialog.getByRole('heading', { name: 'Правка сна', exact: true }))
    if (start !== undefined) await dialog.getByLabel('Начало', { exact: true }).fill(start)
    if (end !== undefined) await dialog.getByLabel('Конец', { exact: true }).fill(end)
    await dialog.getByLabel('Тип', { exact: true }).selectOption(kind)
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const addSleep = async (page, { start = '2026-12-05T08:00', end = '2026-12-05T08:20', kind = 'nap' } = {}) => {
    await tab(page, 'Сейчас')
    await page.getByRole('group', { name: 'Тип сна' }).getByRole('button', { name: kind === 'nap' ? 'дневной сон' : 'ночной сон', exact: true }).click()
    await page.getByRole('button', { name: 'Заснул', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Проснулся', exact: true }))
    await page.clock.fastForward(60_000)
    await page.getByRole('button', { name: 'Проснулся', exact: true }).click()
    await visible(page.getByRole('button', { name: 'Заснул', exact: true }))
    await editSleep(page, { start, end, kind })
  }
  const planRows = (page) => page.locator('main ol li').allTextContents()
  const assertPlan = async (page) => {
    const rows = await page.locator('main ol li').evaluateAll((items) => items.map((el) => ({ range: el.children[0]?.textContent?.trim(), kind: el.children[1]?.textContent?.trim()?.split(' · ')[0], marks: el.children[1]?.textContent?.trim(), duration: el.children[2]?.textContent?.trim(), text: el.textContent?.trim() })))
    const blocks = rows.filter((row) => row.kind !== 'кормление').map((row) => {
      const match = /^(\d\d):(\d\d)(?: (вчера|завтра))?–(\d\d):(\d\d)(?: (вчера|завтра))?$/.exec(row.range || '')
      assert(match, `Unparseable rendered plan interval: ${JSON.stringify(row)}`)
      const axis = (hours, minutes, shift) => Number(hours) * 60 + Number(minutes) + (shift === 'завтра' ? 1440 : shift === 'вчера' ? -1440 : 0)
      return { ...row, start: axis(match[1], match[2], match[3]), end: axis(match[4], match[5], match[6]) }
    })
    assert(blocks.length >= 3, `No actual schedule rendered: ${JSON.stringify(rows)}`)
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index]
      assert(block.end > block.start, `Nonpositive block: ${JSON.stringify(block)}`)
      assert.equal(block.start % 5, 0); assert.equal(block.end % 5, 0)
      if (index) assert.equal(block.start, blocks[index - 1].end, `Gap/overlap in rendered plan: ${JSON.stringify(blocks)}`)
    }
    assert.equal(blocks.reduce((total, block) => total + block.end - block.start, 0), 1440)
    return blocks
  }
  const cleanExport = (file) => { const copy = structuredClone(file); delete copy.exportedAt; return copy }
  const journalRow = (page, text) => page.locator('main li button').filter({ hasText: text })
  const setTheme = async (page, theme) => {
    await tab(page, 'Настройки')
    await page.getByRole('group', { name: 'Тема', exact: true }).getByRole('button', { name: theme === 'dark' ? 'ночь' : 'день', exact: true }).click()
    const save = page.getByRole('button', { name: 'Сохранить', exact: true })
    if (await save.count()) await saveProfile(page)
    await poll(() => page.locator('html').getAttribute('class'), (value) => theme === 'dark' ? value?.includes('night') : !value?.includes('night'), `actual ${theme} theme`)
  }
  return { tab, saveProfile, profile, exportFile, importFile, editSleep, addSleep, planRows, assertPlan, cleanExport, journalRow, setTheme }
}
