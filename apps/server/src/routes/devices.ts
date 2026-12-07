import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { forbidden, notFound } from '../errors.js';
import type { RouteContext } from '../http/context.js';
import { iso, isoOrNull } from '../http/validate.js';

/** Устройства семьи. ИИ-агенты (MCP) — тоже устройства: их видно и можно отозвать здесь же. */
export function registerDeviceRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { client, now } = ctx;

  app.get('/v1/devices', async (req) => {
    const me = await ctx.auth(req);
    const rows = client
      .prepare(
        `SELECT d.id, d.label, d.kind, d.created_at, d.last_seen_at, d.revoked_at, m.display_name
         FROM device d JOIN member m ON m.id = d.member_id
         WHERE m.family_id = ? ORDER BY d.created_at`,
      )
      .all(me.familyId) as {
      id: string;
      label: string;
      kind: string;
      created_at: number;
      last_seen_at: number;
      revoked_at: number | null;
      display_name: string;
    }[];

    return {
      devices: rows.map((d) => ({
        id: d.id,
        label: d.label,
        kind: d.kind,
        owner: d.display_name,
        isSelf: d.id === me.deviceId,
        createdAt: iso(d.created_at),
        lastSeenAt: iso(d.last_seen_at),
        revokedAt: isoOrNull(d.revoked_at),
      })),
    };
  });

  /**
   * Отзыв устройства. Разрешён владельцу (своего) и любому родителю семьи —
   * иначе потерянный телефон нельзя обезвредить. Нельзя отозвать единственное
   * активное устройство: семья не должна остаться без доступа к своим данным.
   * ИИ-агенты в этом подсчёте не участвуют: агент не заменяет телефон родителя.
   */
  app.delete('/v1/devices/:id', async (req) => {
    const me = await ctx.auth(req);
    const params = z.object({ id: z.string().min(1).max(64) }).parse(req.params);

    const dev = client
      .prepare(
        'SELECT d.id, d.kind, d.revoked_at, m.family_id FROM device d JOIN member m ON m.id = d.member_id WHERE d.id = ?',
      )
      .get(params.id) as { id: string; kind: string; revoked_at: number | null; family_id: string } | undefined;

    if (!dev || dev.family_id !== me.familyId) throw notFound('device_not_found', 'Устройство не найдено');
    if (dev.revoked_at !== null) return { revoked: false, alreadyRevoked: true };

    if (dev.kind === 'app') {
      const active = client
        .prepare(
          `SELECT COUNT(*) AS c FROM device d JOIN member m ON m.id = d.member_id
           WHERE m.family_id = ? AND d.revoked_at IS NULL AND d.kind = 'app'`,
        )
        .get(me.familyId) as { c: number };
      if (active.c <= 1) throw forbidden('last_device', 'Нельзя отозвать последнее активное устройство семьи');
    }

    const ts = now();
    client.transaction(() => {
      client.prepare('UPDATE device SET revoked_at = ? WHERE id = ?').run(ts, dev.id);
      // У агента вместе с устройством гаснут и его OAuth-токены.
      client.prepare('UPDATE oauth_grant SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL').run(ts, dev.id);
    })();
    return { revoked: true, deviceId: dev.id };
  });
}
