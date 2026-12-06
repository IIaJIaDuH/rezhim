import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDb, type Db } from '../src/db/index.js';
import { RecordingSender } from '../src/push/sender.js';
import { badRequest } from '../src/errors.js';

export type Harness = {
  app: FastifyInstance;
  db: Db;
  dir: string;
  sender: RecordingSender;
  close: () => Promise<void>;
  /** Сдвинуть «сейчас» для тестов TTL и троттлинга. */
  setNow: (ms: number) => void;
  now: () => number;
};

const MIGRATIONS = resolve(import.meta.dirname, '..', 'drizzle');

export function makeConfig(overrides: Record<string, string | undefined> = {}) {
  return loadConfig({
    REZHIM_DB: ':memory:',
    REZHIM_LOG_LEVEL: 'silent',
    REZHIM_SETUP_TOKEN: 'setup-secret-token',
    REZHIM_JWT_SECRET: 'test-jwt-secret-not-used-in-production-0123456789',
    REZHIM_ALLOWED_ORIGINS: 'https://pwa.example.test',
    ...overrides,
  });
}

/**
 * Живой Fastify + временный SQLite-файл с настоящими миграциями.
 * `inject` идёт через HTTP-слой, поэтому валидация, CORS и обработчик ошибок те же,
 * что и при реальном запуске.
 */
export async function makeHarness(overrides: Record<string, string | undefined> = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'rezhim-test-'));
  const dbPath = overrides.REZHIM_DB ?? join(dir, 'test.db');
  const config = makeConfig({ ...overrides, REZHIM_DB: dbPath });
  const db = openDb(dbPath, MIGRATIONS);

  let clock = Date.now();
  const sender = new RecordingSender();
  const app = buildApp({
    config,
    db,
    sender,
    now: () => clock,
    // Тесты не ходят в DNS: сетевую проверку endpoint подменяет чистая функция
    // (allowlist и форма URL остаются настоящими, DNS считается «публичным»).
    endpointGuard: async (raw, policy) => {
      const url = new URL(raw);
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'https:') throw badRequest('push_endpoint_invalid', 'endpoint должен быть https://');
      if (url.username || url.password) throw badRequest('push_endpoint_invalid', 'endpoint не должен содержать учётные данные');
      if (url.port && url.port !== '443') throw badRequest('push_endpoint_invalid', 'endpoint должен использовать порт 443');
      if (!policy.allowlist.includes(host)) {
        throw badRequest('push_endpoint_untrusted_host', 'хост endpoint не входит в список разрешённых push-провайдеров');
      }
      return { url, host, port: 443 };
    },
  });
  await app.ready();

  return {
    app,
    db,
    dir,
    sender,
    now: () => clock,
    setNow: (ms: number) => {
      clock = ms;
    },
    close: async () => {
      await app.close();
      db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type Tokens = { a: string; b: string };

/** Настроить семью и получить два токена родителей (A — setup, B — по коду). */
export async function bootstrapTwoParents(h: Harness): Promise<Tokens & { code: string; familyId: string }> {
  const setup = await h.app.inject({
    method: 'POST',
    url: '/v1/setup',
    headers: { 'x-setup-token': 'setup-secret-token' },
    payload: { displayName: 'Мама', deviceLabel: 'Телефон мамы' },
  });
  if (setup.statusCode !== 201) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const a = setup.json() as { token: string; familyId: string };

  const invite = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(a.token) });
  if (invite.statusCode !== 201) throw new Error(`invite failed: ${invite.statusCode} ${invite.body}`);
  const code = (invite.json() as { code: string }).code;

  const join = await h.app.inject({
    method: 'POST',
    url: '/v1/join',
    payload: { code, displayName: 'Папа', deviceLabel: 'Телефон папы' },
  });
  if (join.statusCode !== 201) throw new Error(`join failed: ${join.statusCode} ${join.body}`);
  const b = join.json() as { token: string };

  return { a: a.token, b: b.token, code, familyId: a.familyId };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/**
 * Засечка времени для тестов: все метки считаются от неё, поэтому push и
 * ожидание в assert'ах дают один и тот же ISO-строковый результат.
 */
export const T0 = Date.now();

/** ISO на `minOffset` минут относительно T0 (отрицательный — в прошлом). */
export const at = (minOffset: number): string => new Date(T0 + minOffset * 60_000).toISOString();

export function json<T = Record<string, unknown>>(res: { json: () => unknown }): T {
  return res.json() as T;
}

export function errCode(res: { json: () => unknown }): string {
  return ((res.json() as { error?: { code?: string } }).error ?? {}).code ?? '';
}

/**
 * Операция синхронизации для тестов. `baseRev` — rev, от которого клиент построил
 * операцию; по умолчанию 0 (новая запись).
 */
export function op(
  operationId: string,
  id: string,
  type: string,
  byMember: string,
  data: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    operationId,
    entity: {
      id,
      type,
      byMember,
      baseRev: 0,
      updatedAt: new Date().toISOString(),
      tz: 'Europe/Moscow',
      data,
      ...extra,
    },
  };
}

export const sleepOp = (
  operationId: string,
  id: string,
  byMember: string,
  data: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => op(operationId, id, 'sleep', byMember, data, extra);

export const feedOp = (
  operationId: string,
  id: string,
  byMember: string,
  data: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => op(operationId, id, 'feed', byMember, data, extra);

export const diaperOp = (
  operationId: string,
  id: string,
  byMember: string,
  data: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => op(operationId, id, 'diaper', byMember, data, extra);

/** id участника из токена (без похода на /v1/me). */
export function memberIdOf(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { member_id: string };
  return payload.member_id;
}
