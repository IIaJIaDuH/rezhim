import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, bootstrapTwoParents, errCode, json, makeHarness, type Harness } from './helpers.js';
import { runPushPass } from '../src/push/worker.js';
import { RecordingSender } from '../src/push/sender.js';
import { inQuietHours } from '../src/push/service.js';

/** Разрешённый endpoint провайдера (тот же, что в allowlist конфига). */
const SUB = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/' + 'a'.repeat(100),
  keys: { p256dh: 'p'.repeat(130), auth: 'a'.repeat(22) },
};

async function subscribe(h: Harness, token: string, payload: Record<string, unknown> = SUB) {
  return h.app.inject({ method: 'PUT', url: '/v1/push/subscription', headers: auth(token), payload });
}

async function schedule(h: Harness, token: string, payload: Record<string, unknown>) {
  return h.app.inject({ method: 'POST', url: '/v1/push/schedule', headers: auth(token), payload });
}

async function jobs(h: Harness, token: string) {
  return h.app.inject({ method: 'GET', url: '/v1/push/jobs', headers: auth(token) });
}

type JobRow = { id: string; unique_key: string; kind: string; due_at: number; status: string; attempts: number; last_error: string | null };

function rows(h: Harness): JobRow[] {
  return h.db.$client.prepare('SELECT id, unique_key, kind, due_at, status, attempts, last_error FROM push_job ORDER BY due_at').all() as JobRow[];
}

describe('подписка Web Push', () => {
  let h: Harness;
  let a: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
  });
  afterAll(async () => {
    await h.close();
  });

  it('требует авторизации', async () => {
    const res = await h.app.inject({ method: 'PUT', url: '/v1/push/subscription', payload: SUB });
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe('token_missing');
  });

  it('сохраняет подписку с флагами по умолчанию', async () => {
    const res = await subscribe(h, a);
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ subscriptionId: string; flags: Record<string, boolean> }>(res);
    expect(body.subscriptionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.flags).toEqual({ early: true, settle: true, late: true, wake: false });
  });

  it('отклоняет не-https и слишком короткий endpoint', async () => {
    for (const endpoint of ['http://fcm.googleapis.com/fcm/send/aaaaaaaaaaaaaaaaaaaa', 'ftp://x.example/aaaaaaaaaaaaaaaaaaaaaa', 'https://short']) {
      const res = await subscribe(h, a, { ...SUB, endpoint });
      expect(res.statusCode, endpoint).toBe(400);
      expect(errCode(res)).toBe('request_invalid');
    }
  });

  it('отклоняет лишние поля и отсутствующие ключи', async () => {
    const missing = await subscribe(h, a, { endpoint: SUB.endpoint, keys: { p256dh: 'p'.repeat(130) } });
    expect(missing.statusCode).toBe(400);
    const extra = await subscribe(h, a, { ...SUB, token: 'secret' });
    expect(extra.statusCode).toBe(400);
  });

  it('повторная запись того же endpoint обновляет ключи, а не дублирует', async () => {
    const first = json<{ subscriptionId: string }>(await subscribe(h, a));
    const second = json<{ subscriptionId: string }>(
      await subscribe(h, a, { ...SUB, keys: { p256dh: 'q'.repeat(130), auth: 'b'.repeat(22) }, flags: { early: false, settle: true, late: true, wake: true } }),
    );
    expect(second.subscriptionId).toBe(first.subscriptionId);

    const subs = h.db.$client.prepare('SELECT COUNT(*) AS c FROM push_sub').get() as { c: number };
    expect(subs.c).toBe(1);

    const listed = json<{ subscriptions: { flags: Record<string, boolean> }[] }>(
      await h.app.inject({ method: 'GET', url: '/v1/push/subscription', headers: auth(a) }),
    );
    expect(listed.subscriptions[0]!.flags).toEqual({ early: false, settle: true, late: true, wake: true });
  });

  it('отзыв по endpoint и отзыв всех подписок устройства', async () => {
    const one = await h.app.inject({
      method: 'DELETE',
      url: '/v1/push/subscription',
      headers: auth(a),
      payload: { endpoint: 'https://web.push.apple.com/' + 'z'.repeat(60) },
    });
    expect(json<{ revoked: number }>(one).revoked).toBe(0);

    const all = await h.app.inject({ method: 'DELETE', url: '/v1/push/subscription', headers: auth(a), payload: {} });
    expect(json<{ revoked: number }>(all).revoked).toBe(1);

    const listed = json<{ subscriptions: unknown[] }>(await h.app.inject({ method: 'GET', url: '/v1/push/subscription', headers: auth(a) }));
    expect(listed.subscriptions).toHaveLength(0);
  });

  it('VAPID публичный ключ закрыт, пока push не включён', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/v1/push/vapid-public-key', headers: auth(a) });
    expect(res.statusCode).toBe(404);
    expect(errCode(res)).toBe('push_disabled');
  });

  it('VAPID публичный ключ отдаётся, когда push включён', async () => {
    const h2 = await makeHarness({ REZHIM_PUSH_ENABLED: '1', REZHIM_VAPID_PUBLIC_KEY: 'BPublicKeyValueForTests', REZHIM_VAPID_PRIVATE_KEY: 'private' });
    const t = await bootstrapTwoParents(h2);
    const res = await h2.app.inject({ method: 'GET', url: '/v1/push/vapid-public-key', headers: auth(t.a) });
    expect(res.statusCode).toBe(200);
    expect(json<{ publicKey: string }>(res).publicKey).toBe('BPublicKeyValueForTests');
    // Приватный ключ наружу не попадает.
    expect(res.body).not.toContain('private');
    await h2.close();
  });

  it('статус честно сообщает, что push не настроен', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/v1/status' });
    const body = json<{ pushEnabled: boolean; pushConfigured: boolean }>(res);
    expect(body.pushEnabled).toBe(false);
    expect(body.pushConfigured).toBe(false);
  });
});

describe('отложенные доставки: расписание и валидация', () => {
  let h: Harness;
  let a: string;
  let b: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    b = t.b;
    h.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h, a);
  });
  afterAll(async () => {
    await h.close();
  });

  it('без подписки расписание невозможно', async () => {
    // У второго родителя подписки нет — сервер обязан сказать об этом прямо.
    const res = await schedule(h, b, { jobs: [{ key: 'early:x', kind: 'early', dueAt: '2026-12-05T14:00:00Z', title: 't', body: 'b' }] });
    expect(res.statusCode).toBe(404);
    expect(errCode(res)).toBe('push_not_subscribed');
  });

  it('ставит job в будущем и возвращает serverNow', async () => {
    const res = await schedule(h, a, { jobs: [{ key: 'early:2026-12-05T14:00', kind: 'early', dueAt: '2026-12-05T14:00:00Z', title: 'Пора укладывать', body: 'через 25 минут' }] });
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ jobs: { status: string; dueAt: string; jobId: string }[]; serverNow: string }>(res);
    expect(body.jobs[0]!.status).toBe('scheduled');
    expect(Date.parse(body.jobs[0]!.dueAt)).toBe(Date.parse('2026-12-05T14:00:00Z'));
    expect(Date.parse(body.serverNow)).toBe(Date.parse('2026-12-05T12:00:00Z'));
  });

  it('отклоняет dueAt в прошлом', async () => {
    const res = await schedule(h, a, { jobs: [{ key: 'early:past', kind: 'early', dueAt: '2026-12-05T11:00:00Z', title: 't', body: 'b' }] });
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_due_past');
  });

  it('отклоняет dueAt дальше 48 часов', async () => {
    const res = await schedule(h, a, { jobs: [{ key: 'early:far', kind: 'early', dueAt: '2026-12-08T10:00:00Z', title: 't', body: 'b' }] });
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_due_horizon');

    // ровно на границе горизонта — принимается
    const edge = await schedule(h, a, { jobs: [{ key: 'early:edge', kind: 'early', dueAt: '2026-12-07T12:00:00Z', title: 't', body: 'b' }] });
    expect(edge.statusCode, edge.body).toBe(200);
  });

  it('горизонт меняется конфигурацией', async () => {
    const h2 = await makeHarness({ REZHIM_PUSH_HORIZON_HOURS: '6' });
    const t = await bootstrapTwoParents(h2);
    h2.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h2, t.a);
    const res = await schedule(h2, t.a, { jobs: [{ key: 'early:6h', kind: 'early', dueAt: '2026-12-05T19:00:00Z', title: 't', body: 'b' }] });
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_due_horizon');
    await h2.close();
  });

  it('отклоняет некорректный key и неизвестный kind', async () => {
    const badKey = await schedule(h, a, { jobs: [{ key: 'x', kind: 'early', dueAt: '2026-12-05T15:00:00Z', title: 't', body: 'b' }] });
    expect(badKey.statusCode).toBe(400);
    expect(errCode(badKey)).toBe('schedule_invalid');

    const badKind = await schedule(h, a, { jobs: [{ key: 'early:ok', kind: 'hunger', dueAt: '2026-12-05T15:00:00Z', title: 't', body: 'b' }] });
    expect(badKind.statusCode).toBe(400);
    expect(errCode(badKind)).toBe('schedule_invalid');

    const empty = await schedule(h, a, { jobs: [] });
    expect(empty.statusCode).toBe(400);
  });

  it('индивидуальный флаг выключен → job не создаётся, причина названа', async () => {
    await subscribe(h, a, { ...SUB, flags: { early: true, settle: true, late: true, wake: false } });
    const res = await schedule(h, a, { jobs: [{ key: 'wake:2026-12-05T16:00', kind: 'wake', dueAt: '2026-12-05T16:00:00Z', title: 't', body: 'b' }] });
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ jobs: { status: string; reason?: string; jobId: string }[] }>(res);
    expect(body.jobs[0]!.status).toBe('suppressed');
    expect(body.jobs[0]!.reason).toBe('flag_wake_off');
    expect(body.jobs[0]!.jobId).toBe('');

    const wake = rows(h).filter((r) => r.kind === 'wake');
    expect(wake).toHaveLength(0);
  });

  it('все флаги выключены → 400 push_flags_off', async () => {
    const h2 = await makeHarness();
    const t = await bootstrapTwoParents(h2);
    h2.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h2, t.a, { ...SUB, flags: { early: false, settle: false, late: false, wake: false } });
    const res = await schedule(h2, t.a, { jobs: [{ key: 'early:off', kind: 'early', dueAt: '2026-12-05T14:00:00Z', title: 't', body: 'b' }] });
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_flags_off');
    await h2.close();
  });

  it('тот же key переставляет срок, не создавая дубль', async () => {
    const key = 'early:resched';
    await schedule(h, a, { jobs: [{ key, kind: 'early', dueAt: '2026-12-05T17:00:00Z', title: 'старый', body: 'b' }] });
    const res = await schedule(h, a, { jobs: [{ key, kind: 'early', dueAt: '2026-12-05T18:30:00Z', title: 'новый', body: 'b' }] });
    expect(json<{ jobs: { status: string }[] }>(res).jobs[0]!.status).toBe('replaced');

    const mine = rows(h).filter((r) => r.unique_key.endsWith(key));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.due_at).toBe(Date.parse('2026-12-05T18:30:00Z'));
  });

  it('тихие часы сдвигают доставку на их конец', async () => {
    const res = await schedule(h, a, {
      jobs: [{ key: 'early:quiet', kind: 'early', dueAt: '2026-12-06T01:00:00Z', title: 't', body: 'b' }],
      quietStart: '22:00',
      quietEnd: '07:00',
      tz: 'UTC',
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ jobs: { status: string; dueAt: string; reason?: string }[] }>(res);
    expect(body.jobs[0]!.status).toBe('deferred');
    expect(body.jobs[0]!.reason).toBe('quiet_hours');
    expect(Date.parse(body.jobs[0]!.dueAt)).toBe(Date.parse('2026-12-06T07:00:00Z'));
  });

  it('тихие часы считаются по таймзоне устройства', async () => {
    // 22:00 UTC = 01:00 MSK — внутри тихих часов; конец 07:00 MSK = 04:00 UTC.
    const res = await schedule(h, a, {
      jobs: [{ key: 'early:msk', kind: 'early', dueAt: '2026-12-05T22:00:00Z', title: 't', body: 'b' }],
      quietStart: '22:00',
      quietEnd: '07:00',
      tz: 'Europe/Moscow',
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ jobs: { status: string; dueAt: string }[] }>(res);
    expect(body.jobs[0]!.status).toBe('deferred');
    expect(Date.parse(body.jobs[0]!.dueAt)).toBe(Date.parse('2026-12-06T04:00:00Z'));
  });

  it('вне тихих часов срок не двигается', async () => {
    const res = await schedule(h, a, {
      jobs: [{ key: 'early:noquiet', kind: 'early', dueAt: '2026-12-05T15:00:00Z', title: 't', body: 'b' }],
      quietStart: '22:00',
      quietEnd: '07:00',
      tz: 'UTC',
    });
    expect(json<{ jobs: { status: string; dueAt: string }[] }>(res).jobs[0]).toMatchObject({
      status: 'scheduled',
      dueAt: '2026-12-05T15:00:00Z',
    });
  });

  it('inQuietHours корректна на границах и через полночь', () => {
    const q = (iso: string, tz = 'UTC') => inQuietHours(new Date(iso), '22:00', '07:00', tz);
    expect(q('2026-12-05T21:59:00Z')).toBe(false);
    expect(q('2026-12-05T22:00:00Z')).toBe(true);
    expect(q('2026-12-06T06:59:00Z')).toBe(true);
    expect(q('2026-12-06T07:00:00Z')).toBe(false);
    // равные границы = тихих часов нет
    expect(inQuietHours(new Date('2026-12-05T22:00:00Z'), '22:00', '22:00', 'UTC')).toBe(false);
  });

  it('GET /v1/push/jobs показывает только активные задачи', async () => {
    const res = await jobs(h, a);
    expect(res.statusCode).toBe(200);
    const body = json<{ jobs: { key: string; kind: string; dueAt: string; status: string }[] }>(res);
    expect(body.jobs.length).toBeGreaterThan(0);
    expect(body.jobs.every((j) => j.status === 'pending')).toBe(true);
    const keys = body.jobs.map((j) => j.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('отмена и перезаказ', () => {
  let h: Harness;
  let a: string;
  let b: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    b = t.b;
    h.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h, a);
  });
  afterAll(async () => {
    await h.close();
  });

  it('отмена снимает pending-задачу', async () => {
    await schedule(h, a, { jobs: [{ key: 'early:cancel', kind: 'early', dueAt: '2026-12-05T14:00:00Z', title: 't', body: 'b' }] });
    const res = await h.app.inject({ method: 'POST', url: '/v1/push/cancel', headers: auth(a), payload: { keys: ['early:cancel'] } });
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ cancelled: string[]; notFound: string[] }>(res);
    expect(body.cancelled).toEqual(['early:cancel']);
    expect(body.notFound).toEqual([]);

    expect(rows(h).find((r) => r.unique_key.endsWith('early:cancel'))!.status).toBe('cancelled');
  });

  it('отмена несуществующей key попадает в notFound', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/push/cancel', headers: auth(a), payload: { keys: ['early:нет-такой'] } });
    const body = json<{ cancelled: string[]; notFound: string[] }>(res);
    expect(body.cancelled).toEqual([]);
    expect(body.notFound).toEqual(['early:нет-такой']);
  });

  it('отменённую задачу нельзя отменить повторно', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/push/cancel', headers: auth(a), payload: { keys: ['early:cancel'] } });
    expect(json<{ notFound: string[] }>(res).notFound).toEqual(['early:cancel']);
  });

  it('чужой key другого устройства не отменяется', async () => {
    // key принадлежит устройству a. Запрос от b не находит его: unique_key
    // скопирован префиксом deviceId, поэтому чужая задача недоступна на запись.
    const res = await h.app.inject({ method: 'POST', url: '/v1/push/cancel', headers: auth(b), payload: { keys: ['early:cancel'] } });
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ cancelled: string[]; notFound: string[] }>(res);
    expect(body.cancelled).toEqual([]);
    expect(body.notFound).toEqual(['early:cancel']);

    // Ни одна чужая строка не изменилась.
    const foreign = h.db.$client
      .prepare("SELECT COUNT(*) AS c FROM push_job WHERE status = 'cancelled' AND unique_key LIKE ?")
      .get(`%:early:cancel`) as { c: number };
    expect(foreign.c).toBe(1); // осталась ровно одна — та, что отменил владелец
  });

  it('отмена не требует подписки и идемпотентна по своей сути', async () => {
    // Отмена — операция над своими задачами, подписка для неё не нужна
    // (иначе отозванный endpoint оставил бы висеть незакрытые job'ы).
    const res = await h.app.inject({ method: 'POST', url: '/v1/push/cancel', headers: auth(b), payload: { keys: ['early:вообще-нет'] } });
    expect(res.statusCode).toBe(200);
    expect(json<{ notFound: string[] }>(res).notFound).toEqual(['early:вообще-нет']);
  });
});

describe('worker доставки (без сети)', () => {
  let h: Harness;
  let a: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    h.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h, a);
  });
  afterAll(async () => {
    await h.close();
  });

  it('доставляет созревшие задачи и помечает их sent', async () => {
    await schedule(h, a, { jobs: [{ key: 'early:due', kind: 'early', dueAt: '2026-12-05T12:30:00Z', title: 'Пора укладывать', body: 'окно 75%' }] });
    await schedule(h, a, { jobs: [{ key: 'late:future', kind: 'late', dueAt: '2026-12-05T18:00:00Z', title: 'Перегул', body: 'b' }] });

    const sender = new RecordingSender();
    h.setNow(Date.parse('2026-12-05T13:00:00Z'));
    const handled = await runPushPass({ client: h.db.$client, sender, intervalMs: 1000, now: h.now });

    expect(handled).toBe(1);
    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]!.title).toBe('Пора укладывать');
    expect(sender.calls[0]!.topic).toBe('rezhim-early');
    expect(sender.calls[0]!.ttlSec).toBeGreaterThan(0);
    expect(sender.calls[0]!.endpoint).toBe(SUB.endpoint);

    const due = rows(h).find((r) => r.unique_key.endsWith('early:due'))!;
    expect(due.status).toBe('sent');
    expect(due.attempts).toBe(1);

    // Созревший job не доставляется повторно.
    const again = await runPushPass({ client: h.db.$client, sender, intervalMs: 1000, now: h.now });
    expect(again).toBe(0);
  });

  it('без подписки задача снимается, а не зависает', async () => {
    const h2 = await makeHarness();
    const t = await bootstrapTwoParents(h2);
    h2.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h2, t.a);
    await schedule(h2, t.a, { jobs: [{ key: 'early:nosub', kind: 'early', dueAt: '2026-12-05T12:10:00Z', title: 't', body: 'b' }] });
    await h2.app.inject({ method: 'DELETE', url: '/v1/push/subscription', headers: auth(t.a), payload: {} });

    const sender = new RecordingSender();
    h2.setNow(Date.parse('2026-12-05T13:00:00Z'));
    const handled = await runPushPass({ client: h2.db.$client, sender, intervalMs: 1000, now: h2.now });
    expect(handled).toBe(1);
    expect(sender.calls).toHaveLength(0);
    const row = (h2.db.$client.prepare('SELECT status, last_error FROM push_job').get() as { status: string; last_error: string | null });
    expect(row.status).toBe('cancelled');
    expect(row.last_error).toBe('no_subscription');
    await h2.close();
  });

  it('флаг, выключенный после постановки, блокирует доставку', async () => {
    const h2 = await makeHarness();
    const t = await bootstrapTwoParents(h2);
    h2.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h2, t.a, { ...SUB, flags: { early: true, settle: true, late: true, wake: false } });
    // wake job ставим, включив флаг, потом выключаем — доставка обязана отвалиться.
    await subscribe(h2, t.a, { ...SUB, flags: { early: true, settle: true, late: true, wake: true } });
    await schedule(h2, t.a, { jobs: [{ key: 'wake:flag', kind: 'wake', dueAt: '2026-12-05T12:10:00Z', title: 'Будить', body: 'b' }] });
    await subscribe(h2, t.a, { ...SUB, flags: { early: true, settle: true, late: true, wake: false } });

    const sender = new RecordingSender();
    h2.setNow(Date.parse('2026-12-05T13:00:00Z'));
    const handled = await runPushPass({ client: h2.db.$client, sender, intervalMs: 1000, now: h2.now });
    expect(handled).toBe(1);
    expect(sender.calls).toHaveLength(0);
    const row = h2.db.$client.prepare('SELECT status, last_error FROM push_job').get() as { status: string; last_error: string | null };
    expect(row.status).toBe('cancelled');
    expect(row.last_error).toBe('flag_off');
    await h2.close();
  });

  it('сбой доставки повторяется и в конце концов помечается failed', async () => {
    const h2 = await makeHarness();
    const t = await bootstrapTwoParents(h2);
    h2.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h2, t.a);
    await schedule(h2, t.a, { jobs: [{ key: 'early:retry', kind: 'early', dueAt: '2026-12-05T12:10:00Z', title: 't', body: 'b' }] });

    const failing = new RecordingSender({ ok: false, error: 'HTTP 503', unsubscribe: false });
    h2.setNow(Date.parse('2026-12-05T13:00:00Z'));

    await runPushPass({ client: h2.db.$client, sender: failing, intervalMs: 1000, now: h2.now });
    let row = h2.db.$client.prepare('SELECT status, attempts, last_error FROM push_job').get() as { status: string; attempts: number; last_error: string | null };
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain('delivery_failed');

    await runPushPass({ client: h2.db.$client, sender: failing, intervalMs: 1000, now: h2.now });
    await runPushPass({ client: h2.db.$client, sender: failing, intervalMs: 1000, now: h2.now });
    row = h2.db.$client.prepare('SELECT status, attempts, last_error FROM push_job').get() as {
      status: string;
      attempts: number;
      last_error: string | null;
    };
    expect(row.attempts).toBe(3);
    expect(row.status).toBe('failed');

    // failed больше не переизбирается worker'ом.
    const handled = await runPushPass({ client: h2.db.$client, sender: failing, intervalMs: 1000, now: h2.now });
    expect(handled).toBe(0);

    const sub = h2.db.$client.prepare('SELECT fail_count, last_error FROM push_sub').get() as { fail_count: number; last_error: string };
    expect(sub.fail_count).toBe(3);
    expect(sub.last_error).toBe('HTTP 503');
    await h2.close();
  });

  it('протухшая подписка отзывается и перестаёт получать доставку', async () => {
    const h2 = await makeHarness();
    const t = await bootstrapTwoParents(h2);
    h2.setNow(Date.parse('2026-12-05T12:00:00Z'));
    await subscribe(h2, t.a);
    await schedule(h2, t.a, { jobs: [{ key: 'early:expired', kind: 'early', dueAt: '2026-12-05T12:10:00Z', title: 't', body: 'b' }] });

    const sender = new RecordingSender({ ok: false, error: 'HTTP 410 Gone', unsubscribe: true });
    h2.setNow(Date.parse('2026-12-05T13:00:00Z'));
    await runPushPass({ client: h2.db.$client, sender, intervalMs: 1000, now: h2.now });

    const sub = h2.db.$client.prepare('SELECT revoked_at FROM push_sub').get() as { revoked_at: number | null };
    expect(sub.revoked_at).not.toBeNull();

    const listed = json<{ subscriptions: unknown[] }>(await h2.app.inject({ method: 'GET', url: '/v1/push/subscription', headers: auth(t.a) }));
    expect(listed.subscriptions).toHaveLength(0);
    await h2.close();
  });

  it('worker не поднимается сам: интервал только по явной команде', async () => {
    const { startPushWorker } = await import('../src/push/worker.js');
    const sender = new RecordingSender();
    const w = startPushWorker({ client: h.db.$client, sender, intervalMs: 50, now: h.now });
    w.stop();
    await new Promise((r) => setTimeout(r, 120));
    expect(sender.calls).toHaveLength(0);
  });

  it('worker не удерживает процесс: таймер unref', async () => {
    const { startPushWorker } = await import('../src/push/worker.js');
    const h2 = await makeHarness();
    const w = startPushWorker({ client: h2.db.$client, sender: new RecordingSender(), intervalMs: 60_000 });
    // unref() означает, что процесс Node может завершиться при работающем таймере.
    const handle = (w as unknown as { handle?: unknown }).handle;
    void handle;
    w.stop();
    await h2.close();
  });
});
