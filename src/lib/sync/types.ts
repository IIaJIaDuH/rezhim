import type { ChildSettings, DiaperRow, FeedRow, SleepRow } from '@rezhim/core/model.ts'

/** Независимая от HTTP-протокола модель обмена; HTTP binding переводит её в контракт сервера. */
export type SyncRecords = { child: ChildSettings; sleep: SleepRow; feed: FeedRow; diaper: DiaperRow }
export type SyncEntity = keyof SyncRecords
export type OperationFor<E extends SyncEntity> = {
  operationId: string
  entity: E
  entityId: string
  updatedAt: string
  /** Отсутствует = tombstone не меняли; null = явное восстановление. */
  deletedAt?: string | null
  fields: Partial<SyncRecords[E]>
  baseRev?: number
  create?: boolean
  tz?: string
  /** Полная серверная ревизия и её field clocks (на входящем снимке). */
  rev?: number
  fieldClocks?: Record<string, { v: unknown; at: string; by: string }>
}
export type SyncOperation = { [E in SyncEntity]: OperationFor<E> }[SyncEntity]
export type SyncMember = { id: string; name: string }
export type RemoteChange = SyncOperation & { cursor: number; author: SyncMember }
export type SyncConflict = {
  id: string
  entity: SyncEntity
  entityIds: string[]
  message: string
  authors: SyncMember[]
  resolvedAt?: string | null
}
export type PullResult = {
  cursor: number
  changes: RemoteChange[]
  hasMore: boolean
  members: SyncMember[]
  conflicts: SyncConflict[]
  /** Все seq страницы, включая conflict-only страницы. */
  eventCursors?: number[]
}
export type PushResult = { acknowledged: string[]; revisions?: { operationId: string; entityId: string; rev: number }[]; serverCursor?: number }
export type DeviceSession = {
  baseUrl: string
  familyId: string
  member: SyncMember
  deviceId: string
  serverDeviceId?: string
  token: string
}
export type AuthResult = Omit<DeviceSession, 'baseUrl' | 'deviceId'> & { serverDeviceId?: string }
export type Invite = { code: string; expiresAt: string; createdBy: SyncMember }
export type AuthInput = { baseUrl: string; deviceId: string; name: string; signal: AbortSignal }
export type TransportContext = { session: DeviceSession; signal: AbortSignal }
export interface SyncTransport {
  /** Название реально реализованного binding, не обещание совместимости. */
  readonly contract: string
  create(input: AuthInput & { setupToken: string }): Promise<AuthResult>
  join(input: AuthInput & { inviteCode: string }): Promise<AuthResult>
  connect(context: TransportContext): Promise<{ members: SyncMember[] }>
  invite(context: TransportContext): Promise<Invite>
  push(context: TransportContext & { operations: readonly SyncOperation[] }): Promise<PushResult>
  pull(context: TransportContext & { cursor: number }): Promise<PullResult>
  request?<T>(context: TransportContext & { path: string; method: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown }): Promise<T>
}
export type ChangeBatch = { changes: SyncOperation[]; checkpoint: string | null; hasMore: boolean }
export interface SyncDataAdapter {
  /** Только локальные изменения. operationId стабилен даже после перезапуска/повтора чтения. */
  readChanges(checkpoint: string | null, context: { member: SyncMember; deviceId: string; familyId?: string; signal: AbortSignal }): Promise<ChangeBatch>
  /** Проверить всю доменную запись без побочных эффектов; бросить исключение при ошибке. */
  validateRemote(change: RemoteChange): void
  /** Атомарно применить ВЕСЬ batch; повтор operationId безопасен; не создавать локальный echo. */
  applyRemote(changes: readonly RemoteChange[], context: { familyId: string; deviceId?: string; member?: SyncMember; signal: AbortSignal; conflicts?: readonly SyncConflict[]; members?: readonly SyncMember[] }): Promise<void>
  acknowledge?(operations: readonly SyncOperation[], result: PushResult, context: { familyId: string; deviceId: string; member: SyncMember; signal: AbortSignal }): Promise<void>
}
export type SyncDraft = { baseUrl: string; caregiverName: string }
export type SafeErrorCode = 'offline' | 'timeout' | 'aborted' | 'auth' | 'network' | 'server' | 'invalid' | 'unconfigured' | 'storage' | 'busy'
export type PendingOperation = {
  operationId: string
  entity: SyncEntity
  entityId: string
  attempts: number
  nextAttemptAt: number
  status: 'pending' | 'error'
  error: string | null
}
export type SyncView = {
  phase: 'loading' | 'unconfigured' | 'disconnected' | 'connecting' | 'syncing' | 'idle' | 'offline' | 'error'
  configured: boolean
  connected: boolean
  authorized: boolean
  member: SyncMember | null
  familyId: string | null
  draft: SyncDraft
  pending: PendingOperation[]
  pendingCount: number
  error: string | null
  lastSync: number | null
  nextRetryAt: number | null
  members: SyncMember[]
  conflicts: SyncConflict[]
  invite: Invite | null
  actionPending: boolean
}
