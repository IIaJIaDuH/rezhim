import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/** Общее служебное состояние: счётчик монотонных серверных seq, секрет JWT и т. п. */
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

/** Одна семья на инстанс (ТЗ §8: «нескольких семей на инстанс не будет»). */
export const family = sqliteTable('family', {
  id: text('id').primaryKey(),
  createdAt: integer('created_at').notNull(),
  bootstrappedAt: integer('bootstrapped_at'),
});

/** Родитель. Максимум два активных на семью. */
export const member = sqliteTable('member', {
  id: text('id').primaryKey(),
  familyId: text('family_id')
    .notNull()
    .references(() => family.id),
  displayName: text('display_name').notNull(),
  role: text('role').notNull().default('parent'),
  createdAt: integer('created_at').notNull(),
  revokedAt: integer('revoked_at'),
});

/** Устройство = носитель JWT. Привязано к родителю. */
export const device = sqliteTable('device', {
  id: text('id').primaryKey(),
  memberId: text('member_id')
    .notNull()
    .references(() => member.id),
  label: text('label').notNull(),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
  revokedAt: integer('revoked_at'),
});

/**
 * Приглашение: 6 цифр. В БД хранится только HMAC-кодa, сам код не пишется никуда,
 * кроме ответа создавшему родителю.
 */
export const invite = sqliteTable('invite', {
  id: text('id').primaryKey(),
  familyId: text('family_id')
    .notNull()
    .references(() => family.id),
  codeHash: text('code_hash').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  revokedAt: integer('revoked_at'),
  usedAt: integer('used_at'),
  usedByMemberId: text('used_by_member_id'),
  createdByDeviceId: text('created_by_device_id'),
});

export const authAttempt = sqliteTable('auth_attempt', {
  bucketKey: text('bucket_key').primaryKey(),
  count: integer('count').notNull().default(0),
  firstAt: integer('first_at').notNull(),
  lastAt: integer('last_at').notNull(),
  lockedUntil: integer('locked_until'),
});

/**
 * Текущее состояние записи (sleep|feed|diaper|settings).
 * `fields` — карта `{ поле: { v, at, by } }`, что даёт last-write-wins по полю.
 */
export const entity = sqliteTable(
  'entity',
  {
    id: text('id').primaryKey(),
    familyId: text('family_id')
      .notNull()
      .references(() => family.id),
    type: text('type').notNull(),
    byMember: text('by_member').notNull(),
    rev: integer('rev').notNull(),
    fields: text('fields').notNull(),
    tz: text('tz'),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
    seq: integer('seq').notNull(),
  },
  (t) => ({
    famIdx: index('entity_family_idx').on(t.familyId, t.type),
    seqIdx: index('entity_seq_idx').on(t.seq),
  }),
);

/**
 * Append-only журнал изменений; источник для pull-курсора.
 * `fields` — снимок карты полей после этого rev. Он нужен, чтобы операция,
 * построенная от старого rev, не затирала правку партнёра (three-way merge).
 */
export const changeLog = sqliteTable(
  'change_log',
  {
    seq: integer('seq').primaryKey(),
    familyId: text('family_id').notNull(),
    entityId: text('entity_id').notNull(),
    entityType: text('entity_type').notNull(),
    rev: integer('rev').notNull(),
    op: text('op').notNull(),
    byMember: text('by_member').notNull(),
    clientUpdatedAt: text('client_updated_at').notNull(),
    serverTs: integer('server_ts').notNull(),
    operationId: text('operation_id').notNull(),
    fields: text('fields'),
    /** Часовой пояс автора операции на этот rev — pull отдаёт снимок целиком. */
    tz: text('tz'),
  },
  (t) => ({
    famSeqIdx: index('change_log_family_seq_idx').on(t.familyId, t.seq),
  }),
);

/** Идемпотентность push: повторный operationId не создаёт новую ревизию. */
export const syncOp = sqliteTable('sync_op', {
  operationId: text('operation_id').primaryKey(),
  familyId: text('family_id').notNull(),
  deviceId: text('device_id').notNull(),
  entityId: text('entity_id').notNull(),
  seq: integer('seq').notNull(),
  createdAt: integer('created_at').notNull(),
});

/** Плашка «у вас разные записи»: обе строки сохраняются, конфликт фиксируется отдельно. */
export const conflict = sqliteTable(
  'conflict',
  {
    id: text('id').primaryKey(),
    familyId: text('family_id').notNull(),
    entityType: text('entity_type').notNull(),
    entityA: text('entity_a').notNull(),
    entityB: text('entity_b').notNull(),
    pairKey: text('pair_key').notNull(),
    kind: text('kind').notNull(),
    deltaMin: integer('delta_min').notNull(),
    detectedAt: integer('detected_at').notNull(),
    seq: integer('seq').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (t) => ({
    pairIdx: uniqueIndex('conflict_pair_idx').on(t.pairKey),
    seqIdx: index('conflict_seq_idx').on(t.seq),
  }),
);

/** Подписка Web Push (один endpoint = одна подписка). */
export const pushSub = sqliteTable(
  'push_sub',
  {
    id: text('id').primaryKey(),
    familyId: text('family_id').notNull(),
    deviceId: text('device_id')
      .notNull()
      .references(() => device.id),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    flags: text('flags').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
    lastSentAt: integer('last_sent_at'),
    failCount: integer('fail_count').notNull().default(0),
    lastError: text('last_error'),
    revokedAt: integer('revoked_at'),
  },
  (t) => ({
    endpointIdx: uniqueIndex('push_sub_endpoint_idx').on(t.endpoint),
    deviceIdx: index('push_sub_device_idx').on(t.deviceId),
  }),
);

/** Отложенная доставка: job переживает перезапуск сервера. */
export const pushJob = sqliteTable(
  'push_job',
  {
    id: text('id').primaryKey(),
    familyId: text('family_id').notNull(),
    deviceId: text('device_id')
      .notNull()
      .references(() => device.id),
    dedupeKey: text('dedupe_key').notNull(),
    uniqueKey: text('unique_key').notNull(),
    kind: text('kind').notNull(),
    dueAt: integer('due_at').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    status: text('status').notNull().default('pending'),
    createdAt: integer('created_at').notNull(),
    sentAt: integer('sent_at'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    deferredCount: integer('deferred_count').notNull().default(0),
  },
  (t) => ({
    uniqueIdx: uniqueIndex('push_job_unique_idx').on(t.uniqueKey),
    dueIdx: index('push_job_due_idx').on(t.status, t.dueAt),
    deviceIdx: index('push_job_device_idx').on(t.deviceId, t.status),
  }),
);

export const schema = {
  meta,
  family,
  member,
  device,
  invite,
  authAttempt,
  entity,
  changeLog,
  syncOp,
  conflict,
  pushSub,
  pushJob,
};
