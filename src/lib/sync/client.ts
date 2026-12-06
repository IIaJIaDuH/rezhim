import { liveQuery, type Subscription } from 'dexie'
import { SyncStorage, bindingKey, pendingView, type OutboxRow, type StoredSession } from './storage.ts'
import { SyncError, persistedDraftUrl, retryDelayMs, safeError, secureId, throwIfAborted, validateBaseUrl } from './security.ts'
import { assertAuth, assertInvite, assertMembers, assertOperation, assertPull, assertPush } from './validation.ts'
import type { AuthResult, RemoteChange, SafeErrorCode, SyncDataAdapter, SyncDraft, SyncTransport, SyncView } from './types.ts'

export type ClientOptions = {
  storage?: SyncStorage
  adapter?: SyncDataAdapter
  transport?: SyncTransport
  now?: () => number
  makeId?: () => string
  random?: () => number
  online?: () => boolean
}
const BATCH_SIZE = 100
const PULL_INTERVAL = 30_000

export class FamilySyncClient {
  readonly storage: SyncStorage
  private adapter?: SyncDataAdapter
  private transport?: SyncTransport
  private readonly now: () => number
  private readonly makeId: () => string
  private readonly random: () => number
  private readonly online: () => boolean
  private readonly listeners = new Set<() => void>()
  private owner: string | null = null
  private initialized: Promise<void> | null = null
  private flight: Promise<void> | null = null
  private controller: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private subscription: Subscription | null = null
  private attachments = 0
  private refreshNumber = 0
  private actionError: SafeErrorCode | null = null
  private cancelUntil = 0
  private observedGeneration: string | null | undefined
  private operationGeneration: string | null = null
  private readonly auxiliaryRequests = new Map<AbortController, string>()
  private view: SyncView = {
    phase: 'loading', configured: false, connected: false, authorized: false, member: null, familyId: null,
    draft: { baseUrl: '', caregiverName: '' }, pending: [], pendingCount: 0, error: null,
    lastSync: null, nextRetryAt: null, members: [], conflicts: [], invite: null, actionPending: false,
  }
  constructor(options: ClientOptions = {}) {
    this.storage = options.storage ?? new SyncStorage()
    this.adapter = options.adapter
    this.transport = options.transport
    this.now = options.now ?? Date.now
    this.makeId = options.makeId ?? secureId
    this.random = options.random ?? Math.random
    this.online = options.online ?? (() => typeof navigator === 'undefined' || navigator.onLine)
  }
  getSnapshot = (): SyncView => this.view
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private emit(patch: Partial<SyncView>): void {
    this.view = { ...this.view, ...patch }
    this.listeners.forEach((listener) => listener())
  }
  private get configured(): boolean { return !!this.adapter && !!this.transport }
  async initialize(): Promise<void> {
    if (!this.initialized) this.initialized = (async () => {
      try {
        this.owner = this.makeId()
        await this.storage.deviceId(this.makeId)
        await this.refresh()
      } catch { this.emit({ phase: 'error', error: new SyncError('storage').message }) }
    })()
    return this.initialized
  }
  /** Поздняя интеграция DATA/backend; ничего не включает без сохранённого явного подключения. */
  async configure(adapter: SyncDataAdapter, transport: SyncTransport): Promise<void> {
    this.abort()
    if (this.flight) await this.flight.catch(() => {})
    this.actionError = null
    this.adapter = adapter
    this.transport = transport
    await this.initialize()
    await this.refresh()
    this.schedule(0)
  }
  async saveDraft(draft: SyncDraft): Promise<void> {
    const value = { baseUrl: draft.baseUrl.slice(0, 2048), caregiverName: draft.caregiverName.slice(0, 80) }
    // Неоднозначная/incomplete authority не попадает на диск даже до ввода символа @.
    const valid = persistedDraftUrl(value.baseUrl) !== null
    try { await this.storage.saveDraft(value); await this.refresh() } catch (error) { throw safeError(error, 'storage') }
    if (!valid) throw new Error('Адрес API не сохранён: введите полный HTTPS-адрес без логина, пароля, параметров и фрагмента.')
  }
  async refresh(): Promise<void> {
    const version = ++this.refreshNumber
    const [session, draft] = await Promise.all([this.storage.sessions.get('active'), this.storage.draft()])
    const [state, rows] = session ? await Promise.all([
      this.storage.binding(session.binding), this.storage.outbox.where('binding').equals(session.binding).toArray(),
    ]) : [null, [] as OutboxRow[]]
    if (version !== this.refreshNumber) return
    const configured = this.configured
    const generation = session?.generation ?? null
    const generationChanged = this.observedGeneration !== generation
    this.observedGeneration = generation
    if (generationChanged) {
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = null
      if (this.operationGeneration && this.operationGeneration !== generation) this.controller?.abort()
      for (const [controller, activeGeneration] of this.auxiliaryRequests) if (activeGeneration !== generation) controller.abort()
      this.actionError = null
    }
    const isBusy = !generationChanged && (this.view.actionPending || !!this.flight)
    const pending = pendingView(rows, (code) => new SyncError(code).message)
    const due = rows.filter((row) => !row.blocked).map((row) => row.nextAttemptAt)
    if (state?.nextPullAt && state.nextPullAt > this.now()) due.push(state.nextPullAt)
    this.emit({
      configured, connected: configured && !!session, authorized: configured && !!session && !state?.authFailed, draft, member: session?.member ?? null, familyId: session?.familyId ?? null,
      pending, pendingCount: pending.length, lastSync: state?.lastSync ?? null,
      nextRetryAt: due.length ? Math.min(...due) : null, members: state?.members ?? [], conflicts: state?.conflicts ?? [],
      ...(!isBusy ? { phase: !configured ? 'unconfigured' : this.actionError ? 'error' : !session ? 'disconnected' : !this.online() ? 'offline' : state?.lastError ? 'error' : 'idle' } : {}),
      error: !configured ? new SyncError('unconfigured').message : this.actionError ? new SyncError(this.actionError).message : state?.lastError ? new SyncError(state.lastError).message : null,
      ...(generationChanged ? { invite: null } : {}),
    })
    if (generationChanged && session) this.schedule(0)
  }
  /** Hook вызывает attach; нет сети, пока пользователь не создал/присоединил семью. */
  attach(): () => void {
    this.attachments++
    if (this.attachments === 1) {
      if (typeof window !== 'undefined') window.addEventListener('online', this.onOnline)
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility)
      this.subscription = liveQuery(async () => {
        const session = await this.storage.sessions.get('active')
        await this.storage.settings.toArray()
        if (session) { await this.storage.bindings.get(session.binding); await this.storage.outbox.where('binding').equals(session.binding).toArray() }
        return session?.generation ?? null
      }).subscribe({ next: () => { void this.refresh().catch(() => this.storageFailure()) }, error: () => this.storageFailure() })
      void this.initialize().then(() => this.schedule(0))
    }
    return () => {
      this.attachments = Math.max(0, this.attachments - 1)
      if (!this.attachments) {
        if (typeof window !== 'undefined') window.removeEventListener('online', this.onOnline)
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility)
        this.subscription?.unsubscribe(); this.subscription = null
        this.abort()
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = null
      }
    }
  }
  private storageFailure(): void { this.emit({ phase: 'error', error: new SyncError('storage').message }) }
  private onOnline = () => { if (this.view.connected && this.configured) void this.sync(false).catch(() => {}) }
  private onVisibility = () => { if (document.visibilityState === 'visible') this.onOnline() }
  notifyLocalChange = (): void => { this.schedule(0) }
  abort = (): void => {
    this.cancelUntil = this.now() + PULL_INTERVAL
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.controller?.abort()
    for (const controller of this.auxiliaryRequests.keys()) controller.abort()
  }
  private requireConfiguration(): { adapter: SyncDataAdapter; transport: SyncTransport } {
    if (!this.adapter || !this.transport) throw new SyncError('unconfigured')
    return { adapter: this.adapter, transport: this.transport }
  }
  private async current(signal: AbortSignal, generation?: string): Promise<StoredSession> {
    throwIfAborted(signal)
    const session = await this.storage.sessions.get('active')
    if (!session || (generation && session.generation !== generation)) throw new SyncError('aborted')
    return session
  }
  private async authenticated<T>(session: StoredSession, signal: AbortSignal, action: () => Promise<T>, recovery = false): Promise<T> {
    await this.current(signal, session.generation)
    const state = await this.storage.binding(session.binding)
    if (state.authFailed && !recovery) throw new SyncError('auth')
    try { return await action() } catch (error) {
      const clean = safeError(error)
      if (clean.code === 'auth' && !signal.aborted && this.owner) {
        try {
          await this.storage.patchActiveBinding(session, { authFailed: true, lastError: 'auth', nextPullAt: 0 }, {
            signal, owner: this.owner, now: this.now(), lease: 'auth', blockOutbox: true,
          })
        } catch (persistError) {
          // Ответ старой сессии не может блокировать новую; сбой самой БД остаётся видимым.
          if (safeError(persistError).code !== 'aborted') this.storageFailure()
        }
      }
      throw clean
    }
  }
  private async assertNetworkAllowed(session: StoredSession, signal: AbortSignal): Promise<void> {
    await this.current(signal, session.generation)
    if ((await this.storage.binding(session.binding)).authFailed) throw new SyncError('auth')
  }
  private async exclusive(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    await this.initialize()
    if (this.view.actionPending || this.flight) throw new SyncError('busy')
    const controller = new AbortController()
    this.controller = controller
    this.actionError = null
    this.emit({ actionPending: true, phase: 'connecting', error: null })
    try { await action(controller.signal) } catch (error) {
      const clean = safeError(error)
      const active = await this.storage.sessions.get('active')
      if (!this.operationGeneration || active?.generation === this.operationGeneration) {
        this.actionError = clean.code
        this.emit({ error: clean.message, phase: 'error' })
      }
      throw clean
    } finally {
      this.operationGeneration = null
      this.controller = null
      this.emit({ actionPending: false })
      await this.refresh().catch(() => this.storageFailure())
      this.schedule(0)
    }
  }
  async create(input: SyncDraft & { setupToken: string }): Promise<void> {
    return this.authenticate('create', input, input.setupToken)
  }
  async join(input: SyncDraft & { inviteCode: string }): Promise<void> {
    if (!/^\d{6}$/.test(input.inviteCode)) throw new SyncError('invalid')
    return this.authenticate('join', input, input.inviteCode)
  }
  private async authenticate(kind: 'create' | 'join', draft: SyncDraft, secret: string): Promise<void> {
    const { transport } = this.requireConfiguration()
    const baseUrl = validateBaseUrl(draft.baseUrl)
    const name = draft.caregiverName.trim()
    if (!name || name.length > 80 || !secret) throw new SyncError('invalid')
    await this.exclusive(async (signal) => {
      if (await this.storage.sessions.get('active')) throw new SyncError('busy')
      const deviceId = await this.storage.deviceId(this.makeId)
      const common = { baseUrl, name, deviceId, signal }
      const result: AuthResult = kind === 'create' ? await transport.create({ ...common, setupToken: secret }) : await transport.join({ ...common, inviteCode: secret })
      assertAuth(result)
      throwIfAborted(signal)
      const binding = bindingKey(baseUrl, result.familyId)
      await this.storage.transaction('rw', this.storage.sessions, this.storage.bindings, this.storage.settings, async () => {
        if (await this.storage.sessions.get('active')) throw new SyncError('busy')
        const state = await this.storage.binding(binding)
        await this.storage.bindings.put({ ...state, members: [result.member], authFailed: false, lastError: null })
        throwIfAborted(signal)
        await this.storage.sessions.put({ familyId: result.familyId, member: { id: result.member.id, name: result.member.name }, token: result.token, ...(result.serverDeviceId ? { serverDeviceId: result.serverDeviceId } : {}), key: 'active', baseUrl, deviceId, binding, generation: this.makeId() })
        await this.storage.saveDraft({ baseUrl: `${baseUrl}/`, caregiverName: name })
      })
      this.emit({ error: null, invite: null })
    })
  }
  /** Повторная проверка уже сохранённого JWT; не принимает токен из URL или поля UI. */
  async connect(): Promise<void> {
    const { transport } = this.requireConfiguration()
    await this.exclusive(async (signal) => {
      const session = await this.current(signal)
      this.operationGeneration = session.generation
      const result = await this.authenticated(session, signal, () => transport.connect({ session, signal }), true)
      assertMembers(result.members)
      if (!this.owner) throw new SyncError('storage')
      await this.storage.patchActiveBinding(session, { members: result.members, authFailed: false, lastError: null, nextPullAt: 0 }, {
        signal, owner: this.owner, now: this.now(), lease: 'available', recovery: true, resetOutbox: true,
      })
      this.emit({ error: null })
    })
  }
  async disconnect(): Promise<void> {
    this.abort()
    if (this.flight) await this.flight.catch(() => {})
    // Не удаляем локальный журнал/outbox. Накопленное привязано к прежней семье, не уйдёт в другую.
    await this.storage.sessions.delete('active')
    this.actionError = null
    this.emit({ error: null, invite: null, connected: false, member: null, familyId: null })
    await this.refresh()
  }
  async invite(): Promise<void> {
    const { transport } = this.requireConfiguration()
    await this.exclusive(async (signal) => {
      const session = await this.current(signal)
      this.operationGeneration = session.generation
      const invite = await this.authenticated(session, signal, () => transport.invite({ session, signal }))
      assertInvite(invite)
      if (Date.parse(invite.expiresAt) <= this.now()) throw new SyncError('invalid')
      await this.current(signal, session.generation)
      this.emit({ invite, error: null })
    })
  }
  /** Для push runtime: JWT остаётся здесь, состояние/props получают только decoded JSON. */
  async requestAuthenticated<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<T> {
    await this.initialize()
    const { transport } = this.requireConfiguration()
    if (!transport.request || !/^\/v1\/push\/(vapid-public-key|subscription|schedule|cancel|jobs)$/.test(path)) throw new SyncError('invalid')
    const controller = new AbortController()
    const session = await this.current(controller.signal)
    this.auxiliaryRequests.set(controller, session.generation)
    try {
      await this.assertNetworkAllowed(session, controller.signal)
      const result = await this.authenticated(session, controller.signal, () => transport.request!<T>({ session, signal: controller.signal, path, method, body }))
      await this.current(controller.signal, session.generation)
      return result
    } finally {
      this.auxiliaryRequests.delete(controller)
      await this.refresh().catch(() => this.storageFailure())
    }
  }
  async sync(manual = true): Promise<void> {
    await this.initialize()
    this.requireConfiguration()
    if (this.flight) return this.flight
    if (this.view.actionPending) throw new SyncError('busy')
    if (!manual && this.cancelUntil > this.now()) return
    if (manual) this.cancelUntil = 0
    this.actionError = null
    const controller = new AbortController()
    this.controller = controller
    const run = this.run(controller.signal, manual)
    this.flight = run
    try { await run } finally {
      this.flight = null
      if (this.controller === controller) this.controller = null
      this.operationGeneration = null
      await this.refresh().catch(() => this.storageFailure())
      this.scheduleNext()
    }
  }
  private async run(signal: AbortSignal, manual: boolean): Promise<void> {
    const { adapter, transport } = this.requireConfiguration()
    let session: StoredSession | null = null
    let selected: OutboxRow[] = []
    let leased = false
    let pulled = false
    this.emit({ phase: 'syncing' })
    try {
      session = await this.current(signal)
      this.operationGeneration = session.generation
      if (!this.owner || !(await this.storage.acquireLease(this.owner, this.now()))) throw new SyncError('busy')
      leased = true
      const state = await this.storage.binding(session.binding)
      await this.capture(session, signal)
      await this.assertNetworkAllowed(session, signal)
      if (!this.online()) throw new SyncError('offline', true)
      await this.current(signal, session.generation)
      const rows = await this.storage.outbox.where('binding').equals(session.binding).toArray()
      selected = rows.filter((row) => (!row.blocked || (manual && row.errorCode !== 'auth')) && (manual || row.nextAttemptAt <= this.now())).sort((a, b) => a.createdAt - b.createdAt).slice(0, BATCH_SIZE)
      if (selected.length) {
        const operations = selected.map((row) => row.operation)
        await this.assertNetworkAllowed(session, signal)
        const result = await this.authenticated(session, signal, () => transport.push({ session: session!, signal, operations }))
        assertPush(result, operations)
        await this.renew(signal, session)
        if (adapter.acknowledge) await adapter.acknowledge(operations, result, { familyId: session.familyId, deviceId: session.deviceId, member: session.member, signal })
        await this.renew(signal, session)
        await this.storage.transaction('rw', this.storage.outbox, this.storage.sessions, this.storage.bindings, this.storage.leases, async () => {
          await this.current(signal, session!.generation)
          await this.storage.assertLease(this.owner!, this.now())
          if ((await this.storage.bindings.get(session!.binding))?.authFailed) throw new SyncError('auth')
          await this.storage.outbox.bulkDelete(result.acknowledged)
        })
        // Частичный ACK не делает оставшиеся строки «успешными».
        selected = selected.filter((row) => !result.acknowledged.includes(row.operationId))
        if (selected.length) throw new SyncError('server', true)
      }
      if (manual || state.nextPullAt <= this.now()) {
        pulled = true
        let more = true
        for (let page = 0; more && page < 20; page++) {
          await this.renew(signal, session)
          const before = await this.storage.binding(session.binding)
          await this.assertNetworkAllowed(session, signal)
          const result = await this.authenticated(session, signal, () => transport.pull({ session: session!, signal, cursor: before.cursor }))
          assertPull(result, before.cursor)
          // Валидация ВСЕЙ страницы до единственной доменной транзакции.
          result.changes.forEach((change) => adapter.validateRemote(change))
          const fresh: RemoteChange[] = []
          for (const change of result.changes) {
            if (!(await this.storage.receipts.get(JSON.stringify([session.binding, change.operationId])))) fresh.push(change)
          }
          await this.renew(signal, session)
          if (fresh.length || result.conflicts.length) await adapter.applyRemote(fresh, { familyId: session.familyId, deviceId: session.deviceId, member: session.member, signal, conflicts: result.conflicts, members: result.members })
          await this.renew(signal, session)
          await this.storage.transaction('rw', this.storage.bindings, this.storage.receipts, this.storage.sessions, this.storage.leases, async () => {
            await this.current(signal, session!.generation)
            await this.storage.assertLease(this.owner!, this.now())
            const latest = await this.storage.binding(session!.binding)
            if (latest.authFailed) throw new SyncError('auth')
            if (latest.cursor !== before.cursor) throw new SyncError('busy')
            await this.storage.receipts.bulkPut(fresh.map((change) => ({ key: JSON.stringify([session!.binding, change.operationId]), binding: session!.binding, operationId: change.operationId, cursor: change.cursor })))
            const conflicts = new Map(latest.conflicts.map((item) => [item.id, item]))
            result.conflicts.forEach((item) => item.resolvedAt ? conflicts.delete(item.id) : conflicts.set(item.id, item))
            await this.storage.bindings.update(session!.binding, { cursor: result.cursor, members: result.members, conflicts: [...conflicts.values()], pullAttempts: 0, nextPullAt: 0 })
          })
          more = result.hasMore
          if (more && page === 19) throw new SyncError('server', true)
        }
      }
      await this.current(signal, session.generation)
      if (pulled) {
        if (!this.owner) throw new SyncError('storage')
        await this.storage.patchActiveBinding(session, { lastSync: this.now(), pullAttempts: 0, nextPullAt: 0, lastError: null }, {
          signal, owner: this.owner, now: this.now(), lease: 'held',
        })
        this.emit({ phase: 'idle', error: null })
      }
    } catch (error) {
      const clean = safeError(error)
      const staleSession = session && (await this.storage.sessions.get('active'))?.generation !== session.generation
      if (!staleSession && (clean.code === 'aborted' || clean.code === 'busy')) this.actionError = clean.code
      if (session && !signal.aborted && clean.code !== 'busy' && this.owner) {
        try {
          const state = await this.storage.binding(session.binding)
          const attempts = state.pullAttempts + 1
          const delay = Math.max(retryDelayMs(attempts, this.random()), clean.retryAfterMs ?? 0)
          await this.storage.transaction('rw', this.storage.bindings, this.storage.outbox, this.storage.sessions, this.storage.leases, async () => {
            await this.storage.patchActiveBinding(session!, {
              pullAttempts: attempts, lastError: clean.code, nextPullAt: clean.code === 'auth' ? 0 : this.now() + delay,
              ...(clean.code === 'auth' ? { authFailed: true } : {}),
            }, { signal, owner: this.owner!, now: this.now(), lease: clean.code === 'auth' ? 'auth' : 'held', blockOutbox: clean.code === 'auth' })
            for (const row of selected) {
              const current = await this.storage.outbox.get(row.operationId)
              if (!current || current.binding !== session!.binding) continue
              const attempts = current.attempts + 1
              await this.storage.outbox.update(row.operationId, { attempts, errorCode: clean.code, blocked: !clean.retryable, nextAttemptAt: clean.code === 'auth' ? 0 : this.now() + Math.max(retryDelayMs(attempts, this.random()), clean.retryAfterMs ?? 0) })
            }
          })
        } catch (persistError) {
          if (!['busy', 'aborted', 'auth'].includes(safeError(persistError).code)) this.storageFailure()
        }
      }
      if (!staleSession) this.emit({ phase: clean.code === 'offline' ? 'offline' : 'error', error: clean.message })
      throw clean
    } finally { if (leased && this.owner) await this.storage.releaseLease(this.owner) }
  }
  private async renew(signal: AbortSignal, session: StoredSession): Promise<void> {
    await this.current(signal, session.generation)
    if (!this.owner || !(await this.storage.acquireLease(this.owner, this.now()))) throw new SyncError('busy')
  }
  private async capture(session: StoredSession, signal: AbortSignal): Promise<void> {
    const { adapter } = this.requireConfiguration()
    for (let page = 0; page < 100; page++) {
      const before = await this.storage.binding(session.binding)
      const batch = await adapter.readChanges(before.checkpoint, { member: session.member, deviceId: session.deviceId, familyId: session.familyId, signal })
      if (!batch || !Array.isArray(batch.changes) || batch.changes.length > 1000 || typeof batch.hasMore !== 'boolean'
        || !(batch.checkpoint === null || typeof batch.checkpoint === 'string') || (batch.hasMore && batch.checkpoint === before.checkpoint)) throw new SyncError('invalid')
      batch.changes.forEach(assertOperation)
      await this.renew(signal, session)
      await this.storage.transaction('rw', this.storage.bindings, this.storage.outbox, this.storage.sessions, this.storage.leases, async () => {
        await this.current(signal, session.generation)
        await this.storage.assertLease(this.owner!, this.now())
        const state = await this.storage.binding(session.binding)
        if (state.checkpoint !== before.checkpoint) throw new SyncError('busy')
        for (const operation of batch.changes) {
          const existing = await this.storage.outbox.get(operation.operationId)
          if (existing) {
            if (existing.binding !== session.binding || JSON.stringify(existing.operation) !== JSON.stringify(operation)) throw new SyncError('invalid')
          } else {
            await this.storage.outbox.add({ operationId: operation.operationId, binding: session.binding, operation, createdAt: this.now(), attempts: 0, nextAttemptAt: 0, errorCode: null, blocked: false })
          }
        }
        await this.storage.bindings.update(session.binding, { checkpoint: batch.checkpoint })
      })
      if (!batch.hasMore) return
    }
    throw new SyncError('invalid')
  }
  private schedule(delay: number): void {
    if (!this.attachments || !this.configured || !this.view.connected || this.view.error === new SyncError('auth').message) return
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void this.sync(false).catch(() => {})
    }, Math.max(0, delay, this.cancelUntil - this.now()))
  }
  private scheduleNext(): void {
    if (!this.online() || this.view.error === new SyncError('auth').message) return
    const pending = this.view.pending.filter((row) => row.status === 'pending' || row.nextAttemptAt > this.now())
    const nextOperation = pending.length ? Math.min(...pending.map((row) => row.nextAttemptAt)) : null
    const at = this.view.error ? this.view.nextRetryAt ?? this.now() + PULL_INTERVAL : nextOperation ?? this.now() + PULL_INTERVAL
    this.schedule(Math.max(1000, at - this.now()))
  }
}
export function createFamilySyncClient(options: ClientOptions = {}): FamilySyncClient { return new FamilySyncClient(options) }
