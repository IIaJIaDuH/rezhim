import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../errors.js';

/** Единый формат ошибок: `{ error: { code, message, details? } }`; детали сбоев — только в лог. */
export function installErrorHandler(app: FastifyInstance): void {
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
    app.log.error({ err }, 'необработанная ошибка запроса');
    void reply.status(500).send({ error: { code: 'internal', message: 'Внутренняя ошибка сервера' } });
  });
}
