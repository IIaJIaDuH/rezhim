import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { nextSeq } from '../db/index.js';
import { notFound } from '../errors.js';
import type { RouteContext } from '../http/context.js';
import { iso, parseBody } from '../http/validate.js';
import { entityPayload, readEntity, requireEntity } from '../sync/merge.js';
import { applyBatch, currentCursor, pullChanges } from '../sync/service.js';
import { pullRequestSchema, pushRequestSchema, settingsData } from '../sync/validators.js';

/** Синхронизация журнала (push/pull), настройки семьи и чтение отдельной записи. */
export function registerSyncRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { client, config, db, now } = ctx;
  const seq = () => nextSeq(db);

  app.post('/v1/sync/push', async (req) => {
    const me = await ctx.auth(req);
    const body = parseBody(pushRequestSchema, req.body, 'push_request_invalid', 'Некорректный запрос синхронизации');
    return applyBatch(client, seq, { ...me, maxOps: config.maxOpsPerPush }, body.ops);
  });

  app.post('/v1/sync/pull', async (req) => {
    const me = await ctx.auth(req);
    const body = parseBody(pullRequestSchema, req.body, 'pull_request_invalid', 'Некорректный запрос выгрузки');
    const res = pullChanges(client, me.familyId, body.cursor, Math.min(body.limit, config.maxPullLimit));
    return { ...res, serverNow: iso(now()) };
  });

  app.get('/v1/sync/cursor', async (req) => {
    const me = await ctx.auth(req);
    return { cursor: currentCursor(client, me.familyId) };
  });

  app.get('/v1/settings', async (req) => {
    const me = await ctx.auth(req);
    const row = readEntity(client, me.familyId, 'settings');
    if (!row) return { settings: null };
    return {
      settings: entityPayload(row).data,
      meta: { rev: row.rev, updatedAt: row.updatedAt, byMember: row.byMember, deletedAt: row.deletedAt },
    };
  });

  app.patch('/v1/settings', async (req) => {
    const me = await ctx.auth(req);
    const data = parseBody(settingsData, req.body, 'settings_invalid', 'Некорректные настройки');
    // baseRev = текущий rev настроек: PATCH приходит целиком, поэтому все
    // отличающиеся поля считаются изменёнными этим родителем.
    const currentRev = readEntity(client, me.familyId, 'settings')?.rev ?? 0;
    const res = applyBatch(client, seq, { ...me, maxOps: config.maxOpsPerPush }, [
      {
        operationId: randomUUID(),
        entity: {
          id: 'settings',
          type: 'settings',
          byMember: me.memberId,
          baseRev: currentRev,
          updatedAt: iso(now()),
          tz: 'UTC',
          data: data as unknown as Record<string, unknown>,
        },
      },
    ]);
    const row = requireEntity(client, me.familyId, 'settings');
    return { settings: entityPayload(row).data, rev: row.rev, result: res.ops[0] };
  });

  app.get('/v1/entities/:id', async (req) => {
    const me = await ctx.auth(req);
    const params = z.object({ id: z.string().min(1).max(64) }).parse(req.params);
    const row = readEntity(client, me.familyId, params.id);
    if (!row) throw notFound('entity_not_found', 'Запись не найдена');
    return { entity: entityPayload(row) };
  });
}
