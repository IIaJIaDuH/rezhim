import { z } from 'zod';

const bool = (v: string | undefined, def: boolean): boolean => {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};

const int = (v: string | undefined, def: number): number => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Некорректное числовое значение переменной окружения: ${v}`);
  return Math.trunc(n);
};

const list = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/**
 * Известные Web Push-провайдеры. Endpoint подписки обязан принадлежать одному из
 * этих хостов (точное совпадение), иначе запрос подписки отклоняется — это
 * первый барьер против SSRF через произвольный URL (второй — запрет приватных адресов).
 * Расширяется через REZHIM_PUSH_PROVIDER_ALLOWLIST (перечень хостов через запятую);
 * если переменная задана, она полностью заменяет список по умолчанию.
 */
export const DEFAULT_PUSH_PROVIDER_ALLOWLIST = [
  'fcm.googleapis.com',
  'web.push.apple.com',
  'updates.push.services.mozilla.com',
  'push.opera.com',
  'push.easyring.app',
  'push.samsung.com',
  'wp.lg.com',
];

/**
 * Конфигурация сервера. Всё читается из окружения; значения по умолчанию
 * безопасны для запуска на одной машине (bind на 127.0.0.1).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const providerList = list(env.REZHIM_PUSH_PROVIDER_ALLOWLIST);

  const cfg = {
    host: env.REZHIM_HOST ?? '127.0.0.1',
    port: int(env.REZHIM_PORT, 8787),
    dbPath: env.REZHIM_DB ?? './data/rezhim.db',
    logLevel: env.REZHIM_LOG_LEVEL ?? 'info',

    /**
     * Токен первичной настройки. Если не задан — настройка разрешена только с loopback
     * и только при REZHIM_ALLOW_LOOPBACK_SETUP=1 (по умолчанию включено: режим «одна
     * машина, владелец — тот, кто за ней сидит»). Запрос, пришедший с заголовками
     * X-Forwarded-For / X-Real-IP, считается проксированным и в loopback-режиме
     * отклоняется — иначе бутстрап открыт любому через localhost-реверс-прокси.
     */
    setupToken: env.REZHIM_SETUP_TOKEN ?? '',
    allowLoopbackSetup: bool(env.REZHIM_ALLOW_LOOPBACK_SETUP, true),

    /** Секрет подписи JWT. Если не задан — генерируется один раз и хранится в БД. */
    jwtSecret: env.REZHIM_JWT_SECRET ?? '',
    jwtTtlDays: z.number().int().min(1).max(3650).parse(int(env.REZHIM_JWT_TTL_DAYS, 365)),

    /** Разрешённые Origin для CORS. Пусто — браузерные запросы запрещены. */
    allowedOrigins: list(env.REZHIM_ALLOWED_ORIGINS),

    maxBodyBytes: int(env.REZHIM_MAX_BODY_BYTES, 256 * 1024),
    maxOpsPerPush: int(env.REZHIM_MAX_OPS_PER_PUSH, 200),
    maxPullLimit: int(env.REZHIM_MAX_PULL_LIMIT, 500),

    inviteTtlHours: int(env.REZHIM_INVITE_TTL_HOURS, 24),
    maxMembers: z.number().int().min(1).max(10).parse(int(env.REZHIM_MAX_MEMBERS, 2)),

    pushEnabled: bool(env.REZHIM_PUSH_ENABLED, false),
    vapidPublicKey: env.REZHIM_VAPID_PUBLIC_KEY ?? '',
    vapidPrivateKey: env.REZHIM_VAPID_PRIVATE_KEY ?? '',
    vapidSubject: env.REZHIM_VAPID_SUBJECT ?? '',
    pushMaxJobsPerDevice: int(env.REZHIM_PUSH_MAX_JOBS_PER_DEVICE, 40),
    pushHorizonHours: int(env.REZHIM_PUSH_HORIZON_HOURS, 48),
    pushWorkerEnabled: bool(env.REZHIM_PUSH_WORKER, false),
    pushWorkerIntervalMs: int(env.REZHIM_PUSH_WORKER_INTERVAL_MS, 15_000),
    /** Хосты Web Push-провайдеров, которым разрешено получать наши запросы. */
    pushProviderAllowlist: providerList.length ? providerList : DEFAULT_PUSH_PROVIDER_ALLOWLIST,
    /** Разрешить приватные/loopback-адреса в endpoint (только для локальных тестов провайдера). */
    pushAllowPrivateEndpoints: bool(env.REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS, false),
    /** Таймаут одного Web Push-запроса. */
    pushSendTimeoutMs: int(env.REZHIM_PUSH_SEND_TIMEOUT_MS, 10_000),
    /**
     * Доверять X-Forwarded-* для определения клиентского IP. При false Fastify их
     * игнорирует; /v1/setup в любом случае отклоняет проксированные запросы в
     * loopback-режиме (см. allowLoopbackSetup).
     */
    trustProxy: bool(env.REZHIM_TRUST_PROXY, false),
  };

  const host = z.string().min(1).parse(cfg.host);
  const port = z.number().int().min(0).max(65535).parse(cfg.port);

  return { ...cfg, host, port };
}

export type Config = ReturnType<typeof loadConfig>;
