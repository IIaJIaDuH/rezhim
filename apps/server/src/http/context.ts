import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { PushSender } from '../push/sender.js';
import type { CheckedEndpoint, EndpointPolicy } from '../push/endpoint.js';

/** Кто прислал запрос: проверенный JWT → живые device и member из БД. */
export type AuthContext = {
  deviceId: string;
  memberId: string;
  familyId: string;
  displayName: string;
};

/**
 * Всё, что нужно маршрутам: зависимости сервера и общие проверки доступа.
 * Собирается один раз в buildApp и передаётся в каждый модуль routes/*.
 */
export type RouteContext = {
  config: Config;
  db: Db;
  client: Db['$client'];
  now: () => number;
  sender: PushSender;
  endpointGuard: (raw: string, policy: EndpointPolicy) => Promise<CheckedEndpoint>;
  endpointPolicy: EndpointPolicy;
  /** Bearer-токен устройства → контекст семьи; бросает 401. */
  auth: (req: FastifyRequest) => Promise<AuthContext>;
  /** Первичная настройка: токен настройки или loopback без прокси; бросает 401/403/429. */
  requireSetup: (req: FastifyRequest) => void;
  ipOf: (req: FastifyRequest) => string;
};
