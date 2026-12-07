import { db as defaultDb, markRemoteWrites, SETTINGS_CHILD_KEY, LEGACY_BIRTH_KEY, LEGACY_EDD_KEY, type RezhimDb, type SleepRecord } from '../db.ts'
import { isIsoDateTime, localTz, uuidv4, type ChildSettings, type DiaperRow, type FeedRow, type RevisionRow } from '@rezhim/core/model.ts'
import { flatten, pickData, same, unflatten, validateData, validateRemoteSnapshot } from './domain.ts'
import { SyncError, throwIfAborted } from './security.ts'
import type { ChangeBatch, PushResult, RemoteChange, SyncConflict, SyncDataAdapter, SyncEntity, SyncMember, SyncOperation } from './types.ts'

type Flat = Record<string, unknown>
type EntityState = { observed: Flat; serverRev: number; appliedRev: number; clocks?: RemoteChange['fieldClocks'] }
type JournalEntry = { seq: number; operation: SyncOperation; acknowledged: boolean }
type LocalState = { version: 1; nextSeq: number; lastAuditSeq: number; entities: Record<string, EntityState>; journal: JournalEntry[]; applied: Record<string, true> }
type Context = { familyId: string; deviceId: string; member: SyncMember; signal: AbortSignal }
const freshState = (): LocalState => ({ version: 1, nextSeq: 0, lastAuditSeq: 0, entities: {}, journal: [], applied: {} })
const entityKey = (entity: SyncEntity, id: string) => `${entity}:${id}`
const stateKey = (context: Pick<Context, 'deviceId' | 'familyId'>) => `sync:local:${context.deviceId}:${context.familyId}`
const asRecord = (value: object) => value as Record<string, unknown>
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** DATA transaction journal. Секретов нет: UUID/снимки/field patches; JWT остаётся только в rezhim-sync. */
export class LocalSyncAdapter implements SyncDataAdapter {
  constructor(readonly database: RezhimDb = defaultDb, private readonly now: () => number = Date.now, private readonly makeId: () => string = uuidv4) {}
  private async readState(context: Pick<Context, 'deviceId' | 'familyId'>): Promise<LocalState> {
    const row = await this.database.settings.get(stateKey(context))
    if (!row) return freshState()
    try {
      const state = JSON.parse(row.value) as LocalState
      if (state.version !== 1 || !Number.isSafeInteger(state.nextSeq) || !Array.isArray(state.journal) || !state.entities || !state.applied) throw new Error()
      return state
    } catch { throw new SyncError('storage') }
  }
  private saveState(state: LocalState, context: Pick<Context, 'deviceId' | 'familyId'>): Promise<unknown> {
    return this.database.settings.put({ key: stateKey(context), value: JSON.stringify(state) })
  }
  private track(state: LocalState, entity: SyncEntity, id: string, source: Record<string, unknown>, at: string, tz: string): void {
    const data = pickData(entity, source)
    validateData(entity, data)
    const deletedAt = entity === 'child' ? null : source.deletedAt ?? null
    if (!(deletedAt === null || isIsoDateTime(deletedAt)) || !isIsoDateTime(at)) throw new SyncError('invalid')
    const key = entityKey(entity, id)
    const prior = state.entities[key]
    const flat = { ...flatten(data), deletedAt }
    const changed = Object.fromEntries(Object.entries(flat).filter(([field, value]) => !prior || !same(prior.observed[field], value)))
    const touchesDeletion = Object.hasOwn(changed, 'deletedAt') && entity !== 'child'
    delete changed.deletedAt
    if (Object.keys(changed).length || touchesDeletion) {
      const operation = {
        operationId: this.makeId(), entity, entityId: id, fields: unflatten(changed),
        updatedAt: at, tz, baseRev: prior?.serverRev ?? 0, create: !prior,
        ...(touchesDeletion ? { deletedAt } : {}),
      } as SyncOperation
      state.journal.push({ seq: ++state.nextSeq, operation, acknowledged: false })
    }
    state.entities[key] = { observed: clone(flat), serverRev: prior?.serverRev ?? 0, appliedRev: prior?.appliedRev ?? 0, ...(prior?.clocks ? { clocks: prior.clocks } : {}) }
  }
  /** Вызывать в DATA-транзакции, включающей все таблицы: аудит и прямые/импортированные записи не теряются. */
  private async capture(state: LocalState, signal: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    const db = this.database
    const last = await db.revisions.orderBy('seq').last()
    if ((last?.seq ?? 0) < state.lastAuditSeq) state.lastAuditSeq = 0 // импорт заменил журнал
    const revisions = await db.revisions.where('seq').above(state.lastAuditSeq).sortBy('seq')
    for (const revision of revisions) {
      if (revision.after) {
        const after = asRecord(revision.after)
        this.track(state, revision.entity, revision.entityId, after, revision.at, typeof after.tz === 'string' ? after.tz : localTz())
      } else {
        const previous = state.entities[entityKey(revision.entity, revision.entityId)]
        if (previous) this.track(state, revision.entity, revision.entityId, unflatten({ ...previous.observed, deletedAt: revision.at }), revision.at, localTz())
      }
      state.lastAuditSeq = revision.seq ?? state.lastAuditSeq
    }
    const [sleeps, feeds, diapers, child, clock] = await Promise.all([
      db.sleeps.toArray(), db.feeds.toArray(), db.diapers.toArray(), db.settings.get(SETTINGS_CHILD_KEY), db.settings.get('sync:childUpdatedAt'),
    ])
    for (const row of sleeps) this.track(state, 'sleep', row.uid, asRecord(row), row.updatedAt, row.tz)
    for (const row of feeds) this.track(state, 'feed', row.id, asRecord(row), row.updatedAt, row.tz)
    for (const row of diapers) this.track(state, 'diaper', row.id, asRecord(row), row.updatedAt, row.tz)
    if (child) {
      let value: unknown
      try { value = JSON.parse(child.value) } catch { throw new SyncError('invalid') }
      validateData('child', value)
      this.track(state, 'child', 'settings', value, clock && isIsoDateTime(clock.value) ? clock.value : new Date(this.now()).toISOString(), localTz())
    }
  }
  async readChanges(checkpoint: string | null, context: { member: SyncMember; deviceId: string; familyId?: string; signal: AbortSignal }): Promise<ChangeBatch> {
    if (!context.familyId) throw new SyncError('invalid')
    const ctx = { ...context, familyId: context.familyId }
    const after = checkpoint === null ? 0 : Number(checkpoint)
    if (!Number.isSafeInteger(after) || after < 0) throw new SyncError('invalid')
    const db = this.database
    return db.transaction('rw', [db.sleeps, db.feeds, db.diapers, db.revisions, db.settings], async () => {
      const state = await this.readState(ctx)
      await this.capture(state, ctx.signal)
      await this.saveState(state, ctx)
      const effective = after > state.nextSeq ? 0 : after
      const rows = state.journal.filter((entry) => entry.seq > effective).slice(0, 100)
      return { changes: rows.map((entry) => clone(entry.operation)), checkpoint: String(rows.at(-1)?.seq ?? state.nextSeq), hasMore: state.journal.some((entry) => entry.seq > (rows.at(-1)?.seq ?? state.nextSeq)) }
    })
  }
  validateRemote(change: RemoteChange): void { validateRemoteSnapshot(change) }
  async acknowledge(operations: readonly SyncOperation[], result: PushResult, context: Context): Promise<void> {
    const ids = new Set(result.acknowledged)
    await this.database.transaction('rw', this.database.settings, async () => {
      throwIfAborted(context.signal)
      const state = await this.readState(context)
      for (const entry of state.journal) if (ids.has(entry.operation.operationId)) entry.acknowledged = true
      for (const revision of result.revisions ?? []) {
        const operation = operations.find((item) => item.operationId === revision.operationId)
        if (!operation || !ids.has(operation.operationId)) continue
        const entity = state.entities[entityKey(operation.entity, operation.entityId)]
        if (entity) entity.serverRev = Math.max(entity.serverRev, revision.rev)
      }
      await this.saveState(state, context)
    })
  }
  async applyRemote(changes: readonly RemoteChange[], context: { familyId: string; deviceId?: string; member?: SyncMember; signal: AbortSignal; conflicts?: readonly SyncConflict[]; members?: readonly SyncMember[] }): Promise<void> {
    changes.forEach((change) => this.validateRemote(change))
    if (!context.deviceId || !context.member) throw new SyncError('invalid')
    const ctx: Context = { ...context, deviceId: context.deviceId, member: context.member }
    const db = this.database
    await db.transaction('rw', [db.sleeps, db.feeds, db.diapers, db.revisions, db.settings], async (transaction) => {
      markRemoteWrites(transaction)
      const state = await this.readState(ctx)
      await this.capture(state, ctx.signal) // локальная запись могла прийти во время HTTP; не перезаписать её
      for (const change of changes) {
        throwIfAborted(ctx.signal)
        if (state.applied[change.operationId]) continue
        const key = entityKey(change.entity, change.entityId)
        const prior = state.entities[key]
        if ((prior?.appliedRev ?? 0) <= change.rev!) {
          const flat: Flat = { ...flatten(change.fields as Record<string, unknown>), deletedAt: change.deletedAt ?? null }
          for (const entry of state.journal) {
            const op = entry.operation
            if (entry.acknowledged || op.entity !== change.entity || op.entityId !== change.entityId) continue
            const pending: Flat = { ...flatten(op.fields as Record<string, unknown>), ...(op.deletedAt === undefined ? {} : { deletedAt: op.deletedAt }) }
            for (const [field, value] of Object.entries(pending)) {
              const serverClock = change.fieldClocks![field]
              if (!serverClock || Date.parse(op.updatedAt) >= Date.parse(serverClock.at)) flat[field] = value
            }
          }
          const deletedAt = flat.deletedAt as string | null
          delete flat.deletedAt
          const data = unflatten(flat)
          validateData(change.entity, data)
          const metadata = { byMember: change.author.id, rev: change.rev!, updatedAt: change.updatedAt, deletedAt, tz: change.tz! }
          if (change.entity === 'child') {
            const child = data as ChildSettings
            await db.settings.bulkPut([{ key: SETTINGS_CHILD_KEY, value: JSON.stringify(child) }, { key: LEGACY_BIRTH_KEY, value: child.birthAt }, { key: LEGACY_EDD_KEY, value: child.edd ?? '' }])
          } else if (change.entity === 'sleep') {
            const existing = await db.sleeps.where('uid').equals(change.entityId).first()
            const row = { ...data, ...metadata, uid: change.entityId, ...(existing?.id === undefined ? {} : { id: existing.id }) } as SleepRecord
            await db.sleeps.put(row)
          } else if (change.entity === 'feed') await db.feeds.put({ ...data, ...metadata, id: change.entityId } as FeedRow)
          else await db.diapers.put({ ...data, ...metadata, id: change.entityId } as DiaperRow)
          state.entities[key] = { observed: { ...clone(flat), deletedAt }, serverRev: Math.max(prior?.serverRev ?? 0, change.rev!), appliedRev: change.rev!, clocks: clone(change.fieldClocks!) }
        }
        state.applied[change.operationId] = true
      }
      if (context.members) await db.settings.put({ key: 'sync:members', value: JSON.stringify(context.members) })
      if (context.conflicts?.length) {
        const row = await db.settings.get('sync:conflicts')
        const previous = row ? JSON.parse(row.value) as SyncConflict[] : []
        const merged = new Map(previous.map((item) => [item.id, item]))
        context.conflicts.forEach((item) => item.resolvedAt ? merged.delete(item.id) : merged.set(item.id, item))
        await db.settings.put({ key: 'sync:conflicts', value: JSON.stringify([...merged.values()]) })
      }
      await this.saveState(state, ctx)
    })
  }
}

/** Не зависит от React. Для тестов передаётся отдельная RezhimDb на каждое устройство. */
export function createLocalSyncAdapter(database: RezhimDb = defaultDb): LocalSyncAdapter { return new LocalSyncAdapter(database) }
export type { RevisionRow }
