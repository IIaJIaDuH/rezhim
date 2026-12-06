import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import FamilySyncPanel from '../../components/FamilySyncPanel.tsx'
import { FamilySyncClient } from './client.ts'
import { SyncStorage, bindingKey, type BindingState } from './storage.ts'
import { HttpSyncTransport, type HttpBinding } from './transport.ts'
import type { AuthResult, ChangeBatch, Invite, PullResult, PushResult, RemoteChange, SyncDataAdapter, SyncMember, SyncOperation } from './types.ts'

// This is an explicit test-only wire contract, not a claim about the backend's endpoints.
const decode = <T>(value: unknown): T => value as T
const binding: HttpBinding = {
  name: 'test-fixture-only',
  create: (input) => ({ path: '/test-contract/create', method: 'POST', body: { name: input.name, deviceId: input.deviceId, setupToken: input.setupToken }, decode: decode<AuthResult> }),
  join: (input) => ({ path: '/test-contract/join', method: 'POST', body: { name: input.name, deviceId: input.deviceId, code: input.inviteCode }, decode: decode<AuthResult> }),
  connect: () => ({ path: '/test-contract/members', method: 'GET', decode: decode<{ members: SyncMember[] }> }),
  invite: () => ({ path: '/test-contract/invite', method: 'POST', body: {}, decode: decode<Invite> }),
  push: (operations) => ({ path: '/test-contract/push', method: 'POST', body: { operations }, decode: decode<PushResult> }),
  pull: (cursor) => ({ path: '/test-contract/pull', method: 'GET', query: { cursor }, decode: decode<PullResult> }),
}
const member = { id: 'member-1', name: 'Родитель' }
const partner = { id: 'member-2', name: 'Второй родитель' }
const at = '2026-12-05T12:00:00.000Z'
const operation = (id = 'op-1'): SyncOperation => ({ operationId: id, entity: 'sleep', entityId: 'sleep-1', updatedAt: at, deletedAt: null, fields: { startAt: at, endAt: null, kind: 'nap' } })
const remote = (id: string, cursor: number): RemoteChange => ({ ...operation(id), cursor, author: partner })
class JournalAdapter implements SyncDataAdapter {
  readonly local: SyncOperation[] = []
  readonly applied = new Map<string, RemoteChange>()
  transactions = 0
  async readChanges(checkpoint: string | null): Promise<ChangeBatch> {
    return { changes: this.local.slice(Number(checkpoint ?? 0)), checkpoint: String(this.local.length), hasMore: false }
  }
  validateRemote(change: RemoteChange): void {
    if (change.entity === 'sleep' && change.fields.kind !== 'nap' && change.fields.kind !== 'night') throw new Error('domain invalid; private payload must not escape')
  }
  async applyRemote(changes: readonly RemoteChange[], context: { signal: AbortSignal }): Promise<void> {
    if (context.signal.aborted) throw new Error('aborted')
    this.transactions++
    for (const change of changes) this.applied.set(change.operationId, change)
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
/** Scheduler gate at the injected persistence boundary; every value/transaction is still real IndexedDB. */
class GateStorage extends SyncStorage {
  private gate: ReturnType<typeof this.holdNextBinding> | null = null
  holdNextBinding() {
    const entered = deferred<void>(); const release = deferred<void>()
    const gate = { entered, release }
    this.gate = gate
    return gate
  }
  override async binding(key: string): Promise<BindingState> {
    const result = await super.binding(key)
    const gate = this.gate
    if (gate) { this.gate = null; gate.entered.resolve(); await gate.release.promise }
    return result
  }
}
type Fixture = ReturnType<typeof fixture>
let databaseIndex = 0
const databases: SyncStorage[] = []
const detachments: Array<() => void> = []
function fixture(Storage: typeof SyncStorage = SyncStorage) {
  const storage = new Storage(`sync-test-${++databaseIndex}`); databases.push(storage)
  const adapter = new JournalAdapter()
  const env = {
    online: true, now: 100_000, requests: [] as string[], pushes: [] as SyncOperation[][],
    serverApplied: new Set<string>(), pushFailures: 0, unauthorized: false,
    pull: { cursor: 0, changes: [], hasMore: false, members: [member, partner], conflicts: [] } as PullResult,
    pullWait: null as null | (() => Promise<Response>),
    membersWait: null as null | (() => Promise<Response>),
  }
  const fetcher: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)); env.requests.push(url.pathname)
    const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
    if (env.unauthorized) return respond({ error: 'private-device-token' }, 401)
    if (url.pathname === '/test-contract/create' || url.pathname === '/test-contract/join') return respond({ token: 'private-device-token', familyId: 'family-1', member })
    if (url.pathname === '/test-contract/members') return env.membersWait ? env.membersWait() : respond({ members: [member, partner] })
    if (url.pathname === '/test-contract/invite') return respond({ code: '123456', expiresAt: new Date(env.now + 86400000).toISOString(), createdBy: member })
    if (url.pathname === '/test-contract/push') {
      const operations = (JSON.parse(String(init?.body)) as { operations: SyncOperation[] }).operations
      env.pushes.push(operations)
      operations.forEach((operation) => env.serverApplied.add(operation.operationId))
      if (env.pushFailures-- > 0) return respond({ error: 'ACK lost after commit' }, 503)
      return respond({ acknowledged: operations.map((operation) => operation.operationId) })
    }
    if (url.pathname === '/test-contract/pull') return env.pullWait ? env.pullWait() : respond(env.pull)
    return respond({}, 404)
  }
  const transport = new HttpSyncTransport(binding, { fetch: fetcher })
  let id = 0
  const makeClient = (store = storage) => new FamilySyncClient({ storage: store, adapter, transport, online: () => env.online, now: () => env.now, random: () => 0, makeId: () => `device-or-generation-${++id}` })
  return { storage, adapter, env, transport, makeClient, client: makeClient() }
}
async function create(f: Fixture) {
  await f.client.create({ baseUrl: 'https://glazkam.ru', caregiverName: 'Родитель', setupToken: 'setup-private-once' })
}
afterEach(async () => {
  detachments.splice(0).forEach((detach) => detach())
  const stores = databases.splice(0)
  stores.forEach((storage) => storage.close())
  for (const storage of stores) await storage.delete()
})

describe('устойчивая очередь и курсор', () => {
  it('сохраняет очередь и deviceId после закрытия БД в самолётном режиме', async () => {
    const f = fixture(); await create(f)
    f.adapter.local.push(operation()); f.env.online = false
    await expect(f.client.sync()).rejects.toMatchObject({ code: 'offline' })
    const deviceId = await f.storage.deviceId()
    expect(f.client.getSnapshot().pendingCount).toBe(1)
    expect(f.env.pushes).toHaveLength(0)
    f.storage.close()
    const reopened = new SyncStorage(f.storage.name); databases.push(reopened)
    const client = f.makeClient(reopened); await client.initialize()
    expect(await reopened.deviceId()).toBe(deviceId)
    expect(client.getSnapshot().pendingCount).toBe(1)
    f.env.online = true; await client.sync()
    expect(client.getSnapshot().pendingCount).toBe(0)
    expect(f.env.pushes[0]?.[0]?.operationId).toBe('op-1')
  })
  it('две попытки используют тот же operationId, повтор не создаёт вторую запись', async () => {
    const f = fixture(); await create(f); f.adapter.local.push(operation()); f.env.pushFailures = 1
    await expect(f.client.sync()).rejects.toMatchObject({ code: 'server' })
    expect(f.client.getSnapshot().pending[0]).toMatchObject({ attempts: 1, status: 'error', nextAttemptAt: 101000 })
    f.env.now = 101000; await f.client.sync(false)
    expect(f.env.pushes.map((batch) => batch[0]?.operationId)).toEqual(['op-1', 'op-1'])
    expect(f.env.serverApplied.size).toBe(1)
    expect(f.client.getSnapshot().pendingCount).toBe(0)
  })
  it('не двигает курсор и не применяет ни одной записи частично испорченной страницы', async () => {
    const f = fixture(); await create(f)
    const bad = { ...remote('remote-2', 2), fields: { kind: 'invalid' } } as unknown as RemoteChange
    f.env.pull = { ...f.env.pull, cursor: 2, changes: [remote('remote-1', 1), bad] }
    await expect(f.client.sync()).rejects.toMatchObject({ code: 'invalid' })
    expect(f.adapter.transactions).toBe(0)
    expect(f.adapter.applied.size).toBe(0)
    expect((await f.storage.binding(bindingKey('https://glazkam.ru', 'family-1'))).cursor).toBe(0)
    expect(await f.storage.receipts.count()).toBe(0)
    expect(f.client.getSnapshot().lastSync).toBeNull()
  })
  it('отклоняет регресс курсора и неверный порядок до доменной транзакции', async () => {
    const f = fixture(); await create(f)
    f.env.pull = { ...f.env.pull, cursor: 2, changes: [remote('remote-2', 2), remote('remote-1', 1)] }
    await expect(f.client.sync()).rejects.toMatchObject({ code: 'invalid' })
    expect(f.adapter.applied.size).toBe(0)
  })
  it('применяет корректную страницу с именем автора и сохраняет серверный курсор', async () => {
    const f = fixture(); await create(f)
    f.env.pull = { ...f.env.pull, cursor: 7, changes: [remote('remote-1', 7)] }
    await f.client.sync()
    expect(f.adapter.applied.get('remote-1')?.author.name).toBe('Второй родитель')
    expect((await f.storage.binding(bindingKey('https://glazkam.ru', 'family-1'))).cursor).toBe(7)
    expect(f.client.getSnapshot().lastSync).toBe(100000)
    f.env.pull = { ...f.env.pull, changes: [] }; await f.client.sync()
    expect(f.adapter.transactions).toBe(1)
  })
  it('не повторяет отправку до срока backoff при автоматическом запуске', async () => {
    const f = fixture(); await create(f); f.adapter.local.push(operation()); f.env.pushFailures = 1
    await expect(f.client.sync()).rejects.toMatchObject({ code: 'server' })
    const requests = f.env.requests.length
    f.env.now = 100500; await f.client.sync(false)
    expect(f.env.requests.length).toBe(requests)
    expect(f.client.getSnapshot().lastSync).toBeNull()
    expect(f.client.getSnapshot().pending[0]?.attempts).toBe(1)
  })
  it('401 сохраняет очередь без JWT в ошибке и блокирует автоматические повторы', async () => {
    const f = fixture(); await create(f); f.adapter.local.push(operation()); f.env.unauthorized = true
    await expect(f.client.sync()).rejects.toMatchObject({ code: 'auth' })
    const publicState = JSON.stringify(f.client.getSnapshot())
    expect(publicState).not.toContain('private-device-token')
    expect(publicState).not.toContain('setup-private-once')
    expect(f.client.getSnapshot().pendingCount).toBe(1)
    expect(f.client.getSnapshot().pending[0]?.status).toBe('error')
    const requests = f.env.requests.length; f.env.now += 10000
    await expect(f.client.sync(false)).rejects.toMatchObject({ code: 'auth' })
    expect(f.env.requests.length).toBe(requests)
    expect(JSON.stringify(await f.storage.settings.toArray())).not.toContain('setup-private-once')
    await f.client.disconnect()
    expect(await f.storage.sessions.count()).toBe(0)
    expect(await f.storage.outbox.count()).toBe(1)
  })
  it('отмена pull не меняет курсор, и наружу не выходит сырой network error', async () => {
    const f = fixture(); await create(f)
    let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve })
    f.env.pullWait = async () => { entered(); return new Promise<Response>(() => {}) }
    const running = f.client.sync().catch((error: unknown) => error)
    await ready; f.client.abort()
    expect(await running).toMatchObject({ code: 'aborted' })
    expect((await f.storage.binding(bindingKey('https://glazkam.ru', 'family-1'))).cursor).toBe(0)
  })
  it('без адаптера не создаёт ложного подключения и не делает запросы', async () => {
    const f = fixture()
    const client = new FamilySyncClient({ storage: f.storage, transport: f.transport, makeId: () => 'device-1' })
    await client.initialize()
    await expect(client.create({ baseUrl: 'https://glazkam.ru', caregiverName: 'Родитель', setupToken: 'private' })).rejects.toMatchObject({ code: 'unconfigured' })
    expect(client.getSnapshot().connected).toBe(false)
    expect(client.getSnapshot().phase).toBe('unconfigured')
    expect(f.env.requests).toHaveLength(0)
  })
  it('lease не даёт второй вкладке одновременно менять cursor и отправлять очередь', async () => {
    const f = fixture(); await create(f)
    let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve })
    f.env.pullWait = async () => { entered(); return new Promise<Response>(() => {}) }
    const first = f.client.sync().catch((error: unknown) => error)
    await ready
    const otherStore = new SyncStorage(f.storage.name); databases.push(otherStore)
    const other = f.makeClient(otherStore); await other.initialize()
    await expect(other.sync()).rejects.toMatchObject({ code: 'busy' })
    expect(f.env.requests.filter((path) => path === '/test-contract/pull')).toHaveLength(1)
    f.client.abort(); await first
    f.env.pullWait = null
    await other.sync()
    expect(await otherStore.leases.count()).toBe(0)
  })
  it('сохраняет tombstone и серверные конфликты, не выдумывает TTL приглашения', async () => {
    const f = fixture(); await create(f)
    const deleted = { ...remote('deleted-1', 1), deletedAt: at }
    f.env.pull = { ...f.env.pull, cursor: 1, changes: [deleted], conflicts: [{ id: 'conflict-1', entity: 'sleep', entityIds: ['sleep-1', 'sleep-2'], message: 'time overlap', authors: [member, partner] }] }
    await f.client.sync()
    expect(f.adapter.applied.get('deleted-1')?.deletedAt).toBe(at)
    expect(f.client.getSnapshot().conflicts[0]?.authors[1]?.name).toBe(partner.name)
    await f.client.invite()
    expect(f.client.getSnapshot().invite?.expiresAt).toBe('1970-01-02T00:01:40.000Z')
  })
  it('не меняет текущую сессию на другую семью без явного отключения', async () => {
    const f = fixture(); await create(f); const requests = f.env.requests.length
    await expect(f.client.join({ baseUrl: 'https://other.example', caregiverName: 'Другой', inviteCode: '123456' })).rejects.toMatchObject({ code: 'busy' })
    expect((await f.storage.sessions.get('active'))?.baseUrl).toBe('https://glazkam.ru')
    expect(f.env.requests.length).toBe(requests)
  })
  it('сохраняет проверенный несекретный черновик, но не включает облако', async () => {
    const f = fixture(); await f.client.initialize()
    await f.client.saveDraft({ baseUrl: 'https://glazkam.ru/api', caregiverName: 'Мама' })
    const otherStore = new SyncStorage(f.storage.name); databases.push(otherStore)
    const other = f.makeClient(otherStore); await other.initialize()
    expect(other.getSnapshot().draft).toEqual({ baseUrl: 'https://glazkam.ru/api', caregiverName: 'Мама' })
    expect(other.getSnapshot().connected).toBe(false)
    expect(f.env.requests).toHaveLength(0)
  })
  it('connect не перетирает cursor/checkpoint другой вкладки после deferred чтения', async () => {
    const f = fixture(); await create(f)
    const gated = new GateStorage(f.storage.name); databases.push(gated)
    const other = f.makeClient(gated); await other.initialize()
    const gate = gated.holdNextBinding()
    const connecting = other.connect()
    await gate.entered.promise
    f.adapter.local.push(operation())
    f.env.pull = { ...f.env.pull, cursor: 1, changes: [remote('remote-1', 1)] }
    await f.client.sync()
    const before = await f.storage.binding(bindingKey('https://glazkam.ru', 'family-1'))
    expect(before).toMatchObject({ cursor: 1, checkpoint: '1' })
    gate.release.resolve(); await connecting
    const after = await f.storage.binding(before.binding)
    expect(after.cursor).toBe(1)
    expect(after.checkpoint).toBe('1')
    expect(after.lastSync).toBe(before.lastSync)
  })
  it('ошибка старого worker после expiry lease не откатывает успешный cursor/checkpoint/lastSync', async () => {
    const f = fixture(GateStorage); await create(f)
    const otherStore = new SyncStorage(f.storage.name); databases.push(otherStore)
    const other = f.makeClient(otherStore); await other.initialize()
    const entered = deferred<void>(); const response = deferred<Response>()
    f.env.pullWait = async () => { entered.resolve(); return response.promise }
    const running = f.client.sync().catch((error: unknown) => error)
    await entered.promise
    const gate = (f.storage as GateStorage).holdNextBinding()
    response.reject(new Error('simulated connection lost'))
    await gate.entered.promise
    f.env.now += 61000
    f.env.pullWait = null
    f.adapter.local.push(operation())
    f.env.pull = { ...f.env.pull, cursor: 1, changes: [remote('remote-1', 1)] }
    await other.sync()
    const before = await otherStore.binding(bindingKey('https://glazkam.ru', 'family-1'))
    expect(before).toMatchObject({ cursor: 1, checkpoint: '1', lastSync: 161000, lastError: null })
    gate.release.resolve()
    expect(await running).toMatchObject({ code: 'network' })
    const after = await otherStore.binding(before.binding)
    expect(after).toEqual(before)
  })
  it('старая releaseLease не освобождает активную аренду другого владельца', async () => {
    const f = fixture()
    expect(await f.storage.acquireLease('first', 0)).toBe(true)
    expect(await f.storage.acquireLease('second', 61000)).toBe(true)
    await f.storage.releaseLease('first')
    expect(await f.storage.leases.get('sync')).toMatchObject({ owner: 'second', expiresAt: 121000 })
  })
  it('вкладка, открытая без сессии, сама начинает обмен после cross-tab подключения', async () => {
    const f = fixture(); await f.client.initialize()
    const otherStore = new SyncStorage(f.storage.name); databases.push(otherStore)
    const other = f.makeClient(otherStore); await other.initialize()
    const pulled = deferred<void>()
    f.env.pullWait = async () => {
      pulled.resolve()
      return new Response(JSON.stringify(f.env.pull), { status: 200 })
    }
    detachments.push(other.attach())
    await create(f)
    await pulled.promise
    await other.sync()
    expect(other.getSnapshot().connected).toBe(true)
    expect(f.env.requests.filter((path) => path === '/test-contract/pull')).toHaveLength(1)
  })
  it('cross-tab отключение очищает transient invite и останавливает активный pull', async () => {
    const f = fixture(); await create(f)
    const otherStore = new SyncStorage(f.storage.name); databases.push(otherStore)
    const other = f.makeClient(otherStore); await other.initialize(); await other.invite()
    expect(other.getSnapshot().invite?.code).toBe('123456')
    const entered = deferred<void>()
    f.env.pullWait = async () => { entered.resolve(); return new Promise<Response>(() => {}) }
    detachments.push(other.attach())
    await entered.promise
    const running = other.sync().catch((error: unknown) => error)
    const disconnected = deferred<void>()
    const unsubscribe = other.subscribe(() => { if (!other.getSnapshot().connected) disconnected.resolve() })
    await f.client.disconnect(); await disconnected.promise
    expect(await running).toMatchObject({ code: 'aborted' })
    unsubscribe()
    expect(other.getSnapshot().invite).toBeNull()
    expect(other.getSnapshot().connected).toBe(false)
  })
  it('поздний 401 старой generation не блокирует новую сессию другой вкладки', async () => {
    const f = fixture(); await create(f)
    const entered = deferred<void>(); const response = deferred<Response>()
    f.env.membersWait = async () => { entered.resolve(); return response.promise }
    const connecting = f.client.connect().catch((error: unknown) => error)
    await entered.promise
    const otherStore = new SyncStorage(f.storage.name); databases.push(otherStore)
    const other = f.makeClient(otherStore); await other.initialize(); await other.disconnect()
    await other.create({ baseUrl: 'https://glazkam.ru', caregiverName: 'Родитель', setupToken: 'new-setup-token' })
    response.resolve(new Response('{}', { status: 401 }))
    expect(await connecting).toMatchObject({ code: 'auth' })
    const state = await otherStore.binding(bindingKey('https://glazkam.ru', 'family-1'))
    expect(state.authFailed).toBe(false)
    expect(state.lastError).toBeNull()
    expect(other.getSnapshot().connected).toBe(true)
  })
  it.each(['connect', 'invite'] as const)('401 в %s сохраняет authFailed после reload и запрещает автоматический HTTP', async (action) => {
    const f = fixture(); await create(f); f.env.unauthorized = true
    await expect(f.client[action]()).rejects.toMatchObject({ code: 'auth' })
    const state = await f.storage.binding(bindingKey('https://glazkam.ru', 'family-1'))
    expect(state.authFailed).toBe(true)
    expect(state.lastError).toBe('auth')
    f.env.unauthorized = false
    const count = f.env.requests.length
    const reopened = new SyncStorage(f.storage.name); databases.push(reopened)
    const client = f.makeClient(reopened); await client.initialize()
    f.env.now += 60000
    await expect(client.sync(false)).rejects.toMatchObject({ code: 'auth' })
    expect(f.env.requests).toHaveLength(count)
    await client.connect()
    await client.sync(false)
    expect((await reopened.binding(bindingKey('https://glazkam.ru', 'family-1'))).authFailed).toBe(false)
    expect(f.env.requests.length).toBeGreaterThan(count)
  })
  it('посимвольный ввод credential URL никогда не сохраняет user/password до символа @', async () => {
    const f = fixture(); await f.client.initialize()
    const input = 'https://user:password@glazkam.ru'
    for (let i = 1; i <= input.length; i++) {
      await f.client.saveDraft({ baseUrl: input.slice(0, i), caregiverName: 'Мама' }).catch(() => {})
      const stored = (await f.storage.settings.get('baseUrl'))?.value ?? ''
      expect(stored).not.toContain('password')
      expect(stored).not.toContain('user:')
    }
    expect((await f.storage.settings.get('caregiverName'))?.value).toBe('Мама')
  })
  it('не сохраняет числовой password, похожий на port, до закрытия authority слешем', async () => {
    const f = fixture(); await f.client.initialize()
    await expect(f.client.saveDraft({ baseUrl: 'https://user.example:12345', caregiverName: 'Мама' })).rejects.toThrow('Адрес API')
    expect(JSON.stringify(await f.storage.settings.toArray())).not.toContain('12345')
    await f.client.saveDraft({ baseUrl: 'http://localhost:8080/', caregiverName: 'Мама' })
    expect((await f.storage.draft()).baseUrl).toBe('http://localhost:8080/')
  })
  it('панель держит ввод URL с числовым password только в React до проверки полного адреса', async () => {
    const f = fixture(); await f.client.initialize()
    await f.client.saveDraft({ baseUrl: 'https://glazkam.ru', caregiverName: 'Мама' })
    const node = document.createElement('div'); document.body.append(node)
    const root = createRoot(node)
    const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const previous = environment.IS_REACT_ACT_ENVIRONMENT
    environment.IS_REACT_ACT_ENVIRONMENT = true
    try {
      await act(async () => { root.render(createElement(FamilySyncPanel, { client: f.client })) })
      const input = node.querySelector<HTMLInputElement>('input[type="url"]')!
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      const raw = 'https://user.example:12345@glazkam.ru'
      await act(async () => {
        for (let i = 1; i <= raw.length; i++) {
          setValue.call(input, raw.slice(0, i))
          input.dispatchEvent(new Event('input', { bubbles: true }))
          expect((await f.storage.settings.get('baseUrl'))?.value).toBe('https://glazkam.ru')
        }
      })
      await act(async () => { root.render(createElement(FamilySyncPanel, { client: f.client })) })
      expect(input.value).toBe(raw)
      await act(async () => {
        input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
        await f.client.refresh()
      })
      await act(async () => {
        expect(JSON.stringify(await f.storage.settings.toArray())).not.toContain('12345')
        expect((await f.storage.settings.get('baseUrl'))?.value).toBe('https://glazkam.ru')
      })
    } finally {
      await act(async () => root.unmount())
      node.remove(); environment.IS_REACT_ACT_ENVIRONMENT = previous
    }
  })
  it('удаляет legacy credential/неоднозначные черновики при чтении', async () => {
    const f = fixture()
    await f.storage.settings.put({ key: 'baseUrl', value: 'https://user:password' })
    await f.client.initialize()
    expect(f.client.getSnapshot().draft.baseUrl).toBe('')
    expect(JSON.stringify(await f.storage.settings.toArray())).not.toContain('password')
  })
  it('JWT лежит только в отдельной сессии, а черновик не принимает credential URL', async () => {
    const f = fixture(); await create(f)
    await expect(f.client.saveDraft({ baseUrl: 'https://name:secret@glazkam.ru', caregiverName: 'Родитель' })).rejects.toThrow('Адрес API')
    expect(JSON.stringify(await f.storage.settings.toArray())).not.toContain('secret')
    expect((await f.storage.sessions.get('active'))?.token).toBe('private-device-token')
    await f.client.invite()
    expect(f.client.getSnapshot().invite).toMatchObject({ code: '123456', createdBy: member })
  })
})
