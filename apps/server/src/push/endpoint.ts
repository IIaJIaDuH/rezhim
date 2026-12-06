import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AppError, badRequest } from '../errors.js';

/** Проверенный endpoint: хост из allowlist, IP-адрес не приватный. */
export type CheckedEndpoint = { url: URL; host: string; port: number };

export type EndpointPolicy = {
  allowlist: string[];
  /** Только для локальной разработки: разрешить частные адреса. */
  allowPrivate: boolean;
};

/**
 * Диапазоны, куда сервер никогда не должен ходить по URL из подписки:
 * loopback, приватные, link-local, CGNAT, multicast, reserved, unspecified,
 * IPv6 loopback / ULA / link-local, IPv4-mapped IPv6.
 */
const IPV4_BLOCKED: [number, number][] = [
  [0x00_00_00_00, 0x00_ff_ff_ff], // 0.0.0.0/8 «this network», включает 0.0.0.0
  [0x0a_00_00_00, 0x0a_ff_ff_ff], // 10.0.0.0/8 private
  [0x64_40_00_00, 0x64_7f_ff_ff], // 100.64.0.0/10 CGNAT (shared address space)
  [0x7f_00_00_00, 0x7f_ff_ff_ff], // 127.0.0.0/8 loopback
  [0xa9_fe_00_00, 0xa9_fe_ff_ff], // 169.254.0.0/16 link-local
  [0xac_10_00_00, 0xac_1f_ff_ff], // 172.16.0.0/12 private
  [0xc0_a8_00_00, 0xc0_a8_ff_ff], // 192.168.0.0/16 private
  [0xc0_00_00_00, 0xc0_00_00_ff], // 192.0.0.0/24 IETF protocol assignments
  [0xc0_00_02_00, 0xc0_00_02_ff], // 192.0.2.0/24 TEST-NET-1
  [0xc6_12_00_00, 0xc6_13_ff_ff], // 198.18.0.0/15 benchmarking
  [0xc6_33_64_00, 0xc6_33_64_ff], // 198.51.100.0/24 TEST-NET-2
  [0xcb_00_71_00, 0xcb_00_71_ff], // 203.0.113.0/24 TEST-NET-3
  [0xe0_00_00_00, 0xff_ff_ff_ff], // 224.0.0.0/3 multicast + reserved + broadcast
];

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  let v = 0;
  for (let i = 1; i <= 4; i++) {
    const o = Number(m[i]);
    if (!Number.isInteger(o) || o < 0 || o > 255) return null;
    v = v * 256 + o;
  }
  return v;
}

function isBlockedV4(ip: string): boolean {
  const v = ipv4ToInt(ip);
  if (v === null) return true;
  return IPV4_BLOCKED.some(([lo, hi]) => v >= lo && v <= hi);
}

/**
 * Разбор IPv6 в 16 байт. Поддерживает сжатие «::», запись с точками в хвосте
 * (::ffff:127.0.0.1) и раскрытые формы (::ffff:7f00:1). null — мусор.
 * Нужен именно разбор, а не сравнение префиксов строкой: «::ffff:7f00:1» —
 * это 127.0.0.1, записанный hex-парами, и префиксная проверка его не видит.
 */
export function ipv6ToBytes(ip: string): Uint8Array | null {
  let text = ip.toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);

  // Хвост из точек — вставляем как две hex-пары.
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const tail = text.slice(lastColon + 1);
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }

  const doubleAt = text.indexOf('::');
  // Одно сжатие максимум: «::» не может встречаться дважды.
  if (doubleAt >= 0 && text.indexOf('::', doubleAt + 1) !== -1) return null;
  const head = doubleAt < 0 ? text : text.slice(0, doubleAt);
  const rest = doubleAt < 0 ? '' : text.slice(doubleAt + 2);
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };
  const before = parse(head);
  const after = parse(rest);
  if (before === null || after === null) return null;
  const missing = 8 - before.length - after.length;
  if (doubleAt < 0 ? missing !== 0 : missing < 0) return null;
  if (doubleAt >= 0 && missing === 0) return null; // «::» обязано что-то сжимать
  const groups = [...before, ...new Array<number>(doubleAt < 0 ? 0 : missing).fill(0), ...after];
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const value = groups[i]!;
    bytes[i * 2] = (value >>> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

const bytesToV4 = (bytes: Uint8Array, offset: number): string =>
  `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;

const allZero = (bytes: Uint8Array, from: number, to: number): boolean => {
  for (let i = from; i < to; i++) if (bytes[i] !== 0) return false;
  return true;
};

/** IPv6: loopback, unspecified, ULA, link-local, multicast и вложенные IPv4. */
function isBlockedV6(ip: string): boolean {
  const bytes = ipv6ToBytes(ip);
  if (bytes === null) return true; // нераспознанное — блокируем
  // ::ffff:a.b.c.d (IPv4-mapped) и ::a.b.c.d (IPv4-compatible) — решает IPv4.
  const mapped = allZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff;
  const compatible = allZero(bytes, 0, 12);
  if (mapped || compatible) return isBlockedV4(bytesToV4(bytes, 12));
  // 64:ff9b::/96 NAT64 — тоже IPv4 внутри.
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && allZero(bytes, 4, 12)) {
    return isBlockedV4(bytesToV4(bytes, 12));
  }
  if (allZero(bytes, 0, 16)) return true; // ::
  if (allZero(bytes, 0, 15) && bytes[15] === 1) return true; // ::1
  if ((bytes[0]! & 0xfe) === 0xfc) return true; // fc00::/7 ULA
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32 документация
  return false;
}

/** true, если адрес приватный/loopback/link-local/reserved (запрещён для исходящих запросов). */
export function isPrivateAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return isBlockedV4(ip);
  if (fam === 6) return isBlockedV6(ip);
  return true; // неизвестный формат — блокируем
}

/**
 * Строгая проверка endpoint подписки Web Push. Отклоняет:
 * - не https, userinfo (user:pass@host), фрагмент, нестандартный порт (только 443),
 * - хост не из allowlist провайдеров (точное совпадение имени),
 * - литеральный IP (вместо имени),
 * - при resolve — любой приватный/loopback/link-local адрес (DNS-rebinding guard).
 *
 * Возвращает разобранный URL; для отправки используется только проверенный хост.
 */
export async function assertPushEndpoint(raw: string, policy: EndpointPolicy): Promise<CheckedEndpoint> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest('push_endpoint_invalid', 'endpoint должен быть абсолютным URL');
  }
  if (url.protocol !== 'https:') throw badRequest('push_endpoint_invalid', 'endpoint должен быть https://');
  if (url.username || url.password) throw badRequest('push_endpoint_invalid', 'endpoint не должен содержать учётные данные');
  if (url.port && url.port !== '443') throw badRequest('push_endpoint_invalid', 'endpoint должен использовать порт 443');
  if (url.hash) throw badRequest('push_endpoint_invalid', 'endpoint не должен содержать фрагмент');
  const host = url.hostname.toLowerCase();
  if (!host) throw badRequest('push_endpoint_invalid', 'endpoint без хоста');
  // URL.hostname для IPv6 возвращает «[::1]» — убираем скобки.
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bare) !== 0) throw badRequest('push_endpoint_untrusted_host', 'endpoint должен указывать на имя хоста push-провайдера, а не на IP');
  if (!policy.allowlist.includes(host)) {
    throw badRequest('push_endpoint_untrusted_host', 'хост endpoint не входит в список разрешённых push-провайдеров');
  }
  if (!policy.allowPrivate) {
    let addrs: { address: string; family: number }[];
    try {
      addrs = await lookup(host, { all: true });
    } catch {
      throw badRequest('push_endpoint_unresolvable', 'хост endpoint не резолвится');
    }
    if (addrs.length === 0) throw badRequest('push_endpoint_unresolvable', 'хост endpoint не резолвится');
    const bad = addrs.find((a) => isPrivateAddress(a.address));
    if (bad) throw badRequest('push_endpoint_private_address', 'endpoint резолвится в приватный или служебный адрес');
  }
  return { url, host, port: Number(url.port || 443) };
}
