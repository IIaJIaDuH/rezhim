import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import { AppError } from './errors.js';
import type { RouteContext } from './http/context.js';
import { installErrorHandler } from './http/errorHandler.js';
import { ipOf, makeSetupGuard, makeTokenAuth } from './http/guards.js';
import { assertPushEndpoint, type CheckedEndpoint, type EndpointPolicy } from './push/endpoint.js';
import { NullSender, type PushSender } from './push/sender.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerFamilyRoutes } from './routes/family.js';
import { registerPushRoutes } from './routes/push.js';
import { registerSyncRoutes } from './routes/sync.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerAgentRoutes } from './agent/routes.js';
import { registerNannyRoutes } from './nanny/routes.js';

export type { AuthContext } from './http/context.js';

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

/**
 * Сборка HTTP-приложения. Здесь только общая обвязка (парсеры, CORS, ошибки)
 * и подключение доменных модулей маршрутов — логика живёт в routes/*, sync/*,
 * push/*, agent/* (MCP для ИИ-агентов) и nanny/* (сигналинг видеоняни).
 */
export function buildApp(opts: BuildOptions): FastifyInstance {
  const { config, db } = opts;
  const now = opts.now ?? (() => Date.now());

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: config.maxBodyBytes,
    // За nginx на этой же машине доверяем X-Forwarded-For только от loopback:
    // иначе троттлинг по IP видит всех клиентов как 127.0.0.1.
    trustProxy: config.trustProxy ? ['127.0.0.1', '::1'] : false,
  });

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, JSON.parse(String(body)));
    } catch {
      done(new AppError(400, 'body_invalid_json', 'Тело запроса не является корректным JSON'));
    }
  });
  // OAuth 2.1: токен-эндпоинт и форма согласия присылают form-urlencoded.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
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
    exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
  });

  installErrorHandler(app);

  const { auth, authToken } = makeTokenAuth(config, db, now);
  const ctx: RouteContext = {
    config,
    db,
    client: db.$client,
    now,
    sender: opts.sender ?? new NullSender(),
    endpointGuard: opts.endpointGuard ?? assertPushEndpoint,
    endpointPolicy: { allowlist: config.pushProviderAllowlist, allowPrivate: config.pushAllowPrivateEndpoints },
    auth,
    requireSetup: makeSetupGuard(config, db.$client),
    ipOf,
  };

  registerSystemRoutes(app, ctx);
  registerFamilyRoutes(app, ctx);
  registerDeviceRoutes(app, ctx);
  registerSyncRoutes(app, ctx);
  registerPushRoutes(app, ctx);
  registerAgentRoutes(app, ctx, authToken);
  registerNannyRoutes(app, ctx, authToken);

  return app;
}
