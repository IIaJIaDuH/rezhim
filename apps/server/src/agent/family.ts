import { DEFAULT_CHILD, type ChildSettings, type DiaperRow, type FeedRow, type Metadata, type SleepRow, type Snapshot } from '@rezhim/core/model.ts';
import type { Db } from '../db/index.js';
import { entityPayload, readEntity, type EntityRow } from '../sync/merge.js';

type RawRow = {
  id: string;
  family_id: string;
  type: EntityRow['type'];
  by_member: string;
  rev: number;
  fields: string;
  tz: string | null;
  updated_at: string;
  deleted_at: string | null;
  seq: number;
};

const toEntity = (r: RawRow): EntityRow => ({
  id: r.id,
  familyId: r.family_id,
  type: r.type,
  byMember: r.by_member,
  rev: r.rev,
  fields: JSON.parse(r.fields) as EntityRow['fields'],
  tz: r.tz,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
  seq: r.seq,
});

const meta = (row: EntityRow): Metadata => ({
  id: row.id,
  byMember: row.byMember,
  rev: row.rev,
  updatedAt: row.updatedAt,
  deletedAt: row.deletedAt,
  tz: row.tz ?? 'UTC',
});

/** Профиль ребёнка из записи настроек; нет настроек — null (семья ещё не заполнила профиль). */
export function loadChild(client: Db['$client'], familyId: string): ChildSettings | null {
  const row = readEntity(client, familyId, 'settings');
  if (!row || row.deletedAt) return null;
  const data = entityPayload(row).data as Partial<ChildSettings>;
  return {
    ...DEFAULT_CHILD,
    ...data,
    notifications: { ...DEFAULT_CHILD.notifications, ...(data.notifications ?? {}) },
  };
}

/**
 * Снимок данных семьи в форме клиентской модели (packages/core), чтобы сервер
 * считал статус, план и статистику тем же кодом, что и приложение.
 * Удалённые записи остаются в массивах с deletedAt — ядро само их отбрасывает.
 */
export function loadSnapshot(client: Db['$client'], familyId: string): Snapshot | null {
  const child = loadChild(client, familyId);
  if (!child) return null;

  const rows = (
    client
      .prepare("SELECT * FROM entity WHERE family_id = ? AND type IN ('sleep', 'feed', 'diaper')")
      .all(familyId) as RawRow[]
  ).map(toEntity);

  const sleeps: SleepRow[] = [];
  const feeds: FeedRow[] = [];
  const diapers: DiaperRow[] = [];
  for (const row of rows) {
    const data = entityPayload(row).data;
    if (row.type === 'sleep') sleeps.push({ ...meta(row), ...(data as Omit<SleepRow, keyof Metadata>) });
    else if (row.type === 'feed') feeds.push({ ...meta(row), ...(data as Omit<FeedRow, keyof Metadata>) });
    else if (row.type === 'diaper') diapers.push({ ...meta(row), ...(data as Omit<DiaperRow, keyof Metadata>) });
  }
  const byTime = <T>(at: (r: T) => string) => (a: T, b: T) => Date.parse(at(a)) - Date.parse(at(b));
  sleeps.sort(byTime((s) => s.startAt));
  feeds.sort(byTime((f) => f.at));
  diapers.sort(byTime((d) => d.at));
  return { child, sleeps, feeds, diapers };
}
