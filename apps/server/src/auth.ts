import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { SignJWT, jwtVerify } from 'jose';
import { getMeta, setMeta, type Db } from './db/index.js';
import { forbidden, tooMany, unauthorized } from './errors.js';

const INVITE_SECRET_KEY = 'invite_hmac_key';

/** Ключ HMAC для кодов приглашения. Секрет не отдаётся наружу и не логируется. */
function inviteKey(db: Db): string {
  let key = getMeta(db, INVITE_SECRET_KEY);
  if (!key) {
    key = randomBytes(32).toString('base64url');
    setMeta(db, INVITE_SECRET_KEY, key);
  }
  return key;
}

/**
 * 6 цифр, криптографически случайных (randomInt из CSPRNG).
 * Ведём счётчик попыток генерации, чтобы не вернуть один и тот же код подряд.
 */
export function generateInviteCode(db: Db): string {
  for (let i = 0; i < 8; i++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const taken = db.$client.prepare('SELECT 1 FROM invite WHERE code_hash = ? AND revoked_at IS NULL').get(hashInviteCode(db, code));
    if (!taken) return code;
  }
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function hashInviteCode(db: Db, code: string): string {
  return createHmac('sha256', inviteKey(db)).update(code).digest('hex');
}

export function verifyInviteCode(db: Db, code: string, providedHash: string): boolean {
  const expected = Buffer.from(hashInviteCode(db, code), 'hex');
  const got = Buffer.from(providedHash, 'hex');
  return expected.length === got.length && timingSafeEqual(expected, got);
}

/* ------------------------------- JWT ------------------------------------- */

const JWT_SECRET_KEY = 'jwt_secret';

export function jwtSecret(db: Db, configured: string): Uint8Array {
  if (configured) return new TextEncoder().encode(configured);
  let secret = getMeta(db, JWT_SECRET_KEY);
  if (!secret) {
    secret = randomBytes(48).toString('base64url');
    setMeta(db, JWT_SECRET_KEY, secret);
  }
  return new TextEncoder().encode(secret);
}

/**
 * Единая схема claims. Внутри сервера — camelCase (deviceId/memberId/familyId);
 * на проводе — snake_case для семьи/родителя и `sub` для устройства.
 * `exp` обязателен: без него кэш проверки не смог бы ограничить время жизни.
 */
export type TokenClaims = {
  deviceId: string;
  memberId: string;
  familyId: string;
  /** Секунды эпохи. */
  iat: number;
  /** Секунды эпохи; кэш проверки не держит токен дольше этого момента. */
  exp: number;
};

/** claims на проводе (JWT payload). */
export type WireClaims = { sub: string; member_id: string; family_id: string; iat: number; exp: number };

/** ttlDays — в сутках; дробные значения допустимы (для тестов с коротким TTL). */
export async function signToken(
  secret: Uint8Array,
  claims: Omit<TokenClaims, 'iat' | 'exp'>,
  ttlDays: number,
): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  return new SignJWT({ member_id: claims.memberId, family_id: claims.familyId })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(iat)
    .setSubject(claims.deviceId)
    .setExpirationTime(iat + Math.max(1, Math.floor(ttlDays * 86_400)))
    .sign(secret);
}

export async function verifyToken(secret: Uint8Array, token: string): Promise<TokenClaims> {
  const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'], requiredClaims: ['sub', 'member_id', 'family_id', 'exp'] });
  const deviceId = payload.sub;
  const memberId = payload.member_id;
  const familyId = payload.family_id;
  const exp = payload.exp;
  if (typeof deviceId !== 'string' || typeof memberId !== 'string' || typeof familyId !== 'string') {
    throw unauthorized('token_invalid', 'Токен некорректен');
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp)) {
    throw unauthorized('token_invalid', 'Токен некорректен');
  }
  return { deviceId, memberId, familyId, iat: typeof payload.iat === 'number' ? payload.iat : exp, exp };
}

/* ------------------------------ Throttle --------------------------------- */

export type ThrottleOutcome = { ok: true; remaining: number } | { ok: false; retryAfterSec: number };

/**
 * Скользящее окно + экспоненциальная блокировка.
 * Ключевые бакеты: `invite:<code>` (подбор кода), `invite:ip:<ip>` (подбор вслепую),
 * `setup:<ip>` (подбор setup-токена).
 */
export function consume(
  client: Database.Database,
  bucketKey: string,
  opts: { windowMs: number; max: number; maxLockMs: number; now?: number },
): ThrottleOutcome {
  const now = opts.now ?? Date.now();
  const row = client
    .prepare('SELECT count, first_at, last_at, locked_until FROM auth_attempt WHERE bucket_key = ?')
    .get(bucketKey) as { count: number; first_at: number; last_at: number; locked_until: number | null } | undefined;

  if (row?.locked_until && row.locked_until > now) {
    return { ok: false, retryAfterSec: Math.ceil((row.locked_until - now) / 1000) };
  }

  let count = 1;
  let firstAt = now;
  let lockMs = 0;

  if (row) {
    const inWindow = now - row.first_at < opts.windowMs;
    count = inWindow ? row.count + 1 : 1;
    firstAt = inWindow ? row.first_at : now;
    if (count > opts.max) {
      // экспоненциально: 1s, 2s, 4s ... до maxLockMs
      const over = count - opts.max;
      lockMs = Math.min(opts.maxLockMs, 1000 * 2 ** Math.min(over - 1, 16));
    }
  }

  client
    .prepare(
      `INSERT INTO auth_attempt (bucket_key, count, first_at, last_at, locked_until)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = excluded.count,
         first_at = excluded.first_at,
         last_at = excluded.last_at,
         locked_until = excluded.locked_until`,
    )
    .run(bucketKey, count, firstAt, now, lockMs > 0 ? now + lockMs : null);

  if (lockMs > 0) return { ok: false, retryAfterSec: Math.ceil(lockMs / 1000) };
  return { ok: true, remaining: Math.max(0, opts.max - count) };
}

export function resetBucket(client: Database.Database, bucketKey: string): void {
  client.prepare('DELETE FROM auth_attempt WHERE bucket_key = ?').run(bucketKey);
}

/** Запрос на приглашение: 6 цифр, только цифры. */
export function normalizeInviteCode(raw: unknown): string {
  if (typeof raw !== 'string') throw badInviteShape();
  const code = raw.trim().replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(code)) throw badInviteShape();
  return code;
}

function badInviteShape() {
  return forbidden('invite_code_invalid', 'Код приглашения — ровно 6 цифр');
}

export function newId(): string {
  return crypto.randomUUID();
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export { tooMany };
