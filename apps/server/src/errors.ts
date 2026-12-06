/** Пользовательская ошибка с русским текстом; наружу отдаётся только `message`. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  /** Заголовки, которые нужно добавить к ответу (например Retry-After для 429). */
  readonly headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>, headers?: Record<string, string>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export const badRequest = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(400, code, message, details);
export const unauthorized = (code: string, message: string) => new AppError(401, code, message);
export const forbidden = (code: string, message: string) => new AppError(403, code, message);
export const notFound = (code: string, message: string) => new AppError(404, code, message);
export const conflictErr = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(409, code, message, details);

/**
 * 429: тело содержит `details.retryAfterSec`, а заголовок `Retry-After` — те же
 * секунды целым числом (его читает клиентский transport.ts и браузерные клиенты).
 */
export const tooMany = (code: string, message: string, retryAfterSec?: number) =>
  new AppError(
    429,
    code,
    message,
    retryAfterSec === undefined ? undefined : { retryAfterSec },
    retryAfterSec === undefined ? undefined : { 'retry-after': String(Math.max(1, Math.ceil(retryAfterSec))) },
  );
