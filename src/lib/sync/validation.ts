import { SyncError } from './security.ts'
import type { AuthResult, Invite, PullResult, PushResult, RemoteChange, SyncConflict, SyncEntity, SyncMember, SyncOperation } from './types.ts'

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
}
export const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 500
export const iso = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))
export const cursor = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const entities = new Set<SyncEntity>(['child', 'sleep', 'feed', 'diaper'])
function json(value: unknown, depth = 0): boolean {
  if (depth > 20) return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((v) => json(v, depth + 1))
  return object(value) && Object.entries(value).every(([key, v]) => !['__proto__', 'constructor', 'prototype'].includes(key) && json(v, depth + 1))
}
export function assertOperation(value: unknown): asserts value is SyncOperation {
  if (!object(value) || !text(value.operationId) || !text(value.entityId) || !entities.has(value.entity as SyncEntity)
    || !iso(value.updatedAt) || !(value.deletedAt === undefined || value.deletedAt === null || iso(value.deletedAt)) || !object(value.fields) || !json(value.fields)) throw new SyncError('invalid')
}
export function assertMember(value: unknown): asserts value is SyncMember {
  if (!object(value) || !text(value.id) || !text(value.name) || value.name.length > 80
    || Object.keys(value).some((key) => !['id', 'name'].includes(key))) throw new SyncError('invalid')
}
export function assertMembers(value: unknown): asserts value is SyncMember[] {
  if (!Array.isArray(value) || value.length > 2) throw new SyncError('invalid')
  value.forEach(assertMember)
  if (new Set(value.map((member) => member.id)).size !== value.length) throw new SyncError('invalid')
}
export function assertAuth(value: unknown): asserts value is AuthResult {
  if (!object(value) || !text(value.familyId) || typeof value.token !== 'string' || !value.token || value.token.length > 16384 || /\s/.test(value.token)) throw new SyncError('invalid')
  assertMember(value.member)
}
export function assertInvite(value: unknown): asserts value is Invite {
  if (!object(value) || typeof value.code !== 'string' || !/^\d{6}$/.test(value.code) || !iso(value.expiresAt)) throw new SyncError('invalid')
  assertMember(value.createdBy)
}
function assertConflict(value: unknown): asserts value is SyncConflict {
  if (!object(value) || !text(value.id) || !entities.has(value.entity as SyncEntity) || !Array.isArray(value.entityIds)
    || value.entityIds.length < 2 || !value.entityIds.every(text) || typeof value.message !== 'string'
    || !Array.isArray(value.authors) || value.authors.length > 2) throw new SyncError('invalid')
  value.authors.forEach(assertMember)
}
export function assertPull(value: unknown, previousCursor: number): asserts value is PullResult {
  if (!object(value) || !cursor(value.cursor) || value.cursor < previousCursor || typeof value.hasMore !== 'boolean'
    || !Array.isArray(value.changes) || value.changes.length > 1000 || !Array.isArray(value.conflicts)) throw new SyncError('invalid')
  assertMembers(value.members)
  value.conflicts.forEach(assertConflict)
  let prior = previousCursor
  const ids = new Set<string>()
  for (const raw of value.changes) {
    assertOperation(raw)
    const change = raw as RemoteChange
    assertMember(change.author)
    if (!cursor(change.cursor) || change.cursor <= prior || change.cursor > value.cursor || ids.has(change.operationId)) throw new SyncError('invalid')
    prior = change.cursor
    ids.add(change.operationId)
  }
  if (value.eventCursors !== undefined) {
    if (!Array.isArray(value.eventCursors) || value.eventCursors.length > 1000) throw new SyncError('invalid')
    let seq = previousCursor
    for (const item of value.eventCursors) {
      if (!cursor(item) || item <= seq || item > value.cursor) throw new SyncError('invalid')
      seq = item
    }
    if (value.eventCursors.length && seq !== value.cursor) throw new SyncError('invalid')
    if (value.changes.some((change: RemoteChange) => !(value.eventCursors as number[]).includes(change.cursor))) throw new SyncError('invalid')
  }
  if (value.hasMore && (value.cursor <= previousCursor || (value.changes.length === 0 && !(Array.isArray(value.eventCursors) && value.eventCursors.length)))) throw new SyncError('invalid')
}
export function assertPush(value: unknown, operations: readonly SyncOperation[]): asserts value is PushResult {
  if (!object(value) || !Array.isArray(value.acknowledged) || !value.acknowledged.every(text)) throw new SyncError('invalid')
  const sent = new Set(operations.map((operation) => operation.operationId))
  if (new Set(value.acknowledged).size !== value.acknowledged.length || !value.acknowledged.every((id) => sent.has(id))) throw new SyncError('invalid')
}
