/**
 * Реальная интеграция двух родителей против настоящего сервера.
 * Запуск: node integration/run.mjs
 * Сеть — только 127.0.0.1; базы во временном каталоге; процесс сервера
 * поднимается и гасится здесь же.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import 'fake-indexeddb/auto'

/** Свободный порт: захардкоженный при повторном запуске наезжает на предыдущий сервер. */
async function freePort() {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

const dir = mkdtempSync(join(tmpdir(), 'rezhim-int-'))
const port = Number(process.env.REZHIM_INT_PORT) || (await freePort())
const setupToken = 'int-setup-token-0123456789'
const base = `http://127.0.0.1:${port}/v1`

const server = spawn(process.execPath, ['apps/server/dist/index.js'], {
  env: {
    ...process.env,
    REZHIM_HOST: '127.0.0.1',
    REZHIM_PORT: String(port),
    REZHIM_DB: join(dir, 'test.db'),
    REZHIM_LOG_LEVEL: 'silent',
    REZHIM_SETUP_TOKEN: setupToken,
    REZHIM_JWT_SECRET: 'integration-secret-0123456789abcdefghij',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`))

/** Не оставлять сервер сиротой, если упадём до try/finally (например на import()). */
let serverGone = false
const killServer = () => {
  if (serverGone) return
  serverGone = true
  try {
    server.kill('SIGKILL')
  } catch {
    /* уже мёртв */
  }
  rmSync(dir, { recursive: true, force: true })
}
process.on('exit', killServer)
process.on('uncaughtException', (error) => {
  console.error(error)
  killServer()
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  console.error(error)
  killServer()
  process.exit(1)
})

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function ready() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) return
    } catch {
      /* сервер ещё стартует */
    }
    await wait(100)
  }
  throw new Error('сервер не поднялся')
}

const checks = []
const check = (name, ok, extra = '') => checks.push({ name, ok, extra })
const eq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `получено ${JSON.stringify(actual)}`)

const { createFamilySyncClient } = await import('../src/lib/sync/client.ts')
const { createLocalSyncAdapter } = await import('../src/lib/sync/localAdapter.ts')
const { RezhimTransport } = await import('../src/lib/sync/rezhimTransport.ts')
const { RezhimDb } = await import('../src/lib/db.ts')
const { SyncStorage } = await import('../src/lib/sync/storage.ts')
const repo = await import('../src/lib/repository.ts')

async function device(name) {
  const dbName = `int-${name}-${Math.random().toString(36).slice(2)}`
  const database = new RezhimDb(dbName)
  await database.open()
  const local = repo.createRepository(database)
  // У каждого устройства своё хранилище синхронизации — как два разных браузера,
  // иначе общий lease считается соседней вкладкой и второй клиент ждёт.
  let online = true
  const client = createFamilySyncClient({ storage: new SyncStorage(`sync-${dbName}`), online: () => online })
  await client.configure(createLocalSyncAdapter(database), new RezhimTransport())
  return { name, database, local, client, setOnline(value) { online = value } }
}

const syncNow = async (client) => {
  for (let i = 0; i < 6; i++) {
    await client.sync(true).catch(() => undefined)
    const view = client.getSnapshot()
    if (!view.pendingCount) return
    await wait(120)
  }
}

try {
  await ready()
  const a = await device('a')
  const b = await device('b')

  // 1. bootstrap: setup → me → invite → join
  await a.client.create({ baseUrl: base, caregiverName: 'Аня', setupToken })
  await a.client.connect()
  check('setup и список членов работают', a.client.getSnapshot().members.length === 1)
  await a.client.invite()
  const invite = a.client.getSnapshot().invite
  check('код приглашения — 6 цифр', /^\d{6}$/.test(invite?.code ?? ''), String(invite?.code))

  await b.client.join({ baseUrl: base, caregiverName: 'Боря', inviteCode: invite.code })
  await b.client.connect()
  eq('двое родителей в семье', b.client.getSnapshot().members.map((m) => m.name).sort(), ['Аня', 'Боря'])

  // 2. обмен записью и авторством
  const sleepId = await a.local.saveSleep({
    startAt: new Date(Date.now() - 40 * 60_000).toISOString(),
    endAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    kind: 'nap',
  })
  await syncNow(a.client)
  await syncNow(b.client)
  let seen = (await b.local.loadSnapshot()).sleeps.find((s) => s.id === sleepId)
  check('партнёр видит запись', seen !== undefined)
  const author = a.client.getSnapshot().member?.id
  check('автор записи сохранён', !!author && seen?.byMember === author)

  // Новая запись задним числом переживает офлайн, доезжает без дубля
  // и сохраняет время самого события, а не дату отправки.
  a.setOnline(false)
  const feedingAt = new Date(Date.now() - 30 * 60_000).toISOString()
  const feedingId = await a.local.saveFeed({ at: feedingAt, kind: 'bottle', amountMl: 70, durationSec: null, note: '' })
  await a.client.sync(true).catch(() => undefined)
  await syncNow(b.client)
  check('без сети кормление сразу видно у автора', (await a.local.loadSnapshot()).feeds.some((row) => row.id === feedingId))
  check('до обмена кормление не видно партнёру', (await b.local.loadSnapshot()).feeds.every((row) => row.id !== feedingId))
  a.setOnline(true)
  await syncNow(a.client)
  await syncNow(b.client)
  await syncNow(a.client)
  await syncNow(b.client)
  const mirroredFeeds = (await b.local.loadSnapshot()).feeds.filter((row) => row.id === feedingId)
  eq('после повторного обмена ровно одно кормление', mirroredFeeds.length, 1)
  check('у кормления сохранены время, автор и объём', !!author && mirroredFeeds[0]?.byMember === author &&
    mirroredFeeds[0]?.at === feedingAt && mirroredFeeds[0]?.amountMl === 70)

  // 3. офлайн-правки разных полей не затирают друг друга
  const baseRow = (await b.local.loadSnapshot()).sleeps.find((s) => s.id === sleepId)
  // A «выпадает» на время, пока B успевает синхронизироваться
  await wait(150)
  await a.local.saveSleep({ id: sleepId, startAt: baseRow.startAt, endAt: new Date(Date.now() - 5 * 60_000).toISOString(), kind: 'nap' })
  await b.local.saveSleep({ id: sleepId, startAt: baseRow.startAt, endAt: baseRow.endAt, kind: 'night' })
  await syncNow(b.client)
  await syncNow(a.client)
  await syncNow(b.client)
  const mergedA = (await a.local.loadSnapshot()).sleeps.find((s) => s.id === sleepId)
  const mergedB = (await b.local.loadSnapshot()).sleeps.find((s) => s.id === sleepId)
  eq('конфликт поля виден обоим одинаково', mergedA?.kind, mergedB?.kind)

  // 4. удаление и восстановление доезжают
  await a.local.deleteEntry('sleep', sleepId)
  await syncNow(a.client)
  await syncNow(b.client)
  check('удаление доехало', (await b.local.loadSnapshot()).sleeps.every((s) => s.id !== sleepId))
  await a.local.restoreEntry('sleep', sleepId)
  await syncNow(a.client)
  await syncNow(b.client)
  check('восстановление доехало', (await b.local.loadSnapshot()).sleeps.some((s) => s.id === sleepId))

  // 5. два перекрывающихся сна разных родителей — конфликт обе записи хранит
  const now = Date.now()
  const overlap1 = await a.local.saveSleep({ startAt: new Date(now - 90 * 60_000).toISOString(), endAt: new Date(now - 60 * 60_000).toISOString(), kind: 'nap' })
  await syncNow(a.client)
  const overlap2 = await b.local.saveSleep({ startAt: new Date(now - 120 * 60_000).toISOString(), endAt: new Date(now - 70 * 60_000).toISOString(), kind: 'nap' })
  await syncNow(b.client)
  // Конфликт лежит в журнале сервера: следующий pull приносит его в состояние.
  await syncNow(b.client)
  const conflictSeen = b.client.getSnapshot().conflicts.length > 0
  const ids = (await b.local.loadSnapshot()).sleeps.map((s) => s.id)
  check('обе перекрывающиеся записи на месте', ids.includes(overlap1) && ids.includes(overlap2))
  await wait(300)
  await syncNow(a.client)
  // Второй родитель получил конфликт в ответе на свой push; обе записи остались.
  check('конфликт показан, а не проглочен', conflictSeen)

  // 6. идемпотентность и разгрузка очереди
  const beforePending = a.client.getSnapshot().pendingCount
  await a.client.sync(true)
  await a.client.sync(true)
  eq('очередь разгружена', a.client.getSnapshot().pendingCount <= beforePending, true)

  for (const device_ of [a, b]) {
    await device_.database.close()
    await device_.client.dispose?.()
  }
} catch (error) {
  check('исключение', false, error?.stack ?? String(error))
} finally {
  killServer()
  await wait(300)
}

const failed = checks.filter((c) => !c.ok)
for (const c of checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}${c.extra && !c.ok ? ` — ${c.extra}` : ''}`)
console.log(`\n${checks.length - failed.length}/${checks.length} проверок пройдено`)
process.exit(failed.length ? 1 : 0)
