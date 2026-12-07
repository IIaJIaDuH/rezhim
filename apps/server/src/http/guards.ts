import type { FastifyRequest } from 'fastify';
import { consume, jwtSecret, verifyToken } from '../auth.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { forbidden, tooMany, unauthorized } from '../errors.js';
import type { AuthContext } from './context.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export const ipOf = (req: FastifyRequest): string => req.ip ?? 'unknown';

/**
 * Запрос пришёл через reverse-proxy: любой из стандартных forwarded-заголовков
 * присутствует. При trustProxy=false Fastify их игнорирует для req.ip, но сам
 * факт проксирования для loopback-bootstrap важен: иначе nginx на localhost
 * делает любого внешнего клиента «локальным».
 */
export function isProxied(req: FastifyRequest): boolean {
  const h = req.headers;
  return (
    h['x-forwarded-for'] !== undefined ||
    h['x-forwarded-proto'] !== undefined ||
    h['x-forwarded-host'] !== undefined ||
    h['x-real-ip'] !== undefined
  );
}

/** Сравнение секрета за постоянное время. */
export function safeEquals(a: string, b: string): boolean {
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
export function makeSetupGuard(config: Config, client: Db['$client']) {
  return function requireSetup(req: FastifyRequest): void {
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
  };
}

type Claims = Awaited<ReturnType<typeof verifyToken>>;

/** Достать Bearer-токен из заголовка Authorization. */
export function bearerOf(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length);
}

/**
 * Проверка токена устройства. Подпись проверяется один раз и кэшируется до exp,
 * а отзыв устройства/родителя — на каждый запрос по БД.
 */
export function makeTokenAuth(config: Config, db: Db, now: () => number) {
  const client = db.$client;
  const prepared = new Map<string, { claims: Claims; validUntil: number }>();

  async function authToken(token: string): Promise<AuthContext> {
    let claims: Claims;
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

  async function auth(req: FastifyRequest): Promise<AuthContext> {
    const token = bearerOf(req);
    if (!token) throw unauthorized('token_missing', 'Требуется заголовок Authorization: Bearer <token>');
    return authToken(token);
  }

  return { auth, authToken };
}
