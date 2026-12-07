import { isIsoDateTime, isUuid, isValidTimeZone, validateChild, validateDiaper, validateFeed, validateSleep, type ChildSettings, type DiaperRow, type FeedRow, type SleepRow } from '@rezhim/core/model.ts'
import { SyncError } from './security.ts'
import { object } from './validation.ts'
import type { RemoteChange, SyncEntity } from './types.ts'

export const DATA_KEYS: Record<SyncEntity, readonly string[]> = {
  sleep: ['startAt', 'endAt', 'kind'],
  feed: ['at', 'kind', 'amountMl', 'durationSec', 'note'],
  diaper: ['at', 'kind'],
  child: ['name', 'birthAt', 'edd', 'sex', 'softMode', 'gestationWeeks', 'manualWindowMin', 'regressionEnabled', 'riseTime', 'bedtime', 'theme', 'quietStart', 'quietEnd', 'notifications'],
}
export function pickData(entity: SyncEntity, row: object): Record<string, unknown> {
  const source = row as Record<string, unknown>
  return Object.fromEntries(DATA_KEYS[entity].filter((key) => source[key] !== undefined).map((key) => [key, source[key]]))
}
export function validateData(entity: SyncEntity, raw: unknown): asserts raw is Record<string, unknown> {
  if (!object(raw) || Object.keys(raw).some((key) => !DATA_KEYS[entity].includes(key))
    || DATA_KEYS[entity].some((key) => raw[key] === undefined)) throw new SyncError('invalid')
  const errors = entity === 'child' ? validateChild(raw as ChildSettings)
    : entity === 'sleep' ? validateSleep(raw as SleepRow)
      : entity === 'feed' ? validateFeed(raw as FeedRow) : validateDiaper(raw as DiaperRow)
  if (errors.length) throw new SyncError('invalid')
}
export function flatten(data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (key === 'notifications' && object(value)) {
      for (const [flag, enabled] of Object.entries(value)) result[`notifications.${flag}`] = enabled
    } else result[key] = value
  }
  return result
}
export function unflatten(flat: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(flat)) {
    if (key.startsWith('notifications.')) {
      const flags = (result.notifications ??= {}) as Record<string, unknown>
      flags[key.slice(14)] = value
    } else result[key] = value
  }
  return result
}
export function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b) }
export function validateRemoteSnapshot(change: RemoteChange): void {
  if (!(change.entity === 'child' ? change.entityId === 'settings' : isUuid(change.entityId))
    || !isUuid(change.author.id) || !isIsoDateTime(change.updatedAt) || !(change.deletedAt === null || isIsoDateTime(change.deletedAt))
    || !Number.isSafeInteger(change.rev) || change.rev! < 1 || !isValidTimeZone(change.tz) || !object(change.fieldClocks)) throw new SyncError('invalid')
  validateData(change.entity, change.fields)
  const expected = flatten(change.fields as Record<string, unknown>)
  if (change.fieldClocks.deletedAt) expected.deletedAt = change.deletedAt
  for (const [key, clock] of Object.entries(change.fieldClocks)) {
    if (!object(clock) || !Object.hasOwn(expected, key) || !same(clock.v, expected[key]) || !isIsoDateTime(clock.at) || !isUuid(clock.by)) throw new SyncError('invalid')
  }
  for (const key of Object.keys(expected)) if (!change.fieldClocks[key]) throw new SyncError('invalid')
}
