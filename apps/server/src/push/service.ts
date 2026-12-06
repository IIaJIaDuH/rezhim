import type Database from 'better-sqlite3';
import { z } from 'zod';
import { badRequest, notFound, tooMany } from '../errors.js';
import { iso } from '../sync/validators.js';

export const pushFlagsSchema = z
  .object({
    early: z.boolean().default(true),
    settle: z.boolean().default(true),
    late: z.boolean().default(true),
    wake: z.boolean().default(false),
  })
  .strict();

export type PushFlags = z.infer<typeof pushFlagsSchema>;

export const scheduleItemSchema = z
  .object({
    key: z.string().min(4).max(96).regex(/^[A-Za-z0-9_.:-]+$/, { message: 'key — [A-Za-z0-9_.:-]' }),
    kind: z.enum(['early', 'settle', 'late', 'wake']),
    dueAt: iso,
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(500),
  })
  .strict();

export const scheduleRequestSchema = z
  .object({
    jobs: z.array(scheduleItemSchema).min(1),
    quietStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    quietEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    tz: z.string().min(1).max(64).optional(),
  })
  .strict();

export const cancelRequestSchema = z
  .object({
    keys: z.array(z.string().min(4).max(96)).min(1),
  })
  .strict();

export type ScheduleItem = z.infer<typeof scheduleItemSchema>;

/** Тихие часы: интервал может переходить через полночь (22:00–07:00). */
export function inQuietHours(at: Date, quietStart: string, quietEnd: string, tz: string): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(at)
    .filter((p) => p.type === 'hour' || p.type === 'minute');
  const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const mins = hh * 60 + mm;
  const [sh = 0, sm = 0] = quietStart.split(':').map(Number);
  const [eh = 0, em = 0] = quietEnd.split(':').map(Number);
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  if (start === end) return false;
  return start < end ? mins >= start && mins < end : mins >= start || mins < end;
}

export type ScheduleResultOp = {
  key: string;
  status: 'scheduled' | 'deferred' | 'suppressed' | 'replaced';
  dueAt: string;
  jobId: string;
  reason?: string;
};

export type ScheduleResult = {
  jobs: ScheduleResultOp[];
  serverNow: string;
};

/**
 * Поставить отложенные доставки. `dueAt` приходит от клиента (он знает план),
 * но валидируется: не в прошлом, не дальше horizon, не больше N на устройство.
 * Повторный `key` заменяет job (reschedule), а не дублирует его.
 */
export function scheduleJobs(
  client: Database.Database,
  ctx: {
    familyId: string;
    deviceId: string;
    now: number;
    horizonMs: number;
    maxJobsPerDevice: number;
  },
  req: { jobs: ScheduleItem[]; quietStart?: string; quietEnd?: string; tz?: string },
): ScheduleResult {
  const subs = client
    .prepare("SELECT id, flags FROM push_sub WHERE device_id = ? AND family_id = ? AND revoked_at IS NULL")
    .all(ctx.deviceId, ctx.familyId) as { id: string; flags: string }[];

  if (subs.length === 0) throw notFound('push_not_subscribed', 'У устройства нет активной подписки Web Push');

  const flagsBySub = subs.map((s) => ({ id: s.id, flags: pushFlagsSchema.parse(JSON.parse(s.flags || '{}')) }));
  const anyEnabled = flagsBySub.some((s) => Object.values(s.flags).some(Boolean));
  if (!anyEnabled) throw badRequest('push_flags_off', 'Все уведомления на устройстве выключены');

  const horizon = ctx.now + ctx.horizonMs;
  const tz = req.tz ?? 'UTC';

  // Дубликаты key внутри одного запроса — это один job (последний выигрывает),
  // а не несколько: квоту они не раздули.
  const byKey = new Map<string, ScheduleItem>();
  for (const job of req.jobs) byKey.set(job.key, job);
  const jobs = [...byKey.values()];

  const activeCount = (
    client
      .prepare("SELECT COUNT(*) AS c FROM push_job WHERE device_id = ? AND status = 'pending'")
      .get(ctx.deviceId) as { c: number }
  ).c;

  // Замена существующего pending job по тому же key не создаёт новую запись —
  // учитываем только те key, которых ещё нет среди активных.
  const existingKeys = new Set(
    (
      client
        .prepare("SELECT unique_key FROM push_job WHERE device_id = ? AND status = 'pending'")
        .all(ctx.deviceId) as { unique_key: string }[]
    ).map((r) => r.unique_key),
  );
  const willBeNew = jobs.filter((j) => {
    if (!flagsBySub.some((s) => s.flags[j.kind])) return false; // suppressed — квоту не занимает
    return !existingKeys.has(`${ctx.deviceId}:${j.key}`);
  }).length;

  if (activeCount + willBeNew > ctx.maxJobsPerDevice) {
    throw tooMany(
      'push_job_limit',
      `Слишком много отложенных доставок: есть ${activeCount}, добавляется ${willBeNew}, максимум ${ctx.maxJobsPerDevice} на устройство`,
    );
  }

  const out: ScheduleResultOp[] = [];

  const tx = client.transaction(() => {
    for (const job of jobs) {
      const dueMs = Date.parse(job.dueAt);
      if (!Number.isFinite(dueMs)) throw badRequest('push_due_invalid', 'dueAt — корректная ISO-дата');
      if (dueMs < ctx.now - 60_000) throw badRequest('push_due_past', 'dueAt уже прошёл');
      if (dueMs > horizon) {
        throw badRequest(
          'push_due_horizon',
          `dueAt дальше допустимого горизонта ${Math.round(ctx.horizonMs / 3_600_000)} ч`,
        );
      }

      const enabled = flagsBySub.some((s) => s.flags[job.kind]);
      if (!enabled) {
        // Индивидуальный флаг выключен — job не создаём, но честно говорим почему.
        out.push({ key: job.key, status: 'suppressed', dueAt: job.dueAt, jobId: '', reason: `flag_${job.kind}_off` });
        continue;
      }

      let dueAt = job.dueAt;
      let reason: string | undefined;
      let deferred = 0;

      if (req.quietStart && req.quietEnd && inQuietHours(new Date(dueMs), req.quietStart, req.quietEnd, tz)) {
        dueAt = shiftPastQuiet(dueMs, req.quietStart, req.quietEnd, tz);
        deferred = 1;
        reason = 'quiet_hours';
      }

      const jobId = crypto.randomUUID();
      const dedupeKey = `${ctx.deviceId}:${job.key}`;
      const wasActive = existingKeys.has(dedupeKey);

      client
        .prepare(
          `INSERT INTO push_job (id, family_id, device_id, dedupe_key, unique_key, kind, due_at, title, body, status, created_at, deferred_count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
           ON CONFLICT(unique_key) DO UPDATE SET
             kind = excluded.kind,
             due_at = excluded.due_at,
             title = excluded.title,
             body = excluded.body,
             status = 'pending',
             sent_at = NULL,
             attempts = 0,
             last_error = NULL,
             deferred_count = excluded.deferred_count`,
        )
        .run(jobId, ctx.familyId, ctx.deviceId, dedupeKey, dedupeKey, job.kind, Date.parse(dueAt), job.title, job.body, ctx.now, deferred);

      const stored = client.prepare('SELECT id FROM push_job WHERE unique_key = ?').get(dedupeKey) as { id: string };

      out.push({
        key: job.key,
        status: deferred ? 'deferred' : wasActive ? 'replaced' : 'scheduled',
        dueAt,
        jobId: stored.id,
        reason,
      });
    }
  });

  tx();
  return { jobs: out, serverNow: new Date(ctx.now).toISOString() };
}

/** Сдвинуть на конец тихих часов (округляем до минуты). */
function shiftPastQuiet(dueMs: number, quietStart: string, quietEnd: string, tz: string): string {
  let t = dueMs;
  for (let i = 0; i < 24 * 60; i++) {
    if (!inQuietHours(new Date(t), quietStart, quietEnd, tz)) break;
    t += 60_000;
  }
  return new Date(t).toISOString();
}

export type CancelResult = { cancelled: string[]; notFound: string[] };

export function cancelJobs(client: Database.Database, ctx: { familyId: string; deviceId: string }, keys: string[]): CancelResult {
  const cancelled: string[] = [];
  const missing: string[] = [];
  const tx = client.transaction(() => {
    for (const key of keys) {
      const info = client
        .prepare("UPDATE push_job SET status = 'cancelled' WHERE unique_key = ? AND device_id = ? AND family_id = ? AND status = 'pending'")
        .run(`${ctx.deviceId}:${key}`, ctx.deviceId, ctx.familyId);
      if (info.changes > 0) cancelled.push(key);
      else missing.push(key);
    }
  });
  tx();
  return { cancelled, notFound: missing };
}

export type DueJob = {
  id: string;
  deviceId: string;
  familyId: string;
  kind: string;
  title: string;
  body: string;
  dueAt: number;
  attempts: number;
};

export function claimDueJobs(client: Database.Database, now: number, limit = 20): DueJob[] {
  const rows = client
    .prepare(
      `SELECT id, device_id, family_id, kind, title, body, due_at, attempts FROM push_job
       WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT ?`,
    )
    .all(now, limit) as DueJobRow[];

  return rows.map((r) => ({
    id: r.id,
    deviceId: r.device_id,
    familyId: r.family_id,
    kind: r.kind,
    title: r.title,
    body: r.body,
    dueAt: r.due_at,
    attempts: r.attempts,
  }));
}

type DueJobRow = {
  id: string;
  device_id: string;
  family_id: string;
  kind: string;
  title: string;
  body: string;
  due_at: number;
  attempts: number;
};

export function markSent(client: Database.Database, id: string, now: number): void {
  client.prepare("UPDATE push_job SET status = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?").run(now, id);
}

export function markFailed(client: Database.Database, id: string, now: number, error: string): void {
  client
    .prepare(
      `UPDATE push_job SET status = CASE WHEN attempts + 1 >= 3 THEN 'failed' ELSE 'pending' END,
              attempts = attempts + 1, last_error = ?
       WHERE id = ?`,
    )
    .run(error.slice(0, 300), id);
}

export function listJobs(client: Database.Database, ctx: { familyId: string; deviceId: string }) {
  return client
    .prepare(
      `SELECT id, unique_key, kind, due_at, status, attempts, last_error FROM push_job
       WHERE device_id = ? AND family_id = ? AND status IN ('pending','deferred','failed')
       ORDER BY due_at ASC LIMIT 100`,
    )
    .all(ctx.deviceId, ctx.familyId) as { id: string; unique_key: string; kind: string; due_at: number; status: string; attempts: number; last_error: string | null }[];
}
