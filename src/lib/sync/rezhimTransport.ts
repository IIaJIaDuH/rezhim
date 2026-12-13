import { isIsoDateTime, isUuid, isValidTimeZone } from '../model.ts'
import { pickData, validateRemoteSnapshot } from './domain.ts'
import { JsonHttp, type HttpCall, type HttpOptions } from './transport.ts'
import { isHostedOrigin, SyncError } from './security.ts'
import { assertAuth, assertInvite, assertMembers, assertOperation, assertPull, cursor, object, text } from './validation.ts'
import type { AuthInput, AuthResult, Invite, PullResult, PushResult, RemoteChange, SyncConflict, SyncEntity, SyncMember, SyncOperation, SyncTransport, TransportContext } from './types.ts'

/** nginx /api/* -> /v1/*; прямой origin -> буквальные /v1/*; явная /v1 база без дублирования. */
export function apiPath(baseUrl: string, path: string): string {
  if (!path.startsWith('/v1/')) throw new SyncError('invalid')
  const url = new URL(baseUrl)
  const basePath = url.pathname.replace(/\/+$/, '')
  // Старые сессии хранят origin без /api. Меняем только путь запроса, не ключ
  // привязки, курсор или очередь. Явные порты и произвольные серверы не трогаем.
  if (!basePath && !url.port && isHostedOrigin(url)) return '/api' + path.slice(3)
  return /\/(api|v1)$/.test(basePath) ? path.slice(3) : path
}
function record(value: unknown): Record<string, unknown> { if (!object(value)) throw new SyncError('invalid'); return value }
function array(value: unknown): unknown[] { if (!Array.isArray(value)) throw new SyncError('invalid'); return value }
function entityType(value: unknown): SyncEntity {
  if (value === 'settings') return 'child'
  if (value === 'sleep' || value === 'feed' || value === 'diaper') return value
  throw new SyncError('invalid')
}
function memberName(id: string, members: SyncMember[]): SyncMember {
  // При отзыве родителя /me может уже не вернуть имя: сохраняем фактический ID, не выдумываем имя.
  return members.find((member) => member.id === id) ?? { id, name: id }
}
function authResult(raw: unknown): AuthResult {
  const value = record(raw)
  if (!isUuid(value.deviceId) || !isUuid(value.memberId) || !isUuid(value.familyId) || !text(value.displayName)) throw new SyncError('invalid')
  const result: AuthResult = { token: value.token as string, familyId: value.familyId, member: { id: value.memberId, name: value.displayName }, serverDeviceId: value.deviceId }
  assertAuth(result)
  return result
}
function normalizeEntity(raw: unknown, seq: number, members: SyncMember[]): RemoteChange {
  const value = record(raw)
  const entity = entityType(value.type)
  if (!text(value.id) || !isUuid(value.byMember) || !cursor(value.rev) || value.rev < 1 || !isIsoDateTime(value.updatedAt)
    || !(value.deletedAt === null || isIsoDateTime(value.deletedAt)) || !isValidTimeZone(value.tz)) throw new SyncError('invalid')
  const result = {
    operationId: `server_${seq}_${value.id}`, entity, entityId: value.id,
    updatedAt: value.updatedAt, deletedAt: value.deletedAt, fields: record(value.data),
    rev: value.rev, tz: value.tz, fieldClocks: record(value.fields), cursor: seq,
    author: memberName(value.byMember, members),
  } as RemoteChange
  validateRemoteSnapshot(result)
  return result
}

export class RezhimTransport implements SyncTransport {
  readonly contract = 'rezhim-v1: apps/server/src/app.ts + sync/{validators,merge,service}'
  private readonly http: JsonHttp
  private readonly pullLimit: number
  constructor(options: HttpOptions & { pullLimit?: number } = {}) {
    this.http = new JsonHttp(options)
    this.pullLimit = options.pullLimit ?? 200
  }
  private call<T>(baseUrl: string, path: string, signal: AbortSignal, method: HttpCall<T>['method'], body: unknown, decode: (value: unknown) => T, token?: string, setupToken?: string): Promise<T> {
    return this.http.request(baseUrl, { path: apiPath(baseUrl, path), method, ...(body === undefined ? {} : { body }), ...(setupToken ? { headers: { 'X-Setup-Token': setupToken } } : {}), decode }, signal, token)
  }
  create(input: AuthInput & { setupToken: string }): Promise<AuthResult> {
    return this.call(input.baseUrl, '/v1/setup', input.signal, 'POST', { displayName: input.name, deviceLabel: 'Основное устройство' }, authResult, undefined, input.setupToken)
  }
  join(input: AuthInput & { inviteCode: string }): Promise<AuthResult> {
    return this.call(input.baseUrl, '/v1/join', input.signal, 'POST', { code: input.inviteCode, displayName: input.name, deviceLabel: 'Устройство партнёра' }, authResult)
  }
  private me(context: TransportContext): Promise<{ member: SyncMember; members: SyncMember[] }> {
    return this.call(context.session.baseUrl, '/v1/me', context.signal, 'GET', undefined, (raw) => {
      const value = record(raw)
      if (value.familyId !== context.session.familyId || value.memberId !== context.session.member.id
        || (context.session.serverDeviceId && value.deviceId !== context.session.serverDeviceId) || !text(value.displayName) || !cursor(value.serverCursor)) throw new SyncError('invalid')
      const members = array(value.members).map((rawMember) => {
        const member = record(rawMember)
        if (!isUuid(member.id) || !text(member.displayName) || member.role !== 'parent') throw new SyncError('invalid')
        return { id: member.id, name: member.displayName }
      })
      assertMembers(members)
      return { member: { id: context.session.member.id, name: value.displayName }, members }
    }, context.session.token)
  }
  async connect(context: TransportContext): Promise<{ members: SyncMember[] }> { return this.me(context) }
  async invite(context: TransportContext): Promise<Invite> {
    const me = await this.me(context)
    return this.call(context.session.baseUrl, '/v1/invites', context.signal, 'POST', {}, (raw) => {
      const value = record(raw)
      const result = { code: value.code, expiresAt: value.expiresAt, createdBy: me.member }
      assertInvite(result)
      return result
    }, context.session.token)
  }
  async push(context: TransportContext & { operations: readonly SyncOperation[] }): Promise<PushResult> {
    const ops = context.operations.map((operation) => {
      assertOperation(operation)
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(operation.operationId) || !cursor(operation.baseRev) || !isValidTimeZone(operation.tz)) throw new SyncError('invalid')
      const data = pickData(operation.entity, operation.fields)
      if (Object.keys(data).length !== Object.keys(operation.fields).length) throw new SyncError('invalid')
      return { operationId: operation.operationId, entity: {
        id: operation.entity === 'child' ? 'settings' : operation.entityId,
        type: operation.entity === 'child' ? 'settings' : operation.entity,
        byMember: context.session.member.id, baseRev: operation.baseRev,
        updatedAt: operation.updatedAt, tz: operation.tz,
        ...(operation.deletedAt === undefined ? {} : { deletedAt: operation.deletedAt }), ...(operation.create ? { data } : { fields: data }),
      } }
    })
    return this.call(context.session.baseUrl, '/v1/sync/push', context.signal, 'POST', { ops }, (raw) => {
      const value = record(raw)
      if (!cursor(value.serverCursor)) throw new SyncError('invalid')
      const results = array(value.ops).map((item) => {
        const result = record(item)
        if (!text(result.operationId) || !text(result.entityId) || !['applied', 'unchanged', 'duplicate'].includes(String(result.status))
          || !cursor(result.rev) || result.rev < 1 || !(result.seq === null || cursor(result.seq))) throw new SyncError('invalid')
        const sent = context.operations.find((operation) => operation.operationId === result.operationId)
        if (!sent || sent.entityId !== result.entityId) throw new SyncError('invalid')
        return { operationId: result.operationId, entityId: result.entityId, rev: result.rev }
      })
      return { acknowledged: results.map((result) => result.operationId), revisions: results, serverCursor: value.serverCursor }
    }, context.session.token)
  }
  async pull(context: TransportContext & { cursor: number }): Promise<PullResult> {
    const { members } = await this.me(context)
    const raw = await this.call(context.session.baseUrl, '/v1/sync/pull', context.signal, 'POST', { cursor: context.cursor, limit: this.pullLimit }, record, context.session.token)
    if (!cursor(raw.cursor) || typeof raw.hasMore !== 'boolean') throw new SyncError('invalid')
    const events = array(raw.changes)
    if (events.length > 500) throw new SyncError('invalid')
    const changes: RemoteChange[] = []
    const conflictPayloads: Record<string, unknown>[] = []
    const eventCursors: number[] = []
    let prior = context.cursor
    for (const event of events) {
      const row = record(event)
      if (!cursor(row.seq) || row.seq <= prior || row.seq > raw.cursor) throw new SyncError('invalid')
      prior = row.seq; eventCursors.push(row.seq)
      if (row.kind === 'entity') changes.push(normalizeEntity(row.payload, row.seq, members))
      else if (row.kind === 'conflict') conflictPayloads.push(record(row.payload))
      else throw new SyncError('invalid')
    }
    if (raw.cursor !== (eventCursors.at(-1) ?? context.cursor)) throw new SyncError('invalid')
    const authors = new Map(changes.map((change) => [change.entityId, change.author]))
    const conflicts: SyncConflict[] = []
    for (const payload of conflictPayloads) {
      if (!text(payload.id) || payload.type !== 'sleep' || !isUuid(payload.entityA) || !isUuid(payload.entityB) || payload.entityA === payload.entityB
        || !['sleep_overlap', 'sleep_end_disagree'].includes(String(payload.kind)) || typeof payload.deltaMin !== 'number' || payload.deltaMin <= 15
        || !isIsoDateTime(payload.detectedAt) || !(payload.resolvedAt === null || isIsoDateTime(payload.resolvedAt))) throw new SyncError('invalid')
      const ids = [payload.entityA, payload.entityB]
      for (const id of ids) {
        if (!authors.has(id)) {
          const entity = await this.call(context.session.baseUrl, `/v1/entities/${id}`, context.signal, 'GET', undefined, (response) => normalizeEntity(record(response).entity, 0, members), context.session.token)
          authors.set(id, entity.author)
        }
      }
      conflicts.push({ id: payload.id, entity: 'sleep', entityIds: ids,
        message: payload.kind === 'sleep_overlap' ? 'У вас разные записи сна' : 'У вас разное время окончания сна',
        authors: [...new Map(ids.map((id) => { const member = authors.get(id)!; return [member.id, member] })).values()], resolvedAt: payload.resolvedAt,
      })
    }
    const result: PullResult = { cursor: raw.cursor, hasMore: raw.hasMore, changes, conflicts, members, eventCursors }
    assertPull(result, context.cursor)
    return result
  }
  request<T>(context: TransportContext & { path: string; method: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown }): Promise<T> {
    if (!/^\/v1\/push\/(vapid-public-key|subscription|schedule|cancel|jobs)$/.test(context.path)) throw new SyncError('invalid')
    return this.call(context.session.baseUrl, context.path, context.signal, context.method, context.body, (value) => record(value) as T, context.session.token)
  }
}
