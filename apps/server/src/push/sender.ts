/**
 * Граница доставки. В тестах подставляется mock, поэтому реальной сети в тестах нет.
 * Реальная реализация — web-push (VAPID) в ./webpush.js.
 */
export type SendPayload = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  title: string;
  body: string;
  /** TTL в секундах: просроченное уведомление push-сервис не доставит. */
  ttlSec: number;
  topic: string;
  /** Тег уведомления: новое с тем же тегом заменяет старое (не копится стопкой). */
  key?: string;
  /** Что открыть по нажатию: только путь этого же сайта (проверяет service worker). */
  url?: string;
};

export type SendResult = { ok: true } | { ok: false; error: string; unsubscribe: boolean };

export interface PushSender {
  send(payload: SendPayload): Promise<SendResult>;
}

export class NullSender implements PushSender {
  readonly sent: SendPayload[] = [];
  async send(payload: SendPayload): Promise<SendResult> {
    this.sent.push(payload);
    return { ok: true };
  }
}

/** Подставляемый в тестах: фиксирует вызовы, ничего не отправляет. */
export class RecordingSender implements PushSender {
  readonly calls: SendPayload[] = [];
  constructor(private readonly result: SendResult = { ok: true }) {}
  async send(payload: SendPayload): Promise<SendResult> {
    this.calls.push(payload);
    return this.result;
  }
}
