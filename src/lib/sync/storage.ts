import Dexie, { type Table } from 'dexie'
import type { DeviceSession, PendingOperation, SafeErrorCode, SyncConflict, SyncDraft, SyncMember, SyncOperation } from './types.ts'
import { defaultBaseUrl, persistedDraftUrl, secureId, SyncError, throwIfAborted } from './security.ts'

export type StoredSession = DeviceSession & { key: 'active'; generation: string; binding: string }
export type BindingState = {
  binding: string
  cursor: number
  checkpoint: string | null
  lastSync: number | null
  nextPullAt: number
  pullAttempts: number
  authFailed: boolean
  lastError: SafeErrorCode | null
  members: SyncMember[]
  conflicts: SyncConflict[]
}
export type OutboxRow = {
  operationId: string
  binding: string
  operation: SyncOperation
  createdAt: number
  attempts: number
  nextAttemptAt: number
  errorCode: SafeErrorCode | null
  blocked: boolean
}
type SettingRow = { key: string; value: string }
type ReceiptRow = { key: string; binding: string; operationId: string; cursor: number }
type LeaseRow = { key: string; owner: string; expiresAt: number }
export const bindingKey = (baseUrl: string, familyId: string) => JSON.stringify([baseUrl, familyId])
export const initialBinding = (binding: string): BindingState => ({ binding, cursor: 0, checkpoint: null, lastSync: null, nextPullAt: 0, pullAttempts: 0, authFailed: false, lastError: null, members: [], conflicts: [] })

/** Отдельная БД; не расширяет схему rezhim и не участвует в экспорте ребёнка. */
export class SyncStorage extends Dexie {
  settings!: Table<SettingRow, string>
  sessions!: Table<StoredSession, string>
  bindings!: Table<BindingState, string>
  outbox!: Table<OutboxRow, string>
  receipts!: Table<ReceiptRow, string>
  leases!: Table<LeaseRow, string>
  constructor(name = 'rezhim-sync') {
    super(name)
    this.version(1).stores({
      settings: '&key', sessions: '&key', bindings: '&binding',
      outbox: '&operationId, binding, [binding+nextAttemptAt]',
      receipts: '&key, binding', leases: '&key',
    })
  }
  async deviceId(makeId: () => string = secureId): Promise<string> {
    return this.transaction('rw', this.settings, async () => {
      const found = await this.settings.get('deviceId')
      if (found) return found.value
      const value = makeId()
      await this.settings.add({ key: 'deviceId', value })
      return value
    })
  }
  async draft(): Promise<SyncDraft> {
    return this.transaction('rw', this.settings, async () => {
      const values = await this.settings.bulkGet(['baseUrl', 'caregiverName'])
      const raw = values[0]?.value ?? defaultBaseUrl()
      const baseUrl = persistedDraftUrl(raw)
      if (baseUrl === null && values[0]) await this.settings.delete('baseUrl')
      return { baseUrl: baseUrl ?? defaultBaseUrl(), caregiverName: values[1]?.value ?? '' }
    })
  }
  async saveDraft(value: SyncDraft): Promise<void> {
    const baseUrl = persistedDraftUrl(value.baseUrl)
    await this.transaction('rw', this.settings, async () => {
      await this.settings.put({ key: 'caregiverName', value: value.caregiverName })
      if (baseUrl !== null) await this.settings.put({ key: 'baseUrl', value: baseUrl })
      else {
        const legacy = await this.settings.get('baseUrl')
        if (legacy && persistedDraftUrl(legacy.value) === null) await this.settings.delete('baseUrl')
      }
    })
  }
  /** Частичный update в одной транзакции с generation + lease fence; никогда не копирует старый cursor/checkpoint. */
  async patchActiveBinding(session: StoredSession, patch: Partial<Omit<BindingState, 'binding'>>, options: {
    signal: AbortSignal; owner: string; now: number; lease: 'held' | 'available' | 'auth'; recovery?: boolean; resetOutbox?: boolean; blockOutbox?: boolean
  }): Promise<void> {
    await this.transaction('rw', this.sessions, this.bindings, this.outbox, this.leases, async () => {
      throwIfAborted(options.signal)
      const current = await this.sessions.get('active')
      if (current?.generation !== session.generation || current.binding !== session.binding) throw new SyncError('aborted')
      const lease = await this.leases.get('sync')
      if (options.lease === 'held' && (!lease || lease.owner !== options.owner || lease.expiresAt <= options.now)) throw new SyncError('busy')
      if (options.lease === 'available' && lease && lease.owner !== options.owner && lease.expiresAt > options.now) throw new SyncError('busy')
      const state = await this.bindings.get(session.binding)
      if (!state) throw new SyncError('invalid')
      if (state.authFailed && !options.recovery && options.lease !== 'auth') throw new SyncError('auth')
      await this.bindings.update(session.binding, patch)
      if (options.resetOutbox) await this.outbox.where('binding').equals(session.binding).modify({ blocked: false, nextAttemptAt: 0, errorCode: null })
      if (options.blockOutbox) await this.outbox.where('binding').equals(session.binding).modify({ blocked: true, nextAttemptAt: 0, errorCode: 'auth' })
    })
  }
  async assertLease(owner: string, now: number): Promise<void> {
    const lease = await this.leases.get('sync')
    if (!lease || lease.owner !== owner || lease.expiresAt <= now) throw new SyncError('busy')
  }
  async binding(binding: string): Promise<BindingState> { return (await this.bindings.get(binding)) ?? initialBinding(binding) }
  async acquireLease(owner: string, now: number, ttl = 60_000): Promise<boolean> {
    return this.transaction('rw', this.leases, async () => {
      const lease = await this.leases.get('sync')
      if (lease && lease.owner !== owner && lease.expiresAt > now) return false
      await this.leases.put({ key: 'sync', owner, expiresAt: now + ttl })
      return true
    })
  }
  async releaseLease(owner: string): Promise<void> {
    await this.transaction('rw', this.leases, async () => {
      if ((await this.leases.get('sync'))?.owner === owner) await this.leases.delete('sync')
    })
  }
}
export function pendingView(rows: OutboxRow[], message: (code: SafeErrorCode) => string): PendingOperation[] {
  return rows.sort((a, b) => a.createdAt - b.createdAt || a.operationId.localeCompare(b.operationId)).map((row) => ({
    operationId: row.operationId, entity: row.operation.entity, entityId: row.operation.entityId,
    attempts: row.attempts, nextAttemptAt: row.nextAttemptAt,
    status: row.errorCode ? 'error' : 'pending', error: row.errorCode ? message(row.errorCode) : null,
  }))
}
