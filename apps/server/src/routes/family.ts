import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { consume, generateInviteCode, hashInviteCode, jwtSecret, newId, normalizeInviteCode, resetBucket, signToken, verifyInviteCode } from '../auth.js';
import { forbidden, notFound, tooMany, unauthorized } from '../errors.js';
import type { RouteContext } from '../http/context.js';
import { iso } from '../http/validate.js';
import { currentCursor } from '../sync/service.js';

/** Семья: приглашение второго родителя, подключение по коду, профиль «я». */
export function registerFamilyRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { client, config, db, now } = ctx;

  app.post('/v1/invites', async (req, reply) => {
    const me = await ctx.auth(req);

    const activeMembers = (
      client.prepare('SELECT COUNT(*) AS c FROM member WHERE family_id = ? AND revoked_at IS NULL').get(me.familyId) as { c: number }
    ).c;
    if (activeMembers >= config.maxMembers) {
      throw forbidden('member_limit', `В семье уже ${activeMembers} родителя — приглашение не нужно`);
    }

    // Ротация: прежние активные коды отзываются, чтобы «утёкший» код не жил вечно.
    client
      .prepare('UPDATE invite SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL AND used_at IS NULL')
      .run(now(), me.familyId);

    const code = generateInviteCode(db);
    const inviteId = newId();
    const ts = now();
    const expiresAt = ts + config.inviteTtlHours * 3_600_000;

    client
      .prepare('INSERT INTO invite (id, family_id, code_hash, created_at, expires_at, created_by_device_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(inviteId, me.familyId, hashInviteCode(db, code), ts, expiresAt, me.deviceId);

    return reply.status(201).send({
      inviteId,
      code,
      expiresAt: iso(expiresAt),
      ttlHours: config.inviteTtlHours,
      note: 'Код показывается один раз, он одноразовый и живёт 24 часа.',
    });
  });

  app.get('/v1/invites/active', async (req) => {
    const me = await ctx.auth(req);
    const row = client
      .prepare(
        'SELECT id, created_at, expires_at FROM invite WHERE family_id = ? AND revoked_at IS NULL AND used_at IS NULL ORDER BY created_at DESC LIMIT 1',
      )
      .get(me.familyId) as { id: string; created_at: number; expires_at: number } | undefined;
    if (!row) return { invite: null };
    return { invite: { inviteId: row.id, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at) } };
  });

  app.post('/v1/join', async (req, reply) => {
    const body = z
      .object({
        code: z.unknown(),
        displayName: z.string().trim().min(1).max(40),
        deviceLabel: z.string().trim().min(1).max(40).default('Устройство партнёра'),
      })
      .strict()
      .parse(req.body ?? {});

    const code = normalizeInviteCode(body.code);

    // Троттлинг по самому коду (защита от перебора 10^6 вариантов) и по IP.
    const codeBucket = consume(client, `invite:code:${code}`, { windowMs: 15 * 60_000, max: 5, maxLockMs: 60 * 60_000 });
    if (!codeBucket.ok) throw tooMany('invite_throttled', 'Слишком много попыток по этому коду', codeBucket.retryAfterSec);

    const ipBucket = consume(client, `invite:ip:${ctx.ipOf(req)}`, { windowMs: 15 * 60_000, max: 20, maxLockMs: 30 * 60_000 });
    if (!ipBucket.ok) throw tooMany('invite_throttled', 'Слишком много попыток подключения', ipBucket.retryAfterSec);

    const fam = client.prepare('SELECT id FROM family LIMIT 1').get() as { id: string } | undefined;
    if (!fam) throw notFound('not_bootstrapped', 'Сервер ещё не настроен');

    const candidates = client
      .prepare('SELECT id, code_hash, expires_at, used_at FROM invite WHERE family_id = ? AND revoked_at IS NULL')
      .all(fam.id) as { id: string; code_hash: string; expires_at: number; used_at: number | null }[];

    const match = candidates.find((c) => verifyInviteCode(db, code, c.code_hash));
    if (!match) throw unauthorized('invite_invalid', 'Код приглашения не найден или отозван');
    if (match.used_at) throw unauthorized('invite_used', 'Этот код уже использован');
    if (match.expires_at < now()) throw unauthorized('invite_expired', 'Срок действия кода истёк');

    const ts = now();
    const memberId = newId();
    const deviceId = newId();

    // Условный INSERT внутри IMMEDIATE-транзакции: гонка двух подключений
    // по разным кодам не приведёт к третьему родителю.
    const outcome = client
      .transaction(() => {
        const inserted = client
          .prepare(
            `INSERT INTO member (id, family_id, display_name, role, created_at)
             SELECT ?, ?, ?, 'parent', ?
             WHERE (SELECT COUNT(*) FROM member WHERE family_id = ? AND revoked_at IS NULL) < ?`,
          )
          .run(memberId, fam.id, body.displayName, ts, fam.id, config.maxMembers);
        if (inserted.changes === 0) return 'full' as const;

        client
          .prepare('INSERT INTO device (id, member_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
          .run(deviceId, memberId, body.deviceLabel, ts, ts);
        const used = client
          .prepare('UPDATE invite SET used_at = ?, used_by_member_id = ? WHERE id = ? AND used_at IS NULL')
          .run(ts, memberId, match.id);
        if (used.changes === 0) throw unauthorized('invite_used', 'Этот код уже использован');
        return 'ok' as const;
      })
      .immediate();

    if (outcome === 'full') throw forbidden('member_limit', 'В семье уже два родителя');

    resetBucket(client, `invite:code:${code}`);

    const token = await signToken(jwtSecret(db, config.jwtSecret), { deviceId, memberId, familyId: fam.id }, config.jwtTtlDays);
    return reply.status(201).send({ token, familyId: fam.id, memberId, deviceId, displayName: body.displayName });
  });

  app.get('/v1/me', async (req) => {
    const me = await ctx.auth(req);
    const members = client
      .prepare('SELECT id, display_name, role FROM member WHERE family_id = ? AND revoked_at IS NULL ORDER BY created_at')
      .all(me.familyId) as { id: string; display_name: string; role: string }[];
    return {
      memberId: me.memberId,
      displayName: me.displayName,
      deviceId: me.deviceId,
      familyId: me.familyId,
      members: members.map((m) => ({ id: m.id, displayName: m.display_name, role: m.role })),
      serverCursor: currentCursor(client, me.familyId),
    };
  });

  /**
   * Имя родителя видно партнёру в подписях записей, поэтому правка — только
   * своего собственного имени; чужое имя меняется только отзывом участника.
   */
  app.patch('/v1/me', async (req) => {
    const me = await ctx.auth(req);
    const body = z
      .object({ displayName: z.string().trim().min(1).max(40) })
      .strict()
      .parse(req.body ?? {});
    client.prepare('UPDATE member SET display_name = ? WHERE id = ? AND family_id = ?').run(body.displayName, me.memberId, me.familyId);
    return { memberId: me.memberId, displayName: body.displayName };
  });
}
