import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, bootstrapTwoParents, errCode, json, makeHarness, memberIdOf, sleepOp, type Harness } from './helpers.js';

/**
 * Регрессии независимого ревью:
 *  S3 — сервер валидировал входящую запись, но не результат three-way merge,
 *       и мог сохранить отрицательный интервал (старт от A, конец от B);
 *  S4 — регистрация push-подписки ходила только по regex https:// и не звала
 *       ту же проверку endpoint, что и отправка.
 */

const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

async function push(h: Harness, token: string, ops: unknown[]) {
  return h.app.inject({ method: 'POST', url: '/v1/sync/push', headers: auth(token), payload: { ops } });
}

/** Патч-операция: только изменённые поля (data XOR fields). */
function patchOp(operationId: string, id: string, byMember: string, baseRev: number, updatedAt: string, fields: Record<string, unknown>) {
  return {
    operationId,
    entity: { id, type: 'sleep', byMember, baseRev, updatedAt, tz: 'Europe/Moscow', fields },
  };
}

describe('merge: итоговая запись валидируется', () => {
  let h: Harness;
  let a: string;
  let b: string;
  let aId: string;
  let bId: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    b = t.b;
    aId = memberIdOf(a);
    bId = memberIdOf(b);
  });
  afterAll(async () => {
    await h.close();
  });

  it('старт от A и stale-конец от B не дают отрицательный интервал', async () => {
    const base = { startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T11:00:00.000Z', kind: 'nap' } as const;

    const created = await push(h, a, [sleepOp('merge-create-1', UUID, aId, { ...base }, { baseRev: 0 })]);
    expect(created.statusCode).toBe(200);

    // A пришёл позже (t3) от rev1 и сдвинул старт вперёд.
    const later = new Date(Date.now() + 3000).toISOString();
    const opA = await push(h, a, [
      patchOp('merge-start-1', UUID, aId, 1, later, { startAt: '2026-12-05T10:50:00.000Z' }),
    ]);
    expect(opA.statusCode).toBe(200);

    // B офлайн прислал более раннюю (t2) полную копию: конец 10:30.
    const earlier = new Date(Date.now() + 2000).toISOString();
    const opB = await push(h, b, [
      sleepOp('merge-end-stale', UUID, bId, { ...base, endAt: '2026-12-05T10:30:00.000Z' }, { baseRev: 1, updatedAt: earlier }),
    ]);

    if (opB.statusCode !== 200) {
      expect(errCode(opB)).toBe('entity_merge_invalid');
      return;
    }
    const entity = await h.app.inject({ method: 'GET', url: `/v1/entities/${UUID}`, headers: auth(a) });
    const data = json<{ entity: { data: { startAt: string; endAt: string } } }>(entity).entity.data;
    expect(Date.parse(data.endAt)).toBeGreaterThanOrEqual(Date.parse(data.startAt));
  });
});

describe('push/subscription: проверка endpoint как у отправки', () => {
  let h: Harness;
  let token: string;

  beforeAll(async () => {
    h = await makeHarness();
    token = (await bootstrapTwoParents(h)).a;
  });
  afterAll(async () => {
    await h.close();
  });

  const keys = { p256dh: 'p'.repeat(60), auth: 'a'.repeat(16) };
  const put = (endpoint: string) =>
    h.app.inject({ method: 'PUT', url: '/v1/push/subscription', headers: auth(token), payload: { endpoint, keys } });

  it.each([
    ['https://127.0.0.1:8443/internal', 'литеральный IP с портом'],
    ['https://127.0.0.1/internal', 'литеральный IP'],
    ['https://[::1]/internal', 'IPv6 loopback'],
    ['https://example.com@127.0.0.1/internal', 'userinfo и IP'],
    ['https://not-a-provider.example.com/push', 'хост вне allowlist'],
    ['http://fcm.googleapis.com/push', 'не https'],
  ])('отклоняет %s (%s)', async (endpoint) => {
    const res = await put(endpoint);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toMatch(/^(push_endpoint_.+|request_invalid)$/);
  });

  it('принимает allowlisted-хост', async () => {
    const res = await put('https://fcm.googleapis.com/fcm/send/abc');
    expect(res.statusCode).toBe(200);
  });
});
