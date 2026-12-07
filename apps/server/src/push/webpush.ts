import dns from 'node:dns';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import webpush from 'web-push';
import type { PushSender, SendPayload, SendResult } from './sender.js';
import { assertPushEndpoint, isPrivateAddress, type EndpointPolicy } from './endpoint.js';

export type VapidKeys = { publicKey: string; privateKey: string; subject: string };

export type WebPushSenderOptions = VapidKeys & {
  policy: EndpointPolicy;
  /** Таймаут сокета на один запрос, мс. */
  timeoutMs: number;
};

/**
 * Реальная доставка по Web Push (VAPID). Создаётся только при включённом REZHIM_PUSH_ENABLED.
 *
 * Защита от SSRF:
 *  1. endpoint проходит ту же проверку, что и при сохранении подписки (allowlist + приватные адреса);
 *  2. DNS резолвится здесь же, и соединение закрепляется (pin) за проверенным адресом через
 *     кастомный lookup агента — DNS-rebinding между проверкой и запросом невозможен;
 *  3. https.request не следует редиректам: 3xx считается ошибкой доставки;
 *  4. таймаут сокета обязателен.
 */
export function createWebPushSender(opts: WebPushSenderOptions): PushSender {
  webpush.setVapidDetails(opts.subject, opts.publicKey, opts.privateKey);
  const agent = new https.Agent({ keepAlive: true, lookup: pinnedLookup });

  return {
    async send(payload: SendPayload): Promise<SendResult> {
      let checked;
      try {
        checked = await assertPushEndpoint(payload.endpoint, opts.policy);
      } catch (e) {
        const err = e as { code?: string; message?: string };
        return { ok: false, error: `endpoint_rejected:${err.code ?? 'invalid'}`, unsubscribe: true };
      }
      try {
        await webpush.sendNotification(
          { endpoint: checked.url.toString(), keys: payload.keys },
          JSON.stringify({ title: payload.title, body: payload.body, ...(payload.key ? { key: payload.key } : {}), ...(payload.url ? { url: payload.url } : {}) }),
          { TTL: payload.ttlSec, topic: payload.topic, timeout: opts.timeoutMs, agent },
        );
        return { ok: true };
      } catch (e) {
        const err = e as { statusCode?: number; statusCodeError?: string; message?: string };
        const status = err.statusCode ?? 0;
        // 404/410 — подписка протухла, её нужно отозвать на нашей стороне.
        return { ok: false, error: err.message ?? `HTTP ${status}`, unsubscribe: status === 404 || status === 410 };
      }
    },
  };
}

/**
 * Lookup, который отказывается соединяться с приватным адресом, даже если DNS
 * внезапно начал отвечать иначе. Проверка при сохранении — первый рубеж; это второй.
 * Ответ DNS не кэшируется агентом (keepAlive переиспользует только уже открытые
 * сокеты к тому же хосту, который уже прошёл проверку).
 */
export const pinnedLookup: LookupFunction = (hostname, options, callback) => {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'function' ? {} : options;
  // Node 24 включает Happy-Eyeballs: при all:true обязателен массив в колбэке,
  // иначе net.connect не поймёт ответ и доставка падает до соединения.
  const wantAll = opts.all === true;
  dns.lookup(hostname, { all: true }, (err, addrs) => {
    if (err) {
      (cb as (e: Error | null, a: string | { address: string; family: number }[], f?: number) => void)(err, wantAll ? [] : '', 4);
      return;
    }
    const list = (addrs as { address: string; family: number }[]).filter((a) => !isPrivateAddress(a.address));
    const original = addrs as { address: string; family: number }[];
    if (list.length === 0) {
      const bad = original[0]?.address ?? 'empty';
      const e = new Error(`push endpoint resolves to forbidden address: ${bad}`) as Error & { code?: string };
      e.code = 'EPRIVATE';
      (cb as (e: Error | null, a: string | { address: string; family: number }[], f?: number) => void)(e, wantAll ? [] : '', 4);
      return;
    }
    if (wantAll) {
      (cb as (e: Error | null, a: { address: string; family: number }[]) => void)(null, list);
      return;
    }
    const pick = list[0]!;
    (cb as (e: Error | null, a: string, f: number) => void)(null, pick.address, pick.family);
  });
};

export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  return webpush.generateVAPIDKeys();
}
