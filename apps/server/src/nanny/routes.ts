import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { consume } from '../auth.js';
import { badRequest, forbidden, tooMany } from '../errors.js';
import type { AuthContext, RouteContext } from '../http/context.js';
import { parseBody } from '../http/validate.js';
import { NannyHub, type NannyRole } from './hub.js';

const role = z.enum(['camera', 'parent']);

const pollBody = z
  .object({
    role,
    /** Последний полученный seq; -1 — «начать с текущего момента» (без старых сообщений). */
    after: z.number().int().min(-1),
  })
  .strict();

const signalBody = z
  .object({
    role,
    to: z.string().uuid().nullable().default(null),
    type: z.enum(['hello', 'offer', 'answer', 'ice', 'bye', 'state']),
    data: z.unknown().optional(),
  })
  .strict()
  .refine((v) => JSON.stringify(v.data ?? null).length <= 64 * 1024, { message: 'Слишком большое сообщение', path: ['data'] });

const alertBody = z
  .object({
    kind: z.enum(['cry', 'noise', 'test']),
    /** Громкость в дБ относительно фона — для подписи уведомления. */
    level: z.number().min(0).max(120).optional(),
  })
  .strict();

const ALERT_TEXT = {
  cry: { title: 'Малыш плачет', body: 'Видеоняня слышит плач. Откройте «Режим», чтобы посмотреть камеру.' },
  noise: { title: 'Шум у кроватки', body: 'Видеоняня заметила звук. Загляните в камеру.' },
  test: { title: 'Видеоняня на связи', body: 'Проверка уведомлений: тревога о плаче придёт так же.' },
} as const;

/** Видеоняня: ICE-серверы, сигналинг WebRTC (long-poll) и тревога о плаче через Web Push. */
export function registerNannyRoutes(app: FastifyInstance, ctx: RouteContext, _authToken: (token: string) => Promise<AuthContext>): void {
  const { client, config, now } = ctx;
  const hub = new NannyHub(now);
  app.addHook('onClose', async () => hub.close());

  const deviceInfo = (me: AuthContext) => {
    const row = client.prepare('SELECT label, kind FROM device WHERE id = ?').get(me.deviceId) as { label: string; kind: string } | undefined;
    if (row?.kind === 'agent') throw forbidden('agent_not_allowed', 'ИИ-агенту видеоняня недоступна');
    return { label: row?.label ?? 'Телефон', owner: me.displayName };
  };

  const presence = (me: AuthContext, r: NannyRole) => hub.touch(me.familyId, { deviceId: me.deviceId, role: r, ...deviceInfo(me) });

  const peersOut = (me: AuthContext) =>
    hub.peers(me.familyId, me.deviceId).map((p) => ({ deviceId: p.deviceId, role: p.role, label: p.label, owner: p.owner }));

  app.post('/v1/nanny/config', async (req) => {
    const me = await ctx.auth(req);
    deviceInfo(me);
    const iceServers: { urls: string[]; username?: string; credential?: string }[] = [];
    if (config.stunUrls.length) iceServers.push({ urls: config.stunUrls });
    if (config.turnUrls.length) iceServers.push({ urls: config.turnUrls, username: config.turnUsername, credential: config.turnCredential });
    return { iceServers, pollHoldMs: config.nannyPollHoldMs, deviceId: me.deviceId, pushConfigured: config.pushEnabled && Boolean(config.vapidPublicKey) };
  });

  app.post('/v1/nanny/poll', async (req, reply) => {
    const me = await ctx.auth(req);
    const body = parseBody(pollBody, req.body, 'nanny_poll_invalid', 'Некорректный запрос видеоняни');
    presence(me, body.role);
    if (body.after < 0) return { seq: hub.cursor, messages: [], peers: peersOut(me) };

    const abort = new AbortController();
    req.raw.on('close', () => abort.abort());
    const messages = await hub.wait(me.familyId, me.deviceId, body.after, config.nannyPollHoldMs, abort.signal);
    if (reply.sent) return reply;
    presence(me, body.role);
    const seq = messages.length ? messages[messages.length - 1]!.seq : Math.max(body.after, 0);
    return {
      seq,
      messages: messages.map((m) => ({ seq: m.seq, from: m.from, fromRole: m.fromRole, type: m.type, data: m.data })),
      peers: peersOut(me),
    };
  });

  app.post('/v1/nanny/signal', async (req) => {
    const me = await ctx.auth(req);
    const body = parseBody(signalBody, req.body, 'nanny_signal_invalid', 'Некорректное сообщение видеоняни');
    const bucket = consume(client, `nanny:signal:${me.deviceId}`, { windowMs: 60_000, max: 600, maxLockMs: 60_000, now: now() });
    if (!bucket.ok) throw tooMany('nanny_throttled', 'Слишком много сообщений видеоняни', bucket.retryAfterSec);
    presence(me, body.role);
    if (body.to !== null && !hub.peers(me.familyId).some((p) => p.deviceId === body.to)) {
      throw badRequest('nanny_peer_gone', 'Второй телефон уже отключился от видеоняни');
    }
    const msg = hub.send(me.familyId, { from: me.deviceId, fromRole: body.role, to: body.to, type: body.type, data: body.data ?? null });
    if (body.type === 'bye') hub.leave(me.familyId, me.deviceId);
    return { seq: msg.seq, peers: peersOut(me) };
  });

  /**
   * Тревога с телефона-камеры: всем остальным телефонам семьи — Web Push (даже
   * если приложение закрыто) и сообщение в сигналинг (если открыт экран няни).
   * Тихие часы и флаги напоминаний здесь не действуют: это тревога, не совет.
   */
  app.post('/v1/nanny/alert', async (req) => {
    const me = await ctx.auth(req);
    const body = parseBody(alertBody, req.body, 'nanny_alert_invalid', 'Некорректная тревога видеоняни');
    const info = deviceInfo(me);
    const windowMs = body.kind === 'test' ? 10_000 : 60_000;
    const bucket = consume(client, `nanny:alert:${me.deviceId}`, { windowMs, max: 1, maxLockMs: windowMs, now: now() });
    if (!bucket.ok) return { delivered: 0, throttled: true, retryAfterSec: bucket.retryAfterSec };

    hub.send(me.familyId, { from: me.deviceId, fromRole: 'camera', to: null, type: 'alert', data: { kind: body.kind, level: body.level ?? null, label: info.label } });

    const subs = client
      .prepare(
        `SELECT s.id, s.endpoint, s.p256dh, s.auth FROM push_sub s JOIN device d ON d.id = s.device_id
         WHERE s.family_id = ? AND s.device_id != ? AND s.revoked_at IS NULL AND d.revoked_at IS NULL`,
      )
      .all(me.familyId, me.deviceId) as { id: string; endpoint: string; p256dh: string; auth: string }[];

    const text = ALERT_TEXT[body.kind];
    let delivered = 0;
    await Promise.all(
      subs.map(async (sub) => {
        const res = await ctx.sender.send({
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
          title: text.title,
          body: text.body,
          ttlSec: 120,
          topic: 'nanny-alert',
          key: 'nanny-alert',
          url: '/?nanny=watch',
        });
        if (res.ok) {
          delivered++;
          client.prepare('UPDATE push_sub SET last_sent_at = ? WHERE id = ?').run(now(), sub.id);
        } else {
          client.prepare('UPDATE push_sub SET fail_count = fail_count + 1, last_error = ? WHERE id = ?').run(res.error.slice(0, 300), sub.id);
          if (res.unsubscribe) client.prepare('UPDATE push_sub SET revoked_at = ? WHERE id = ?').run(now(), sub.id);
        }
      }),
    );
    return { delivered, subscribers: subs.length, throttled: false };
  });
}
