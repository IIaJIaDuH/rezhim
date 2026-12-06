import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { badRequest, conflictErr, forbidden, notFound } from '../errors.js';
import { flattenFields, unflattenFields, validateData, validatePatch, type EntityType } from './validators.js';

export type FieldValue = { v: unknown; at: string; by: string };
export type FieldMap = Record<string, FieldValue>;

export type EntityRow = {
  id: string;
  familyId: string;
  type: EntityType;
  byMember: string;
  rev: number;
  fields: FieldMap;
  tz: string | null;
  updatedAt: string;
  deletedAt: string | null;
  seq: number;
};

type RawRow = {
  id: string;
  family_id: string;
  type: EntityType;
  by_member: string;
  rev: number;
  fields: string;
  tz: string | null;
  updated_at: string;
  deleted_at: string | null;
  seq: number;
};

function toRow(r: RawRow): EntityRow {
  return {
    id: r.id,
    familyId: r.family_id,
    type: r.type,
    byMember: r.by_member,
    rev: r.rev,
    fields: JSON.parse(r.fields) as FieldMap,
    tz: r.tz,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
    seq: r.seq,
  };
}

export function readEntity(client: Database.Database, familyId: string, id: string): EntityRow | null {
  const row = client.prepare('SELECT * FROM entity WHERE family_id = ? AND id = ?').get(familyId, id) as RawRow | undefined;
  return row ? toRow(row) : null;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

/**
 * Three-way merge по полям.
 *
 * `base` — снимок полей на тот rev, от которого клиент построил операцию.
 * Поле считается изменённым клиентом только если оно отличается от base. Если клиент
 * поле не менял, остаётся текущее значение — то есть правка партнёра не затирается,
 * даже когда клиент прислал целиком устаревшую строку.
 *
 * Если оба родителя меняли одно поле — решает last-write-wins по метке поля.
 */
export function threeWayMerge(
  base: FieldMap,
  current: FieldMap,
  incoming: FieldMap,
): { fields: FieldMap; changed: string[] } {
  const fields: FieldMap = { ...current };
  const changed: string[] = [];

  for (const [key, inc] of Object.entries(incoming)) {
    const b = base[key];
    const clientChanged = !b || !sameValue(b.v, inc.v);
    if (!clientChanged) continue; // клиент поле не трогал — оставляем текущее (возможно, правку партнёра)

    const cur = fields[key];
    if (cur && sameValue(cur.v, inc.v)) continue; // значения уже совпали
    if (cur && Date.parse(cur.at) > Date.parse(inc.at)) continue; // партнёр изменил позже

    fields[key] = inc;
    changed.push(key);
  }

  return { fields, changed };
}

/** Снимок полей на конкретный rev из журнала; null — если снимка нет. */
export function fieldsAtRev(client: Database.Database, familyId: string, entityId: string, rev: number): FieldMap | null {
  if (rev <= 0) return null;
  const row = client
    .prepare('SELECT fields FROM change_log WHERE family_id = ? AND entity_id = ? AND rev = ?')
    .get(familyId, entityId, rev) as { fields: string | null } | undefined;
  if (!row?.fields) return null;
  try {
    return JSON.parse(row.fields) as FieldMap;
  } catch {
    return null;
  }
}

/**
 * Last-write-wins по полю (используется, когда base-снимок недоступен).
 * Сравнение по метке поля; при равенстве меток — детерминированный тай-брейк по автору.
 */
export function mergeFields(existing: FieldMap, incoming: FieldMap): { fields: FieldMap; changed: string[] } {
  const fields: FieldMap = { ...existing };
  const changed: string[] = [];
  for (const [key, cand] of Object.entries(incoming)) {
    const cur = fields[key];
    if (!cur) {
      fields[key] = cand;
      changed.push(key);
      continue;
    }
    const curAt = Date.parse(cur.at);
    const candAt = Date.parse(cand.at);
    if (candAt > curAt || (candAt === curAt && cand.by > cur.by)) {
      fields[key] = cand;
      changed.push(key);
    }
  }
  return { fields, changed };
}

export type ApplyInput = {
  familyId: string;
  memberId: string;
  byMember: string;
  entityId: string;
  type: EntityType;
  tz: string;
  updatedAt: string;
  /** undefined = клиент не трогал удаление; null = явно восстановить; строка = удалить. */
  deletedAt: string | null | undefined;
  /** Полная запись (обязательна для новой сущности). */
  data: Record<string, unknown>;
  /**
   * Partial-патч `{ поле: значение }`: применяются только перечисленные поля,
   * `updatedAt` ставится только им. Для новой сущности патч не допускается.
   */
  patch?: Record<string, unknown>;
  /**
   * rev, от которого клиент построил операцию (обычно последний синхронизированный).
   * Нужен для three-way merge: без него устаревшая копия строки затрёт правку партнёра.
   */
  baseRev: number;
};

export type ApplyResult = {
  entity: EntityRow;
  changed: string[];
  seq: number | null;
  created: boolean;
};

/**
 * Применить одну операцию к таблице entity. Возвращает новую строку и seq изменения
 * (null — если операция ничего не изменила, например повторная доставка).
 */
export function applyEntity(client: Database.Database, nextSeq: () => number, input: ApplyInput): ApplyResult {
  const existing = readEntity(client, input.familyId, input.entityId);

  if (existing && existing.type !== input.type) {
    throw conflictErr('entity_type_mismatch', `Запись ${input.entityId} уже имеет тип «${existing.type}»`);
  }

  // Автор записи фиксируется при создании и не может быть переписан другим родителем.
  // Родитель не может приписать запись партнёру: byMember обязан равняться автору токена.
  if (input.memberId !== input.byMember) {
    throw forbidden('member_mismatch', 'byMember должен совпадать с автором токена');
  }
  const byMember = existing ? existing.byMember : input.memberId;

  // Что именно клиент поменял в этой операции (плоские имена полей → значения).
  // Только эти поля получают метку updatedAt и автора-редактора.
  let changedFlat: Record<string, unknown>;
  if (input.patch !== undefined) {
    if (!existing) {
      throw badRequest('entity_patch_on_create', 'Для новой записи нужна полная data, fields-патч не принимается');
    }
    // Пустой патч допустим только для операции «лишь tombstone» (deletedAt задан):
    // удаление/восстановление не должно рестампить никакое поле данных — клиент
    // шлёт fields:{} + deletedAt, и ни одно поле не получает новую метку.
    const tombstoneOnly = input.deletedAt !== undefined;
    const patch = validatePatch(input.type, input.patch, { allowEmpty: tombstoneOnly });
    if (tombstoneOnly && Object.keys(patch).length === 0) {
      // Ни одного поля данных не меняется: incoming содержит только deletedAt.
      changedFlat = {};
    } else {
      // Собираем целую запись: текущие данные + правка, и валидируем её целиком —
      // инварианты (endAt ≥ startAt и т. п.) проверяются на результате, а не на куске.
      const currentData = unflattenFields(input.type, mapValues(existing.fields));
      const assembled = deepMergeData(input.type, currentData, patch);
      validateData(input.type, assembled);
      changedFlat = flattenFields(input.type, patch);
    }
  } else {
    const data = validateData(input.type, input.data);
    changedFlat = flattenFields(input.type, data);
  }

  // `by` — автор этой правки (редактор), а не создатель записи: так per-field
  // карта показывает, кто поменял поле, и ТЗ §10 «запись партнёра — с именем автора»
  // выполняется для каждого поля отдельно. created-by остаётся в entity.by_member.
  const incoming: FieldMap = {};
  for (const [k, v] of Object.entries(changedFlat)) incoming[k] = { v, at: input.updatedAt, by: input.memberId };

  // deletedAt — тоже поле с LWW. undefined = не трогать, null = явное восстановление,
  // строка = мягкое удаление. Без этого «restore» не мог бы снять tombstone.
  if (input.deletedAt !== undefined) {
    incoming.deletedAt = { v: input.deletedAt, at: input.updatedAt, by: input.memberId };
  }

  // base — снимок на rev, от которого клиент построил операцию. Если снимка нет
  // (старый клиент, очистка журнала), откатываемся к чистому LWW.
  const base = (existing ? fieldsAtRev(client, input.familyId, input.entityId, input.baseRev) : null) ?? {};
  const { fields, changed } = existing ? threeWayMerge(base, existing.fields, incoming) : mergeFields({}, incoming);

  const deletedAt = fields.deletedAt ? (typeof fields.deletedAt.v === 'string' ? fields.deletedAt.v : null) : null;

  // Входящая запись валидна сама по себе, но three-way merge смешивает поля
  // разных родителей: старт от A, конец от B — и можно получить отрицательный
  // интервал, хотя обе операции формально корректны. Проверяем ИТОГ до seq.
  if (changed.length > 0) {
    const merged = unflattenFields(input.type, mapValues(fields));
    try {
      validateData(input.type, merged);
    } catch (e) {
      const detail = e instanceof Error ? e.message : 'данные после merge некорректны';
      throw conflictErr('entity_merge_invalid', `Слияние дало некорректную запись: ${detail}`);
    }
  }

  if (existing && changed.length === 0) {
    return { entity: existing, changed: [], seq: null, created: false };
  }

  const rev = (existing?.rev ?? 0) + 1;
  const seq = nextSeq();
  const serverIso = new Date().toISOString();

  client
    .prepare(
      `INSERT INTO entity (id, family_id, type, by_member, rev, fields, tz, updated_at, deleted_at, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         rev = excluded.rev,
         fields = excluded.fields,
         tz = excluded.tz,
         updated_at = excluded.updated_at,
         deleted_at = excluded.deleted_at,
         seq = excluded.seq`,
    )
    .run(
      input.entityId,
      input.familyId,
      input.type,
      byMember,
      rev,
      JSON.stringify(fields),
      input.tz,
      serverIso,
      deletedAt,
      seq,
    );

  return {
    entity: {
      id: input.entityId,
      familyId: input.familyId,
      type: input.type,
      byMember,
      rev,
      fields,
      tz: input.tz,
      updatedAt: serverIso,
      deletedAt,
      seq,
    },
    changed,
    seq,
    created: !existing,
  };
}

/** Публичное представление сущности для pull. */
export function entityPayload(row: EntityRow) {
  return {
    id: row.id,
    type: row.type,
    byMember: row.byMember,
    rev: row.rev,
    updatedAt: row.updatedAt,
    tz: row.tz,
    deletedAt: row.deletedAt,
    data: unflattenFields(row.type, mapValues(row.fields)),
    fields: row.fields,
  };
}

/**
 * Представление из снимка журнала: pull отдаёт состояние на момент rev,
 * а не текущее — иначе журнал перестаёт быть журналом и теряются промежуточные ревизии.
 */
export function payloadFromSnapshot(args: {
  id: string;
  type: EntityType;
  byMember: string;
  rev: number;
  clientUpdatedAt: string;
  tz: string | null;
  fields: FieldMap;
}) {
  const deletedRaw = args.fields.deletedAt?.v;
  const deletedAt = typeof deletedRaw === 'string' ? deletedRaw : null;
  return {
    id: args.id,
    type: args.type,
    byMember: args.byMember,
    rev: args.rev,
    updatedAt: args.clientUpdatedAt,
    tz: args.tz,
    deletedAt,
    data: unflattenFields(args.type, mapValues(args.fields)),
    fields: args.fields,
  };
}

function mapValues(fields: FieldMap): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) if (k !== 'deletedAt') out[k] = v.v;
  return out;
}

/**
 * Наложить partial-патч на текущие данные. Единственный вложенный объект —
 * `settings.notifications`: его partial мержится с текущим (не заменяет целиком),
 * остальные поля — плоская замена.
 */
function deepMergeData(type: EntityType, current: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (type === 'settings' && k === 'notifications' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cur = out.notifications && typeof out.notifications === 'object' ? (out.notifications as Record<string, unknown>) : {};
      out.notifications = { ...cur, ...(v as Record<string, unknown>) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Проверка, что id не занят чужой семьёй (один инстанс = одна семья, но проверка обязательна). */
export function assertNotForeign(client: Database.Database, familyId: string, id: string): void {
  const row = client.prepare('SELECT family_id FROM entity WHERE id = ?').get(id) as { family_id: string } | undefined;
  if (row && row.family_id !== familyId) throw forbidden('entity_foreign', 'Такой id уже занят другой семьёй');
}

export function requireEntity(client: Database.Database, familyId: string, id: string): EntityRow {
  const row = readEntity(client, familyId, id);
  if (!row) throw notFound('entity_not_found', 'Запись не найдена');
  return row;
}
