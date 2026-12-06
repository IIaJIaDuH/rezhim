import type Database from 'better-sqlite3';
import { badRequest, conflictErr, forbidden } from '../errors.js';
import {
  assertNotForeign,
  applyEntity,
  entityPayload,
  payloadFromSnapshot,
  readEntity,
  type ApplyInput,
  type FieldMap,
} from './merge.js';
import type { EntityType } from './validators.js';
import { detectSleepConflicts } from './conflicts.js';
import type { PushOpInput } from './validators.js';

export type PushResultOp = {
  operationId: string;
  entityId: string;
  status: 'applied' | 'unchanged' | 'duplicate';
  rev: number;
  seq: number | null;
  conflicts: { id: string; kind: string; entityA: string; entityB: string; deltaMin: number }[];
};

export type PushResult = {
  ops: PushResultOp[];
  serverCursor: number;
};

/**
 * Применить батч операций. Всё в одной транзакции better-sqlite3: либо все
 * операции записаны, либо ничего. Идемпотентность — по operationId.
 */
export function applyBatch(
  client: Database.Database,
  nextSeq: () => number,
  ctx: { familyId: string; memberId: string; deviceId: string; maxOps: number },
  ops: PushOpInput[],
): PushResult {
  if (ops.length > ctx.maxOps) {
    throw badRequest('batch_too_large', `Слишком большой батч: ${ops.length} операций, максимум ${ctx.maxOps}`);
  }

  const seen = new Set<string>();
  for (const op of ops) {
    if (seen.has(op.operationId)) throw badRequest('duplicate_operation_in_batch', 'operationId повторяется внутри одного батча');
    seen.add(op.operationId);
  }

  const results: PushResultOp[] = [];

  const tx = client.transaction(() => {
    for (const op of ops) {
      const entityId = op.entity.id;
      assertNotForeign(client, ctx.familyId, entityId);

      const prev = client
        .prepare('SELECT entity_id, seq FROM sync_op WHERE operation_id = ? AND family_id = ?')
        .get(op.operationId, ctx.familyId) as { entity_id: string; seq: number } | undefined;

      if (prev) {
        results.push({
          operationId: op.operationId,
          entityId: prev.entity_id,
          status: 'duplicate',
          rev: readEntity(client, ctx.familyId, prev.entity_id)?.rev ?? 0,
          seq: prev.seq,
          conflicts: [],
        });
        continue;
      }

      if (entityId === 'settings') {
        // Права на настройки семьи — по роли автора токена (capability), а не по тому,
        // кто создал запись: оба родителя (role = parent) имеют полные права.
        // Роль берём из БД, не из claims: клиенту нельзя приписать себе роль.
        // Observer (read-only) — v2; сейчас все активные члены семьи — parent.
        const actor = client
          .prepare('SELECT role FROM member WHERE id = ? AND family_id = ? AND revoked_at IS NULL')
          .get(ctx.memberId, ctx.familyId) as { role: string } | undefined;
        if (!actor) throw forbidden('member_revoked', 'Родитель отозван');
        if (actor.role !== 'parent') throw forbidden('settings_forbidden', 'Роль не позволяет менять настройки семьи');

        // Настройки семьи — единственный экземпляр на семью: удалить их нельзя,
        // иначе семья остаётся без ребёнка и без плана.
        if (op.entity.deletedAt !== undefined && op.entity.deletedAt !== null) {
          throw badRequest('settings_not_deletable', 'Настройки семьи удалить нельзя');
        }
      }

      const input: ApplyInput = {
        familyId: ctx.familyId,
        memberId: ctx.memberId,
        byMember: op.entity.byMember,
        entityId,
        type: op.entity.type,
        tz: op.entity.tz,
        updatedAt: op.entity.updatedAt,
        // Именно как прислано: undefined означает «поле не трогали». Превращение
        // undefined в null воскресило бы удалённую запись при любой правке другого поля.
        deletedAt: op.entity.deletedAt,
        data: op.entity.data ?? {},
        // Partial-патч: если задан, применяется только он (data обязана отсутствовать).
        patch: op.entity.fields,
        baseRev: op.entity.baseRev,
      };

      const applied = applyEntity(client, nextSeq, input);

      const seq = applied.seq;
      if (seq !== null) {
        client
          .prepare(
            `INSERT INTO change_log (seq, family_id, entity_id, entity_type, rev, op, by_member, client_updated_at, server_ts, operation_id, fields, tz)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            seq,
            ctx.familyId,
            entityId,
            op.entity.type,
            applied.entity.rev,
            applied.created ? 'create' : 'update',
            applied.entity.byMember,
            op.entity.updatedAt,
            Date.now(),
            op.operationId,
            JSON.stringify(applied.entity.fields),
            op.entity.tz,
          );

        client
          .prepare('INSERT INTO sync_op (operation_id, family_id, device_id, entity_id, seq, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(op.operationId, ctx.familyId, ctx.deviceId, entityId, seq, Date.now());
      }

      const conflicts = detectSleepConflicts(client, ctx.familyId, applied.entity, nextSeq);
      for (const c of conflicts) {
        client
          .prepare(
            `INSERT INTO change_log (seq, family_id, entity_id, entity_type, rev, op, by_member, client_updated_at, server_ts, operation_id)
             VALUES (?, ?, ?, ?, 0, 'conflict', ?, ?, ?, ?)`,
          )
          .run(c.seq, ctx.familyId, c.id, 'conflict', ctx.memberId, new Date().toISOString(), Date.now(), `conflict:${c.id}`);
      }

      results.push({
        operationId: op.operationId,
        entityId,
        status: applied.seq === null ? 'unchanged' : 'applied',
        rev: applied.entity.rev,
        seq: applied.seq,
        conflicts: conflicts.map((c) => ({ id: c.id, kind: c.kind, entityA: c.entityA, entityB: c.entityB, deltaMin: c.deltaMin })),
      });
    }

    const cursor = currentCursor(client, ctx.familyId);
    return cursor;
  });

  const serverCursor = tx();
  return { ops: results, serverCursor };
}

/** Текущий верх монотонного курсора семьи. */
export function currentCursor(client: Database.Database, familyId: string): number {
  const row = client
    .prepare('SELECT COALESCE(MAX(seq), 0) AS c FROM change_log WHERE family_id = ?')
    .get(familyId) as { c: number };
  return row.c;
}

export type PullResult = {
  changes: { seq: number; kind: 'entity' | 'conflict'; payload: unknown }[];
  cursor: number;
  hasMore: boolean;
};

/**
 * Выдача изменений по монотонному серверному курсору. Клиентские часы не участвуют:
 * `seq` выдаёт сервер, поэтому переживается перевод времени на устройстве.
 */
export function pullChanges(
  client: Database.Database,
  familyId: string,
  cursor: number,
  limit: number,
): PullResult {
  const rows = client
    .prepare(
      `SELECT seq, entity_id, entity_type, rev, op, by_member, client_updated_at, fields, tz FROM change_log
       WHERE family_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(familyId, cursor, limit + 1) as {
    seq: number;
    entity_id: string;
    entity_type: string;
    rev: number;
    op: string;
    by_member: string;
    client_updated_at: string;
    fields: string | null;
    tz: string | null;
  }[];

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);

  const changes: PullResult['changes'] = [];
  for (const r of page) {
    if (r.op === 'conflict') {
      const c = client
        .prepare('SELECT id, entity_type, entity_a, entity_b, kind, delta_min, detected_at, seq, resolved_at FROM conflict WHERE id = ?')
        .get(r.entity_id) as
        | { id: string; entity_type: string; entity_a: string; entity_b: string; kind: string; delta_min: number; detected_at: number; seq: number; resolved_at: number | null }
        | undefined;
      if (!c) continue;
      changes.push({
        seq: r.seq,
        kind: 'conflict',
        payload: {
          id: c.id,
          type: c.entity_type,
          entityA: c.entity_a,
          entityB: c.entity_b,
          kind: c.kind,
          deltaMin: c.delta_min,
          detectedAt: new Date(c.detected_at).toISOString(),
          resolvedAt: c.resolved_at ? new Date(c.resolved_at).toISOString() : null,
        },
      });
      continue;
    }
    // Отдаём снимок на момент rev, а не текущее состояние строки: журнал
    // append-only, и клиент обязан получить каждую ревизию по порядку.
    if (!r.fields) {
      const entity = readEntity(client, familyId, r.entity_id);
      if (!entity) continue;
      changes.push({ seq: r.seq, kind: 'entity', payload: entityPayload(entity) });
      continue;
    }
    changes.push({
      seq: r.seq,
      kind: 'entity',
      payload: payloadFromSnapshot({
        id: r.entity_id,
        type: r.entity_type as EntityType,
        byMember: r.by_member,
        rev: r.rev,
        clientUpdatedAt: r.client_updated_at,
        tz: r.tz,
        fields: JSON.parse(r.fields) as FieldMap,
      }),
    });
  }

  const cursorOut = page.length ? page[page.length - 1]!.seq : cursor;
  return { changes, cursor: cursorOut, hasMore };
}
