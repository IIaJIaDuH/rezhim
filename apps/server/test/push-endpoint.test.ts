import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PUSH_PROVIDER_ALLOWLIST, loadConfig } from '../src/config.js';
import {
  assertPushEndpoint,
  isPrivateAddress,
  type EndpointPolicy,
} from '../src/push/endpoint.js';
import { createWebPushSender, generateVapidKeys } from '../src/push/webpush.js';

/**
 * Тесты SSRF-защиты подписок Web Push. Сети нет: DNS замокан через vi.mock,
 * реально sendNotification не вызывается — проверяется только guard перед отправкой.
 */

type LookupEntry = { address: string; family: number };
let dnsAnswers: LookupEntry[] = [];
let dnsError: Error | null = null;

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>();
  return {
    ...actual,
    lookup: vi.fn(async (_host: string, opts?: { all?: boolean }) => {
      if (dnsError) throw dnsError;
      return opts?.all ? dnsAnswers : dnsAnswers[0];
    }),
  };
});

// pinnedLookup ходит через колбэк-API node:dns, а не через promises.
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const lookup = (
    _host: string,
    opts: { all?: boolean } | ((e: Error | null, a?: unknown) => void),
    maybeCb?: (e: Error | null, a?: unknown, f?: number) => void,
  ) => {
    const options = typeof opts === 'function' ? {} : opts;
    const cb = (typeof opts === 'function' ? opts : maybeCb) as (e: Error | null, a?: unknown, f?: number) => void;
    queueMicrotask(() => {
      if (dnsError) {
        cb(dnsError);
        return;
      }
      if (options.all) {
        cb(null, dnsAnswers);
        return;
      }
      cb(null, dnsAnswers[0]!.address, dnsAnswers[0]!.family);
    });
  };
  return { ...actual, default: { ...actual, lookup }, lookup };
});

const STRICT: EndpointPolicy = { allowlist: DEFAULT_PUSH_PROVIDER_ALLOWLIST, allowPrivate: false };

function mockDns(addresses: string[]) {
  dnsError = null;
  dnsAnswers = addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
}

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '192.0.2.1',
    '198.51.100.7',
    '203.0.113.45',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    'not-an-ip',
  ])('блокирует %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '142.250.0.1', '2606:4700:4700::1111', '64:ff9b::1.2.3.4', '172.32.0.1', '172.15.0.1'])(
    'пропускает публичный %s',
    (ip) => {
      expect(isPrivateAddress(ip)).toBe(false);
    },
  );
});

describe('assertPushEndpoint — форма URL', () => {
  beforeEach(() => mockDns(['142.250.0.1']));
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['http://fcm.googleapis.com/fcm/send/abc', 'push_endpoint_invalid'],
    ['https://user:pass@fcm.googleapis.com/fcm/send/abc', 'push_endpoint_invalid'],
    ['https://fcm.googleapis.com@127.0.0.1/x', 'push_endpoint_invalid'],
    ['https://fcm.googleapis.com:8443/fcm/send/abc', 'push_endpoint_invalid'],
    ['https://127.0.0.1/fcm/send/abc', 'push_endpoint_untrusted_host'],
    ['https://[::1]/x', 'push_endpoint_untrusted_host'],
    ['https://169.254.169.254/latest/meta-data', 'push_endpoint_untrusted_host'],
    ['https://fcm.googleapis.com/x#frag', 'push_endpoint_invalid'],
    ['not a url', 'push_endpoint_invalid'],
    ['/relative/path', 'push_endpoint_invalid'],
    ['https://evil.example.com/push', 'push_endpoint_untrusted_host'],
    ['https://fcm.googleapis.com.evil.example.com/push', 'push_endpoint_untrusted_host'],
    ['https://FCM.GOOGLEAPIS.COM.evil.example.com/push', 'push_endpoint_untrusted_host'],
  ])('отклоняет %s', async (raw, code) => {
    await expect(assertPushEndpoint(raw, STRICT)).rejects.toMatchObject({ code });
  });

  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://web.push.apple.com/QH1234abc',
    'https://updates.push.services.mozilla.com/wpush/v2/xyz',
    'https://fcm.googleapis.com:443/fcm/send/abc',
    'https://FCM.GOOGLEAPIS.COM/fcm/send/abc',
  ])('принимает %s', async (raw) => {
    const ok = await assertPushEndpoint(raw, STRICT);
    expect(ok.host).toBe(new URL(raw).hostname.toLowerCase());
    expect(ok.port).toBe(443);
  });

  it('allowlist из env полностью заменяет дефолт', async () => {
    const cfg = loadConfig({ REZHIM_PUSH_PROVIDER_ALLOWLIST: 'push.internal.example, Other.Example ' });
    expect(cfg.pushProviderAllowlist).toEqual(['push.internal.example', 'other.example']);
    await expect(assertPushEndpoint('https://fcm.googleapis.com/x', { allowlist: cfg.pushProviderAllowlist, allowPrivate: false })).rejects.toMatchObject({
      code: 'push_endpoint_untrusted_host',
    });
  });
});

describe('assertPushEndpoint — DNS', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['127.0.0.1', 'push_endpoint_private_address'],
    ['10.1.2.3', 'push_endpoint_private_address'],
    ['169.254.169.254', 'push_endpoint_private_address'],
    ['::1', 'push_endpoint_private_address'],
    ['::ffff:192.168.0.1', 'push_endpoint_private_address'],
  ])('отклоняет allowlisted-хост, резолвящийся в %s', async (addr, code) => {
    mockDns([addr]);
    await expect(assertPushEndpoint('https://fcm.googleapis.com/x', STRICT)).rejects.toMatchObject({ code });
  });

  it('смешанный ответ (публичный + приватный) отклоняется', async () => {
    mockDns(['142.250.0.1', '10.0.0.5']);
    await expect(assertPushEndpoint('https://fcm.googleapis.com/x', STRICT)).rejects.toMatchObject({ code: 'push_endpoint_private_address' });
  });

  it('нерезолвящийся хост отклоняется', async () => {
    dnsError = Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    await expect(assertPushEndpoint('https://fcm.googleapis.com/x', STRICT)).rejects.toMatchObject({ code: 'push_endpoint_unresolvable' });
  });

  it('allowPrivate (только локальная разработка) пропускает приватный адрес', async () => {
    mockDns(['127.0.0.1']);
    const ok = await assertPushEndpoint('https://fcm.googleapis.com/x', { allowlist: DEFAULT_PUSH_PROVIDER_ALLOWLIST, allowPrivate: true });
    expect(ok.host).toBe('fcm.googleapis.com');
  });

  it('REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS не включён по умолчанию', () => {
    expect(loadConfig({}).pushAllowPrivateEndpoints).toBe(false);
    expect(loadConfig({ REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS: '1' }).pushAllowPrivateEndpoints).toBe(true);
  });
});

describe('send-guard в createWebPushSender', () => {
  afterEach(() => vi.restoreAllMocks());

  // Синтетические VAPID-ключи: web-push проверяет длину при setVapidDetails, в сеть не идут.
  const vapid = generateVapidKeys();
  const keys = { publicKey: vapid.publicKey, privateKey: vapid.privateKey, subject: 'mailto:admin@example.com' };
  const payload = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p'.repeat(80), auth: 'a'.repeat(16) }, title: 't', body: 'b', ttlSec: 60, topic: 'rezhim-early' };

  it('endpoint вне allowlist не доходит до сети', async () => {
    mockDns(['142.250.0.1']);
    const sender = createWebPushSender({ ...keys, policy: STRICT, timeoutMs: 1000 });
    const res = await sender.send({ ...payload, endpoint: 'https://127.0.0.1:8443/push' });
    // Нестандартный порт ловится раньше allowlist — любой из отказов валиден, сеть не трогается.
    expect(res).toEqual({ ok: false, error: 'endpoint_rejected:push_endpoint_invalid', unsubscribe: true });
    // Чистый loopback без порта — отказ по хосту.
    const res2 = await sender.send({ ...payload, endpoint: 'https://127.0.0.1/push' });
    expect(res2).toEqual({ ok: false, error: 'endpoint_rejected:push_endpoint_untrusted_host', unsubscribe: true });
  });

  it('allowlisted хост, резолвящийся в приватный адрес, не доходит до сети', async () => {
    mockDns(['10.0.0.1']);
    const sender = createWebPushSender({ ...keys, policy: STRICT, timeoutMs: 1000 });
    const res = await sender.send(payload);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.unsubscribe).toBe(true);
  });

  it('при положительной проверке вызывается webpush.sendNotification с таймаутом и агентом', async () => {
    mockDns(['142.250.0.1']);
    const webpush = (await import('web-push')).default;
    const spy = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, headers: {}, body: '' } as never);
    const sender = createWebPushSender({ ...keys, policy: STRICT, timeoutMs: 1234 });
    const res = await sender.send(payload);
    expect(res).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledTimes(1);
    const opts = spy.mock.calls[0]![2] as Record<string, unknown>;
    expect(opts.timeout).toBe(1234);
    expect(opts.agent).toBeTypeOf('object');
    // На провод уходит только проверенный хост.
    expect((spy.mock.calls[0]![0] as { endpoint: string }).endpoint).toBe(payload.endpoint);
  });
});

/**
 * Регрессии независимого ревью: IPv4-в-IPv6 в hex-форме и callback-shape
 * Happy-Eyeballs. Оба дефекта были невидимы строковому сравнению префиксов.
 */
describe('IPv4, вложенный в IPv6', () => {
  it.each([
    '::ffff:7f00:1', // 127.0.0.1 в hex-парах
    '::ffff:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1', // раскрытая форма
    '::ffff:0a00:1', // 10.0.0.1
    '::0a00:1', // IPv4-compatible
    '64:ff9b::7f00:1', // NAT64 → 127.0.0.1
  ])('блокирует %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it('hex-mapped публичный адрес пропускается', () => {
    expect(isPrivateAddress('::ffff:8e.fa.00.01'.replace(/\./g, '.') === '' ? '' : '::ffff:8efa:1')).toBe(false);
  });

  it('assertPushEndpoint отклоняет allowlisted-хост, резолвящийся в hex-mapped loopback', async () => {
    mockDns(['::ffff:7f00:1']);
    await expect(assertPushEndpoint('https://fcm.googleapis.com/x', STRICT)).rejects.toMatchObject({ code: 'push_endpoint_private_address' });
  });
});

describe('pinnedLookup — callback под Happy-Eyeballs', () => {
  it('при all:true отдаёт массив адресов', async () => {
    mockDns(['142.250.0.1', '142.250.0.2']);
    const { pinnedLookup } = await import('../src/push/webpush.js');
    const result = await new Promise<unknown>((resolve, reject) => {
      pinnedLookup('fcm.googleapis.com', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
    });
    expect(Array.isArray(result)).toBe(true);
    expect((result as LookupEntry[]).map((a) => a.address)).toEqual(['142.250.0.1', '142.250.0.2']);
  });

  it('при all:false отдаёт строку и family', async () => {
    mockDns(['142.250.0.1']);
    const { pinnedLookup } = await import('../src/push/webpush.js');
    const result = await new Promise<unknown>((resolve, reject) => {
      pinnedLookup('fcm.googleapis.com', { all: false }, (err, address) => (err ? reject(err) : resolve(address)));
    });
    expect(result).toBe('142.250.0.1');
  });

  it('смешанный ответ: приватные адреса отфильтрованы, остаток отдаётся', async () => {
    mockDns(['10.0.0.1', '142.250.0.1']);
    const { pinnedLookup } = await import('../src/push/webpush.js');
    const result = await new Promise<unknown>((resolve, reject) => {
      pinnedLookup('fcm.googleapis.com', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
    });
    expect((result as LookupEntry[]).map((a) => a.address)).toEqual(['142.250.0.1']);
  });

  it('только приватные — ошибка EPRIVATE', async () => {
    mockDns(['10.0.0.1']);
    const { pinnedLookup } = await import('../src/push/webpush.js');
    const err = await new Promise<Error | null>((resolve) => {
      pinnedLookup('fcm.googleapis.com', { all: true }, (e) => resolve(e as Error | null));
    });
    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { code?: string }).code).toBe('EPRIVATE');
  });
});
