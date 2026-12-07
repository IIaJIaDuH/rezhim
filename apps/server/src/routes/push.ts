import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { newId } from '../auth.js';
import { badRequest, notFound } from '../errors.js';
import type { RouteContext } from '../http/context.js';
import { iso, isoOrNull, parseBody } from '../http/validate.js';
import { cancelJobs, cancelRequestSchema, listJobs, pushFlagsSchema, scheduleJobs, scheduleRequestSchema } from '../push/service.js';

const subscriptionBody = z
  .object({
    endpoint: z.string().min(20).max(2048).regex(/^https:\/\//, { message: 'endpoint должен быть https://' }),
    keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(200) }).strict(),
    flags: pushFlagsSchema.optional(),
  })
  .strict();

/** Web Push: подписка устройства и отложенные напоминания. */
export function registerPushRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { client, config, now } = ctx;

  app.get('/v1/push/vapid-public-key', async (req) => {
    await ctx.auth(req);
    if (!config.pushEnabled || !config.vapidPublicKey) throw notFound('push_disabled', 'Web Push не включён на сервере');
    return { publicKey: config.vapidPublicKey };
  });

  app.put('/v1/push/subscription', async (req) => {
    const me = await ctx.auth(req);
    const body = subscriptionBody.parse(req.body ?? {});
    const flags = body.flags ?? { early: true, settle: true, late: true, wake: false };
    // Та же проверка, что и перед отправкой: allowlist провайдера, 443, без
    // userinfo, литеральный IP и приватные адреса по DNS. JWT не защищает от
    // того, что родитель запишет подписку на внутренний адрес.
    await ctx.endpointGuard(body.endpoint, ctx.endpointPolicy);
    const existing = client.prepare('SELECT id FROM push_sub WHERE endpoint = ?').get(body.endpoint) as { id: string } | undefined;
    const id = existing?.id ?? newId();

    client
      .prepare(
        `INSERT INTO push_sub (id, family_id, device_id, endpoint, p256dh, auth, flags, created_at, fail_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(endpoint) DO UPDATE SET
           family_id = excluded.family_id,
           device_id = excluded.device_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           flags = excluded.flags,
           revoked_at = NULL,
           fail_count = 0,
           last_error = NULL`,
      )
      .run(id, me.familyId, me.deviceId, body.endpoint, body.keys.p256dh, body.keys.auth, JSON.stringify(flags), now());

    return { subscriptionId: id, flags };
  });

  app.get('/v1/push/subscription', async (req) => {
    const me = await ctx.auth(req);
    const rows = client
      .prepare(
        'SELECT id, endpoint, flags, created_at, last_sent_at, fail_count, last_error FROM push_sub WHERE device_id = ? AND family_id = ? AND revoked_at IS NULL',
      )
      .all(me.deviceId, me.familyId) as {
      id: string;
      endpoint: string;
      flags: string;
      created_at: number;
      last_sent_at: number | null;
      fail_count: number;
      last_error: string | null;
    }[];
    return {
      subscriptions: rows.map((r) => ({
        id: r.id,
        endpoint: r.endpoint,
        flags: pushFlagsSchema.parse(JSON.parse(r.flags || '{}')),
        createdAt: iso(r.created_at),
        lastSentAt: isoOrNull(r.last_sent_at),
        failCount: r.fail_count,
        lastError: r.last_error,
      })),
    };
  });

  app.delete('/v1/push/subscription', async (req) => {
    const me = await ctx.auth(req);
    const body = z.object({ endpoint: z.string().min(20).max(2048).optional() }).strict().parse(req.body ?? {});
    const info = body.endpoint
      ? client.prepare('UPDATE push_sub SET revoked_at = ? WHERE endpoint = ? AND device_id = ?').run(now(), body.endpoint, me.deviceId)
      : client.prepare('UPDATE push_sub SET revoked_at = ? WHERE device_id = ? AND family_id = ?').run(now(), me.deviceId, me.familyId);
    return { revoked: info.changes };
  });

  app.post('/v1/push/schedule', async (req) => {
    const me = await ctx.auth(req);
    const body = parseBody(scheduleRequestSchema, req.body, 'schedule_invalid', 'Некорректный запрос на отложенные уведомления');
    return scheduleJobs(
      client,
      {
        familyId: me.familyId,
        deviceId: me.deviceId,
        now: now(),
        horizonMs: config.pushHorizonHours * 3_600_000,
        maxJobsPerDevice: config.pushMaxJobsPerDevice,
      },
      body,
    );
  });

  app.post('/v1/push/cancel', async (req) => {
    const me = await ctx.auth(req);
    const parsed = cancelRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest('cancel_invalid', 'Некорректный запрос отмены');
    return cancelJobs(client, { familyId: me.familyId, deviceId: me.deviceId }, parsed.data.keys);
  });

  app.get('/v1/push/jobs', async (req) => {
    const me = await ctx.auth(req);
    const jobs = listJobs(client, { familyId: me.familyId, deviceId: me.deviceId });
    return {
      jobs: jobs.map((j) => ({
        id: j.id,
        key: j.unique_key,
        kind: j.kind,
        dueAt: iso(j.due_at),
        status: j.status,
        attempts: j.attempts,
        lastError: j.last_error,
      })),
    };
  });
}
