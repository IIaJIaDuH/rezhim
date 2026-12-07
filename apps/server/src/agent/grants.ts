import { createHash, randomBytes } from 'node:crypto';
import { jwtSecret, newId, randomToken, signToken } from '../auth.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';

/**
 * Доступ ИИ-агента к семье. Агент — это отдельное устройство (device.kind='agent')
 * от имени конкретного родителя: его записи подписаны этим родителем, а отозвать
 * его можно там же, где и потерянный телефон (Настройки → Устройства).
 */

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const base64urlSha256 = (s: string): string => createHash('sha256').update(s).digest('base64url');

/** Без похожих символов (0/O, 1/I/L): код читают с экрана и вводят руками. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateConnectCode(): string {
  const bytes = randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[bytes[i]! % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** «abcd efgh», «ABCD-EFGH» → «ABCD-EFGH»; мусор — null. */
export function normalizeConnectCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 8 || [...s].some((c) => !ALPHABET.includes(c))) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

type Client = Db['$client'];

/** Новый код подключения родителя; прежний неиспользованный код гаснет. */
export function issueConnectCode(client: Client, args: { familyId: string; memberId: string; now: number; ttlMin: number }) {
  const code = generateConnectCode();
  const expiresAt = args.now + args.ttlMin * 60_000;
  client.transaction(() => {
    client.prepare("DELETE FROM oauth_code WHERE member_id = ? AND kind = 'connect' AND used_at IS NULL").run(args.memberId);
    client
      .prepare("INSERT INTO oauth_code (hash, kind, family_id, member_id, created_at, expires_at) VALUES (?, 'connect', ?, ?, ?, ?)")
      .run(sha256(code), args.familyId, args.memberId, args.now, expiresAt);
  })();
  return { code, expiresAt };
}

/**
 * Погасить код подключения. Возвращает родителя, от имени которого подключается
 * агент, или null (нет такого кода / истёк / использован / родитель отозван).
 */
export function redeemConnectCode(client: Client, code: string, now: number): { familyId: string; memberId: string } | null {
  return client
    .transaction(() => {
      const row = client
        .prepare("SELECT family_id, member_id, expires_at, used_at FROM oauth_code WHERE hash = ? AND kind = 'connect'")
        .get(sha256(code)) as { family_id: string; member_id: string; expires_at: number; used_at: number | null } | undefined;
      if (!row || row.used_at !== null || row.expires_at < now) return null;
      const member = client.prepare('SELECT revoked_at FROM member WHERE id = ?').get(row.member_id) as { revoked_at: number | null } | undefined;
      if (!member || member.revoked_at !== null) return null;
      client.prepare('UPDATE oauth_code SET used_at = ? WHERE hash = ?').run(now, sha256(code));
      return { familyId: row.family_id, memberId: row.member_id };
    })
    .immediate();
}

/** Устройство-агент для родителя. */
export function createAgentDevice(client: Client, args: { memberId: string; label: string; now: number }): string {
  const deviceId = newId();
  client
    .prepare("INSERT INTO device (id, member_id, label, kind, created_at, last_seen_at) VALUES (?, ?, ?, 'agent', ?, ?)")
    .run(deviceId, args.memberId, args.label.slice(0, 40) || 'ИИ-агент', args.now, args.now);
  return deviceId;
}

/** JWT доступа агента — тот же формат, что у телефона, но короче живёт. */
export function signAgentToken(db: Db, config: Config, claims: { deviceId: string; memberId: string; familyId: string }, ttlHours: number) {
  return signToken(jwtSecret(db, config.jwtSecret), claims, ttlHours / 24);
}

/** Выдать пару access/refresh для OAuth-клиента. */
export async function issueGrant(
  db: Db,
  config: Config,
  args: { familyId: string; memberId: string; deviceId: string; clientId: string; now: number },
) {
  const refresh = randomToken(32);
  db.$client
    .prepare(
      'INSERT INTO oauth_grant (id, family_id, device_id, client_id, refresh_hash, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(newId(), args.familyId, args.deviceId, args.clientId, sha256(refresh), 'rezhim', args.now, args.now + config.mcpRefreshTtlDays * 86_400_000);
  const access = await signAgentToken(db, config, args, config.mcpAccessTtlHours);
  return tokenResponse(access, refresh, config);
}

export const tokenResponse = (access: string, refresh: string, config: Config) => ({
  access_token: access,
  token_type: 'Bearer',
  expires_in: config.mcpAccessTtlHours * 3600,
  refresh_token: refresh,
  scope: 'rezhim',
});
