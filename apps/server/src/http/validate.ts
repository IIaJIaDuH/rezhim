import type { z } from 'zod';
import { badRequest } from '../errors.js';

/**
 * Разбор тела запроса по схеме. При ошибке — 400 с заданным кодом и списком
 * проблем по полям (клиент показывает их в журнале синхронизации).
 */
export function parseBody<S extends z.ZodTypeAny>(schema: S, body: unknown, code: string, message: string): z.output<S> {
  const parsed = schema.safeParse(body ?? {});
  if (parsed.success) return parsed.data;
  throw badRequest(code, message, {
    issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  });
}

export const iso = (ms: number): string => new Date(ms).toISOString();
export const isoOrNull = (ms: number | null | undefined): string | null => (ms ? new Date(ms).toISOString() : null);
