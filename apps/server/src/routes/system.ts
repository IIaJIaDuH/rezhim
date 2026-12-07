import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { jwtSecret, newId, signToken } from '../auth.js';
import { forbidden } from '../errors.js';
import type { RouteContext } from '../http/context.js';
import { iso } from '../http/validate.js';

type FamilyRow = { id: string; bootstrapped_at: number | null };

/** Здоровье, статус сервера и первичная настройка семьи. */
export function registerSystemRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { client, config, db, now } = ctx;
  const family = () => client.prepare('SELECT id, bootstrapped_at FROM family LIMIT 1').get() as FamilyRow | undefined;

  app.get('/health', async () => ({ ok: true, time: iso(now()) }));

  app.get('/v1/status', async () => ({
    bootstrapped: Boolean(family()?.bootstrapped_at),
    pushEnabled: config.pushEnabled,
    pushConfigured: Boolean(config.vapidPublicKey && config.vapidPrivateKey),
    mcpEnabled: Boolean(config.publicUrl),
    version: 'v1',
  }));

  app.post('/v1/setup', async (req, reply) => {
    ctx.requireSetup(req);

    const fam = family();
    if (fam?.bootstrapped_at) {
      throw forbidden('already_bootstrapped', 'Сервер уже настроен; добавьте второго родителя кодом приглашения');
    }

    const body = z
      .object({
        displayName: z.string().trim().min(1).max(40),
        deviceLabel: z.string().trim().min(1).max(40).default('Основное устройство'),
      })
      .strict()
      .parse(req.body ?? {});

    const familyId = fam?.id ?? newId();
    const memberId = newId();
    const deviceId = newId();
    const ts = now();

    client
      .transaction(() => {
        if (!fam) client.prepare('INSERT INTO family (id, created_at) VALUES (?, ?)').run(familyId, ts);
        client
          .prepare('INSERT INTO member (id, family_id, display_name, role, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(memberId, familyId, body.displayName, 'parent', ts);
        client
          .prepare('INSERT INTO device (id, member_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
          .run(deviceId, memberId, body.deviceLabel, ts, ts);
        client.prepare('UPDATE family SET bootstrapped_at = ? WHERE id = ?').run(ts, familyId);
      })
      .immediate();

    const token = await signToken(jwtSecret(db, config.jwtSecret), { deviceId, memberId, familyId }, config.jwtTtlDays);

    return reply.status(201).send({
      token,
      familyId,
      memberId,
      deviceId,
      displayName: body.displayName,
      ttlDays: config.jwtTtlDays,
      note: 'Сохраните токен на устройстве — это единственный ключ доступа. Паролей в системе нет.',
    });
  });
}
