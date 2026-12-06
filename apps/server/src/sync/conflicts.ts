import type Database from 'better-sqlite3';
import type { EntityRow } from './merge.js';

/**
 * Порог расхождения по ТЗ §10: «расхождение > 15 мин по тому же типу — плашка
 * „у вас разные записи“, обе видны». Ни одна из записей при этом не удаляется.
 */
export const DISAGREE_MIN = 15;

type Candidate = {
  id: string;
  byMember: string;
  startAt: string;
  endAt: string | null;
  kind: string;
};

/**
 * Ищем конкурирующие записи сна: разные авторы, тот же тип (nap/night),
 * пересечение или расхождение по старту/концу больше порога.
 *
 * Ключ пары канонический (id-упорядоченный), поэтому повторная проверка
 * не создаёт дубль плашки.
 */
export function detectSleepConflicts(
  client: Database.Database,
  familyId: string,
  changed: EntityRow,
  nextSeq: () => number,
): { id: string; kind: string; entityA: string; entityB: string; deltaMin: number; seq: number }[] {
  if (changed.type !== 'sleep' || changed.deletedAt) return [];

  const mine = pick(changed);
  if (!mine) return [];

  const rows = client
    .prepare(
      `SELECT id, by_member, fields FROM entity
       WHERE family_id = ? AND type = 'sleep' AND deleted_at IS NULL AND id <> ?`,
    )
    .all(familyId, changed.id) as { id: string; by_member: string; fields: string }[];

  const found: { id: string; kind: string; entityA: string; entityB: string; deltaMin: number; seq: number }[] = [];

  for (const r of rows) {
    if (r.by_member === changed.byMember) continue; // расхождение считаем только между родителями
    const other = pickFromFields(JSON.parse(r.fields) as Record<string, { v: unknown }>, r.id);
    if (!other) continue;
    if (other.kind !== mine.kind) continue;

    const startDelta = Math.abs(Date.parse(mine.startAt) - Date.parse(other.startAt)) / 60_000;
    const overlap = overlapMin(mine, other);

    let kind: string | null = null;
    let deltaMin = 0;

    if (overlap > 0 && startDelta > DISAGREE_MIN) {
      // Две разные записи об одном и том же периоде сна (открытый сон считается
      // идущим до «сейчас», поэтому «идёт у одного / закрыт у другого» попадает сюда).
      kind = 'sleep_overlap';
      deltaMin = Math.round(startDelta);
    } else if (overlap > 0 && mine.endAt && other.endAt) {
      // Старты совпадают, а концы расходятся больше чем на порог.
      const endDelta = Math.abs(Date.parse(mine.endAt) - Date.parse(other.endAt)) / 60_000;
      if (endDelta > DISAGREE_MIN) {
        kind = 'sleep_end_disagree';
        deltaMin = Math.round(endDelta);
      }
    }

    if (!kind) continue;

    const [a, b] = mine.id < other.id ? [mine.id, other.id] : [other.id, mine.id];
    const pairKey = `sleep:${a}|${b}`;
    const seq = nextSeq();

    // RETURNING id: при повторной детекции пары строка конфликта уже существует и
    // её id каноничен — тот же id попадает в ответ push и в change_log, поэтому
    // incremental pull отдаёт обновление (новый seq), а не ссылку на фантомный uuid.
    const stored = client
      .prepare(
        `INSERT INTO conflict (id, family_id, entity_type, entity_a, entity_b, pair_key, kind, delta_min, detected_at, seq)
         VALUES (?, ?, 'sleep', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pair_key) DO UPDATE SET kind = excluded.kind, delta_min = excluded.delta_min, seq = excluded.seq, resolved_at = NULL
         RETURNING id`,
      )
      .get(crypto.randomUUID(), familyId, a, b, pairKey, kind, deltaMin, Date.now(), seq) as { id: string } | undefined;
    if (!stored) continue;
    const id = stored.id;

    found.push({ id, kind, entityA: a, entityB: b, deltaMin, seq });
  }

  return found;
}

function pick(row: EntityRow): Candidate | null {
  return pickFromFields(row.fields as unknown as Record<string, { v: unknown }>, row.id);
}

function pickFromFields(fields: Record<string, { v: unknown }>, id?: string): Candidate | null {
  const startAt = fields.startAt?.v;
  const kind = fields.kind?.v;
  if (typeof startAt !== 'string' || typeof kind !== 'string') return null;
  const endAt = fields.endAt?.v;
  return {
    id: id ?? '',
    byMember: '',
    startAt,
    endAt: typeof endAt === 'string' ? endAt : null,
    kind,
  };
}

/** Минуты пересечения двух интервалов; открытым концом считаем «сейчас». */
function overlapMin(a: Candidate, b: Candidate): number {
  const now = Date.now();
  const aStart = Date.parse(a.startAt);
  const aEnd = a.endAt ? Date.parse(a.endAt) : now;
  const bStart = Date.parse(b.startAt);
  const bEnd = b.endAt ? Date.parse(b.endAt) : now;
  const lo = Math.max(aStart, bStart);
  const hi = Math.min(aEnd, bEnd);
  return hi > lo ? (hi - lo) / 60_000 : 0;
}

/** Плашки конфликта для pull: всё, что появилось после курсора. */
export function conflictsSince(client: Database.Database, familyId: string, cursor: number, limit: number) {
  return client
    .prepare(
      `SELECT id, entity_type, entity_a, entity_b, kind, delta_min, detected_at, seq, resolved_at
       FROM conflict WHERE family_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(familyId, cursor, limit) as {
    id: string;
    entity_type: string;
    entity_a: string;
    entity_b: string;
    kind: string;
    delta_min: number;
    detected_at: number;
    seq: number;
    resolved_at: number | null;
  }[];
}
