import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import {
  consume,
  generateInviteCode,
  hashInviteCode,
  jwtSecret,
  newId,
  normalizeInviteCode,
  resetBucket,
  signToken,
  verifyInviteCode,
  verifyToken,
} from './auth.js';
import type { Config } from './config.js';
import { nextSeq, type Db } from './db/index.js';
import { AppError, badRequest, forbidden, notFound, tooMany, unauthorized } from './errors.js';
import { entityPayload, readEntity, requireEntity } from './sync/merge.js';
import { applyBatch, currentCursor, pullChanges } from './sync/service.js';
import { pullRequestSchema, pushRequestSchema, settingsData } from './sync/validators.js';
import { cancelJobs, cancelRequestSchema, listJobs, pushFlagsSchema, scheduleJobs, scheduleRequestSchema } from './push/service.js';
import type { PushSender } from './push/sender.js';
import { assertPushEndpoint, type CheckedEndpoint, type EndpointPolicy } from './push/endpoint.js';

export type BuildOptions = {
  config: Config;
  db: Db;
  /** Граница доставки push. В тестах передаётся mock — реальной сети нет. */
  sender?: PushSender;
  /** Для тестов: подмена часов. */
  now?: () => number;
  /** Для тестов: подмена сетевой проверки endpoint (иначе идёт реальный DNS). */
  endpointGuard?: (raw: string, policy: EndpointPolicy) => Promise<CheckedEndpoint>;
};

export type AuthContext = {
  deviceId: string;
  memberId: string;
  familyId: string;
  displayName: string;
};

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function buildApp(opts: BuildOptions): FastifyInstance {
  const { config, db } = opts;
  const client = db.$client;
  const now = opts.now ?? (() => Date.now());
  const endpointGuard = opts.endpointGuard ?? assertPushEndpoint;
  const endpointPolicy: EndpointPolicy = {
    allowlist: config.pushProviderAllowlist,
    allowPrivate: config.pushAllowPrivateEndpoints,
  };

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: config.maxBodyBytes,
    trustProxy: false,
  });

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, JSON.parse(String(body)));
    } catch {
      done(new AppError(400, 'body_invalid_json', 'Тело запроса не является корректным JSON'));
    }
  });

  void app.register(cors, {
    origin: (origin, cb) => {
      // Без Origin — не-браузерный запрос. Браузеру доступ открыт только если его Origin
      // явно перечислен в REZHIM_ALLOWED_ORIGINS; пустой список = браузерные запросы закрыты.
      if (!origin) cb(null, true);
      else if (config.allowedOrigins.includes(origin)) cb(null, true);
      else cb(new AppError(403, 'origin_forbidden', 'Источник не в списке разрешённых'), false);
    },
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      // Заголовки ошибки (Retry-After для 429) идут в ответ рядом с details.retryAfterSec.
      if (err.headers) for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
      void reply.status(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
      return;
    }
    const anyErr = err as { statusCode?: number; code?: string };
    if (anyErr.statusCode === 413) {
      void reply.status(413).send({ error: { code: 'body_too_large', message: 'Слишком большое тело запроса' } });
      return;
    }
    if (anyErr.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      void reply.status(415).send({ error: { code: 'media_type_invalid', message: 'Ожидается Content-Type: application/json' } });
      return;
    }
    if (anyErr.code === 'FST_ERR_VALIDATION') {
      void reply.status(400).send({ error: { code: 'request_invalid', message: 'Некорректный запрос' } });
      return;
    }
    // z.parse() бросает ZodError: наружу — только код и общий текст, подробности в лог.
    if (err instanceof z.ZodError) {
      app.log.warn({ issues: err.issues }, 'тело запроса не прошло схему');
      void reply.status(400).send({ error: { code: 'request_invalid', message: 'Некорректный запрос' } });
      return;
    }
    // Наружу — только общий текст; подробности остаются в логе сервера.
    app.log.error({ err }, 'необработанная ошибка запроса');
    void reply.status(500).send({ error: { code: 'internal', message: 'Внутренняя ошибка сервера' } });
  });

  /* ------------------------------ helpers -------------------------------- */

  const ipOf = (req: FastifyRequest): string => req.ip ?? 'unknown';

  /**
   * Запрос пришёл через reverse-proxy: любой из стандартных forwarded-заголовков
   * присутствует. При trustProxy=false Fastify их игнорирует для req.ip, но сам
   * факт проксирования для loopback-bootstrap важен: иначе nginx на localhost
   * делает любого внешнего клиента «локальным».
   */
  function isProxied(req: FastifyRequest): boolean {
    const h = req.headers;
    return (
      h['x-forwarded-for'] !== undefined ||
      h['x-forwarded-proto'] !== undefined ||
      h['x-forwarded-host'] !== undefined ||
      h['x-real-ip'] !== undefined
    );
  }

  /** Сравнение секрета за постоянное время. */
  function safeEquals(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  /**
   * Первичная настройка. Либо токен из REZHIM_SETUP_TOKEN, либо (если токен не задан)
   * запрос с loopback-адреса, не пришедший через прокси. Публичного «открытого» пути
   * создания владельца нет: за reverse-proxy без токена — всегда 403.
   */
  function requireSetup(req: FastifyRequest): void {
    const bucket = consume(client, `setup:ip:${ipOf(req)}`, { windowMs: 15 * 60_000, max: 10, maxLockMs: 15 * 60_000 });
    if (!bucket.ok) throw tooMany('setup_throttled', 'Слишком много попыток настройки', bucket.retryAfterSec);

    if (config.setupToken) {
      const header = req.headers['x-setup-token'];
      const provided = typeof header === 'string' ? header : '';
      if (!provided || !safeEquals(provided, config.setupToken)) {
        throw unauthorized('setup_token_invalid', 'Некорректный токен настройки');
      }
      return;
    }

    if (!config.allowLoopbackSetup) {
      throw forbidden('setup_disabled', 'Первичная настройка запрещена: задайте REZHIM_SETUP_TOKEN');
    }
    // Через прокси loopback-режим не действует: req.ip будет 127.0.0.1 (адрес nginx),
    // а не клиента, поэтому проверка адреса ничего не доказывает.
    if (isProxied(req)) {
      throw forbidden('setup_proxy_forbidden', 'Первичная настройка без токена недоступна через прокси; задайте REZHIM_SETUP_TOKEN');
    }
    if (!LOOPBACK.has(ipOf(req))) {
      throw forbidden('setup_loopback_only', 'Первичная настройка доступна только с локальной машины');
    }
  }

  /** Кэш проверенных токенов: jose.verify асинхронный, а дёргать его на каждый запрос не нужно. */
  const prepared = new Map<string, { claims: Awaited<ReturnType<typeof verifyToken>>; validUntil: number }>();

  async function auth(req: FastifyRequest): Promise<AuthContext> {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw unauthorized('token_missing', 'Требуется заголовок Authorization: Bearer <token>');
    }
    const token = header.slice('Bearer '.length);

    let claims: Awaited<ReturnType<typeof verifyToken>>;
    const hit = prepared.get(token);
    if (hit && hit.validUntil > now()) {
      claims = hit.claims;
    } else {
      try {
        claims = await verifyToken(jwtSecret(db, config.jwtSecret), token);
      } catch {
        throw unauthorized('token_invalid', 'Токен недействителен или истёк');
      }
      // Кэш живёт ровно до проверенного exp токена — не дольше. exp обязателен (verifyToken).
      prepared.set(token, { claims, validUntil: claims.exp * 1000 });
      if (prepared.size > 500) prepared.clear();
    }

    const dev = client
      .prepare('SELECT id, member_id, revoked_at FROM device WHERE id = ?')
      .get(claims.deviceId) as { id: string; member_id: string; revoked_at: number | null } | undefined;
    if (!dev || dev.revoked_at !== null) throw unauthorized('device_revoked', 'Устройство отозвано');

    const mem = client
      .prepare('SELECT id, family_id, display_name, revoked_at FROM member WHERE id = ?')
      .get(dev.member_id) as { id: string; family_id: string; display_name: string; revoked_at: number | null } | undefined;
    if (!mem || mem.revoked_at !== null) throw unauthorized('member_revoked', 'Родитель отозван');
    if (mem.family_id !== claims.familyId) throw unauthorized('token_invalid', 'Токен не совпадает с семьёй');

    client.prepare('UPDATE device SET last_seen_at = ? WHERE id = ?').run(now(), dev.id);
    return { deviceId: dev.id, memberId: mem.id, familyId: mem.family_id, displayName: mem.display_name };
  }

  /* ------------------------------ routes --------------------------------- */

  app.get('/health', async () => ({ ok: true, time: new Date(now()).toISOString() }));

  app.get('/v1/status', async () => {
    const fam = client.prepare('SELECT id, bootstrapped_at FROM family LIMIT 1').get() as
      | { id: string; bootstrapped_at: number | null }
      | undefined;
    return {
      bootstrapped: Boolean(fam?.bootstrapped_at),
      pushEnabled: config.pushEnabled,
      pushConfigured: Boolean(config.vapidPublicKey && config.vapidPrivateKey),
      version: 'v1',
    };
  });

  app.post('/v1/setup', async (req, reply) => {
    requireSetup(req);

    const fam = client.prepare('SELECT id, bootstrapped_at FROM family LIMIT 1').get() as
      | { id: string; bootstrapped_at: number | null }
      | undefined;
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
        client.prepare('INSERT INTO device (id, member_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(
          deviceId,
          memberId,
          body.deviceLabel,
          ts,
          ts,
        );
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

  app.post('/v1/invites', async (req, reply) => {
    const ctx = await auth(req);

    const activeMembers = (
      client.prepare('SELECT COUNT(*) AS c FROM member WHERE family_id = ? AND revoked_at IS NULL').get(ctx.familyId) as { c: number }
    ).c;
    if (activeMembers >= config.maxMembers) {
      throw forbidden('member_limit', `В семье уже ${activeMembers} родителя — приглашение не нужно`);
    }

    const existing = client
      .prepare('SELECT id FROM invite WHERE family_id = ? AND revoked_at IS NULL AND used_at IS NULL')
      .all(ctx.familyId) as { id: string }[];

    // Ротация: прежние активные коды отзываются, чтобы «утёкший» код не жил вечно.
    for (const e of existing) client.prepare('UPDATE invite SET revoked_at = ? WHERE id = ?').run(now(), e.id);

    const code = generateInviteCode(db);
    const inviteId = newId();
    const ts = now();
    const expiresAt = ts + config.inviteTtlHours * 3_600_000;

    client
      .prepare('INSERT INTO invite (id, family_id, code_hash, created_at, expires_at, created_by_device_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(inviteId, ctx.familyId, hashInviteCode(db, code), ts, expiresAt, ctx.deviceId);

    return reply.status(201).send({
      inviteId,
      code,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlHours: config.inviteTtlHours,
      note: 'Код показывается один раз, он одноразовый и живёт 24 часа.',
    });
  });

  app.get('/v1/invites/active', async (req) => {
    const ctx = await auth(req);
    const row = client
      .prepare(
        'SELECT id, created_at, expires_at FROM invite WHERE family_id = ? AND revoked_at IS NULL AND used_at IS NULL ORDER BY created_at DESC LIMIT 1',
      )
      .get(ctx.familyId) as { id: string; created_at: number; expires_at: number } | undefined;
    if (!row) return { invite: null };
    return {
      invite: {
        inviteId: row.id,
        createdAt: new Date(row.created_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(),
      },
    };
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

    const ipBucket = consume(client, `invite:ip:${ipOf(req)}`, { windowMs: 15 * 60_000, max: 20, maxLockMs: 30 * 60_000 });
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

        client.prepare('INSERT INTO device (id, member_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(
          deviceId,
          memberId,
          body.deviceLabel,
          ts,
          ts,
        );
        const used = client
          .prepare('UPDATE invite SET used_at = ?, used_by_member_id = ? WHERE id = ? AND used_at IS NULL')
          .run(ts, memberId, match.id);
        if (used.changes === 0) throw unauthorized('invite_used', 'Этот код уже использован');
        return 'ok' as const;
      })
      .immediate();

    if (outcome === 'full') throw forbidden('member_limit', 'В семье уже два родителя');

    resetBucket(client, `invite:code:${code}`);

    const token = await signToken(
      jwtSecret(db, config.jwtSecret),
      { deviceId, memberId, familyId: fam.id },
      config.jwtTtlDays,
    );

    return reply.status(201).send({ token, familyId: fam.id, memberId, deviceId, displayName: body.displayName });
  });

  app.get('/v1/me', async (req) => {
    const ctx = await auth(req);
    const members = client
      .prepare('SELECT id, display_name, role, created_at FROM member WHERE family_id = ? AND revoked_at IS NULL ORDER BY created_at')
      .all(ctx.familyId) as { id: string; display_name: string; role: string; created_at: number }[];
    return {
      memberId: ctx.memberId,
      displayName: ctx.displayName,
      deviceId: ctx.deviceId,
      familyId: ctx.familyId,
      members: members.map((m) => ({ id: m.id, displayName: m.display_name, role: m.role })),
      serverCursor: currentCursor(client, ctx.familyId),
    };
  });

  /**
   * Имя родителя видно партнёру в подписях записей, поэтому правка — только
   * своего собственного имени; чужое имя меняется только отзывом участника.
   */
  app.patch('/v1/me', async (req) => {
    const ctx = await auth(req);
    const body = z
      .object({ displayName: z.string().trim().min(1).max(40) })
      .strict()
      .parse(req.body ?? {});

    client.prepare('UPDATE member SET display_name = ? WHERE id = ? AND family_id = ?').run(
      body.displayName,
      ctx.memberId,
      ctx.familyId,
    );
    return { memberId: ctx.memberId, displayName: body.displayName };
  });

  app.get('/v1/devices', async (req) => {
    const ctx = await auth(req);
    const rows = client
      .prepare(
        `SELECT d.id, d.label, d.created_at, d.last_seen_at, d.revoked_at, m.display_name
         FROM device d JOIN member m ON m.id = d.member_id
         WHERE m.family_id = ? ORDER BY d.created_at`,
      )
      .all(ctx.familyId) as { id: string; label: string; created_at: number; last_seen_at: number; revoked_at: number | null; display_name: string }[];

    return {
      devices: rows.map((d) => ({
        id: d.id,
        label: d.label,
        owner: d.display_name,
        isSelf: d.id === ctx.deviceId,
        createdAt: new Date(d.created_at).toISOString(),
        lastSeenAt: new Date(d.last_seen_at).toISOString(),
        revokedAt: d.revoked_at ? new Date(d.revoked_at).toISOString() : null,
      })),
    };
  });

  /**
   * Отзыв устройства. Разрешён владельцу (своего) и любому родителю семьи —
   * иначе потерянный телефон нельзя обезвредить. Нельзя отозвать единственное
   * активное устройство: семья не должна остаться без доступа к своим данным.
   */
  app.delete('/v1/devices/:id', async (req) => {
    const ctx = await auth(req);
    const params = z.object({ id: z.string().min(1).max(64) }).parse(req.params);

    const dev = client
      .prepare('SELECT d.id, d.member_id, d.revoked_at, m.family_id FROM device d JOIN member m ON m.id = d.member_id WHERE d.id = ?')
      .get(params.id) as { id: string; member_id: string; revoked_at: number | null; family_id: string } | undefined;

    if (!dev || dev.family_id !== ctx.familyId) throw notFound('device_not_found', 'Устройство не найдено');
    if (dev.revoked_at !== null) return { revoked: false, alreadyRevoked: true };

    const active = client
      .prepare('SELECT COUNT(*) AS c FROM device d JOIN member m ON m.id = d.member_id WHERE m.family_id = ? AND d.revoked_at IS NULL')
      .get(ctx.familyId) as { c: number };
    if (active.c <= 1) throw forbidden('last_device', 'Нельзя отозвать последнее активное устройство семьи');

    client.prepare('UPDATE device SET revoked_at = ? WHERE id = ?').run(now(), dev.id);
    return { revoked: true, deviceId: dev.id };
  });

  app.post('/v1/sync/push', async (req) => {
    const ctx = await auth(req);
    const parsed = pushRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw badRequest('push_request_invalid', 'Некорректный запрос синхронизации', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    return applyBatch(
      client,
      () => nextSeq(db),
      { familyId: ctx.familyId, memberId: ctx.memberId, deviceId: ctx.deviceId, maxOps: config.maxOpsPerPush },
      parsed.data.ops,
    );
  });

  app.post('/v1/sync/pull', async (req) => {
    const ctx = await auth(req);
    const parsed = pullRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw badRequest('pull_request_invalid', 'Некорректный запрос выгрузки', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const limit = Math.min(parsed.data.limit, config.maxPullLimit);
    const res = pullChanges(client, ctx.familyId, parsed.data.cursor, limit);
    return { ...res, serverNow: new Date(now()).toISOString() };
  });

  app.get('/v1/sync/cursor', async (req) => {
    const ctx = await auth(req);
    return { cursor: currentCursor(client, ctx.familyId) };
  });

  app.get('/v1/settings', async (req) => {
    const ctx = await auth(req);
    const row = readEntity(client, ctx.familyId, 'settings');
    if (!row) return { settings: null };
    return {
      settings: entityPayload(row).data,
      meta: { rev: row.rev, updatedAt: row.updatedAt, byMember: row.byMember, deletedAt: row.deletedAt },
    };
  });

  app.patch('/v1/settings', async (req) => {
    const ctx = await auth(req);
    const parsed = settingsData.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw badRequest('settings_invalid', 'Некорректные настройки', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    // baseRev = текущий rev настроек: PATCH приходит целиком, поэтому все
    // отличающиеся поля считаются изменёнными этим родителем.
    const currentRev = readEntity(client, ctx.familyId, 'settings')?.rev ?? 0;
    const res = applyBatch(
      client,
      () => nextSeq(db),
      { familyId: ctx.familyId, memberId: ctx.memberId, deviceId: ctx.deviceId, maxOps: config.maxOpsPerPush },
      [
        {
          operationId: randomUUID(),
          entity: {
            id: 'settings',
            type: 'settings',
            byMember: ctx.memberId,
            baseRev: currentRev,
            updatedAt: new Date(now()).toISOString(),
            tz: 'UTC',
            data: parsed.data as unknown as Record<string, unknown>,
          },
        },
      ],
    );
    const row = requireEntity(client, ctx.familyId, 'settings');
    return { settings: entityPayload(row).data, rev: row.rev, result: res.ops[0] };
  });

  app.get('/v1/entities/:id', async (req) => {
    const ctx = await auth(req);
    const params = z.object({ id: z.string().min(1).max(64) }).parse(req.params);
    const row = readEntity(client, ctx.familyId, params.id);
    if (!row) throw notFound('entity_not_found', 'Запись не найдена');
    return { entity: entityPayload(row) };
  });

  /* ------------------------------- push ---------------------------------- */

  app.get('/v1/push/vapid-public-key', async (req) => {
    await auth(req);
    if (!config.pushEnabled || !config.vapidPublicKey) throw notFound('push_disabled', 'Web Push не включён на сервере');
    return { publicKey: config.vapidPublicKey };
  });

  app.put('/v1/push/subscription', async (req) => {
    const ctx = await auth(req);
    const body = z
      .object({
        endpoint: z.string().min(20).max(2048).regex(/^https:\/\//, { message: 'endpoint должен быть https://' }),
        keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(200) }).strict(),
        flags: pushFlagsSchema.optional(),
      })
      .strict()
      .parse(req.body ?? {});

    const flags = body.flags ?? { early: true, settle: true, late: true, wake: false };
    // Та же проверка, что и перед отправкой: allowlist провайдера, 443, без
    // userinfo, литеральный IP и приватные адреса по DNS. JWT не защищает от
    // того, что родитель запишет подписку на внутренний адрес.
    await endpointGuard(body.endpoint, endpointPolicy);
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
      .run(id, ctx.familyId, ctx.deviceId, body.endpoint, body.keys.p256dh, body.keys.auth, JSON.stringify(flags), now());

    return { subscriptionId: id, flags };
  });

  app.get('/v1/push/subscription', async (req) => {
    const ctx = await auth(req);
    const rows = client
      .prepare(
        'SELECT id, endpoint, flags, created_at, last_sent_at, fail_count, last_error FROM push_sub WHERE device_id = ? AND family_id = ? AND revoked_at IS NULL',
      )
      .all(ctx.deviceId, ctx.familyId) as {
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
        createdAt: new Date(r.created_at).toISOString(),
        lastSentAt: r.last_sent_at ? new Date(r.last_sent_at).toISOString() : null,
        failCount: r.fail_count,
        lastError: r.last_error,
      })),
    };
  });

  app.delete('/v1/push/subscription', async (req) => {
    const ctx = await auth(req);
    const body = z.object({ endpoint: z.string().min(20).max(2048).optional() }).strict().parse(req.body ?? {});
    const info = body.endpoint
      ? client.prepare('UPDATE push_sub SET revoked_at = ? WHERE endpoint = ? AND device_id = ?').run(now(), body.endpoint, ctx.deviceId)
      : client.prepare('UPDATE push_sub SET revoked_at = ? WHERE device_id = ? AND family_id = ?').run(now(), ctx.deviceId, ctx.familyId);
    return { revoked: info.changes };
  });

  app.post('/v1/push/schedule', async (req) => {
    const ctx = await auth(req);
    const parsed = scheduleRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw badRequest('schedule_invalid', 'Некорректный запрос на отложенные уведомления', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    return scheduleJobs(
      client,
      {
        familyId: ctx.familyId,
        deviceId: ctx.deviceId,
        now: now(),
        horizonMs: config.pushHorizonHours * 3_600_000,
        maxJobsPerDevice: config.pushMaxJobsPerDevice,
      },
      parsed.data,
    );
  });

  app.post('/v1/push/cancel', async (req) => {
    const ctx = await auth(req);
    const parsed = cancelRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest('cancel_invalid', 'Некорректный запрос отмены');
    return cancelJobs(client, { familyId: ctx.familyId, deviceId: ctx.deviceId }, parsed.data.keys);
  });

  app.get('/v1/push/jobs', async (req) => {
    const ctx = await auth(req);
    const jobs = listJobs(client, { familyId: ctx.familyId, deviceId: ctx.deviceId });
    return {
      jobs: jobs.map((j) => ({
        id: j.id,
        key: j.unique_key,
        kind: j.kind,
        dueAt: new Date(j.due_at).toISOString(),
        status: j.status,
        attempts: j.attempts,
        lastError: j.last_error,
      })),
    };
  });

  return app;
}
