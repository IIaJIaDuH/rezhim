import { afterEach, describe, expect, it } from 'vitest';
import { auth, bootstrapTwoParents, errCode, makeHarness, type Harness } from './helpers.js';

/**
 * B9: лимит отложенных доставок. Замены по тому же key не считаются новыми,
 * дубликаты key внутри одного запроса схлопываются, suppressed не занимают квоту.
 * Retry-After: 429 отдаёт и details.retryAfterSec, и заголовок Retry-After.
 */

const SUB = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/' + 'a'.repeat(100),
  keys: { p256dh: 'p'.repeat(130), auth: 'a'.repeat(22) },
};

async function setup(overrides: Record<string, string | undefined> = {}) {
  const h = await makeHarness(overrides);
  const t = await bootstrapTwoParents(h);
  const put = await h.app.inject({ method: 'PUT', url: '/v1/push/subscription', headers: auth(t.a), payload: SUB });
  expect(put.statusCode, put.body).toBe(200);
  return { h, t };
}

function job(h: Harness, key: string, kind: 'early' | 'settle' | 'late' | 'wake' = 'early', offsetMin = 60) {
  return { key, kind, dueAt: new Date(h.now() + offsetMin * 60_000).toISOString(), title: 't', body: 'b' };
}

async function schedule(h: Harness, token: string, jobs: unknown[]) {
  return h.app.inject({ method: 'POST', url: '/v1/push/schedule', headers: auth(token), payload: { jobs } });
}

describe('B9: лимит отложенных доставок', () => {
  let h: Harness | null = null;
  afterEach(async () => {
    if (h) await h.close();
    h = null;
  });

  it('40 новых → OK; замена тех же 40 key → OK, в БД по-прежнему 40', async () => {
    const s = await setup();
    h = s.h;
    const keys = Array.from({ length: 40 }, (_, i) => `early:2026-12-05:${i}`);
    const r1 = await schedule(h, s.t.a, keys.map((k) => job(h!, k)));
    expect(r1.statusCode, r1.body).toBe(200);
    expect((r1.json() as { jobs: { status: string }[] }).jobs.every((j) => j.status === 'scheduled')).toBe(true);

    const r2 = await schedule(h, s.t.a, keys.map((k, i) => job(h!, k, 'early', 120 + i)));
    expect(r2.statusCode, r2.body).toBe(200);
    const body = r2.json() as { jobs: { status: string; key: string }[] };
    expect(body.jobs.every((j) => j.status === 'replaced')).toBe(true);
    expect(body.jobs).toHaveLength(40);

    const count = h.db.$client.prepare("SELECT COUNT(*) AS c FROM push_job WHERE status = 'pending'").get() as { c: number };
    expect(count.c).toBe(40);
  });

  it('40 активных + 1 новый key → 429 push_job_limit', async () => {
    const s = await setup();
    h = s.h;
    const keys = Array.from({ length: 40 }, (_, i) => `early:x:${i}`);
    expect((await schedule(h, s.t.a, keys.map((k) => job(h!, k)))).statusCode).toBe(200);
    const r = await schedule(h, s.t.a, [job(h, 'early:new:one')]);
    expect(r.statusCode).toBe(429);
    expect(errCode(r)).toBe('push_job_limit');
  });

  it('30 активных + замена 10 из них + 11 новых (итого 41 новая позиция сверх лимита) → 429', async () => {
    const s = await setup();
    h = s.h;
    const keys = Array.from({ length: 30 }, (_, i) => `early:y:${i}`);
    expect((await schedule(h, s.t.a, keys.map((k) => job(h!, k)))).statusCode).toBe(200);
    // 10 замен (не новые) + 11 новых = 30 + 11 = 41 > 40
    const batch = [...keys.slice(0, 10), ...Array.from({ length: 11 }, (_, i) => `early:y-new:${i}`)];
    const r = await schedule(h, s.t.a, batch.map((k) => job(h!, k)));
    expect(r.statusCode).toBe(429);
    expect(errCode(r)).toBe('push_job_limit');
  });

  it('30 активных + 10 замен + 10 новых = 40 → OK', async () => {
    const s = await setup();
    h = s.h;
    const keys = Array.from({ length: 30 }, (_, i) => `early:z:${i}`);
    expect((await schedule(h, s.t.a, keys.map((k) => job(h!, k)))).statusCode).toBe(200);
    const batch = [...keys.slice(0, 10), ...Array.from({ length: 10 }, (_, i) => `early:z-new:${i}`)];
    const r = await schedule(h, s.t.a, batch.map((k) => job(h!, k)));
    expect(r.statusCode, r.body).toBe(200);
    const count = h.db.$client.prepare("SELECT COUNT(*) AS c FROM push_job WHERE status = 'pending'").get() as { c: number };
    expect(count.c).toBe(40);
  });

  it('дубликаты key в одном запросе схлопываются: 3× один key при 39 активных → OK, 1 запись', async () => {
    const s = await setup();
    h = s.h;
    const keys = Array.from({ length: 39 }, (_, i) => `early:d:${i}`);
    expect((await schedule(h, s.t.a, keys.map((k) => job(h!, k)))).statusCode).toBe(200);
    const r = await schedule(h, s.t.a, [job(h, 'early:dup:key', 'early', 60), job(h, 'early:dup:key', 'early', 90), job(h, 'early:dup:key', 'early', 120)]);
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { jobs: { key: string; dueAt: string }[] };
    expect(body.jobs).toHaveLength(1);
    // Последний в запросе выигрывает.
    expect(Date.parse(body.jobs[0]!.dueAt)).toBe(h.now() + 120 * 60_000);
    const count = h.db.$client.prepare("SELECT COUNT(*) AS c FROM push_job WHERE status = 'pending'").get() as { c: number };
    expect(count.c).toBe(40);
  });

  it('suppressed (флаг выключен) не занимает квоту: 40 active + 5 wake (flag off) → OK, 0 wake создано', async () => {
    const s = await setup();
    h = s.h;
    const keys = Array.from({ length: 40 }, (_, i) => `early:s:${i}`);
    expect((await schedule(h, s.t.a, keys.map((k) => job(h!, k)))).statusCode).toBe(200);
    const r = await schedule(h, s.t.a, Array.from({ length: 5 }, (_, i) => job(h!, `wake:s:${i}`, 'wake')));
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { jobs: { status: string; reason?: string }[] };
    expect(body.jobs.every((j) => j.status === 'suppressed' && j.reason === 'flag_wake_off')).toBe(true);
    const wake = h.db.$client.prepare("SELECT COUNT(*) AS c FROM push_job WHERE kind = 'wake'").get() as { c: number };
    expect(wake.c).toBe(0);
  });

  it('отмена освобождает квоту: 40 → cancel 10 → 10 новых → OK', async () => {
    const s = await setup();
    h = s.h;
    const keys = Array.from({ length: 40 }, (_, i) => `early:c:${i}`);
    expect((await schedule(h, s.t.a, keys.map((k) => job(h!, k)))).statusCode).toBe(200);
    const c = await h.app.inject({ method: 'POST', url: '/v1/push/cancel', headers: auth(s.t.a), payload: { keys: keys.slice(0, 10) } });
    expect((c.json() as { cancelled: string[] }).cancelled).toHaveLength(10);
    const r = await schedule(h, s.t.a, Array.from({ length: 10 }, (_, i) => job(h!, `early:c-new:${i}`)));
    expect(r.statusCode, r.body).toBe(200);
  });
});

describe('Retry-After: заголовок и тело согласованы', () => {
  it('429 содержит заголовок Retry-After = details.retryAfterSec', async () => {
    const h = await makeHarness();
    try {
      let last: { statusCode: number; headers: Record<string, unknown>; body: string } | null = null;
      for (let i = 0; i < 12; i++) {
        last = await h.app.inject({ method: 'POST', url: '/v1/setup', headers: { 'x-setup-token': 'wrong' }, payload: { displayName: 'X' } });
      }
      expect(last!.statusCode).toBe(429);
      const body = JSON.parse(last!.body) as { error: { code: string; details: { retryAfterSec: number } } };
      expect(body.error.code).toBe('setup_throttled');
      expect(body.error.details.retryAfterSec).toBeGreaterThan(0);
      expect(Number(last!.headers['retry-after'])).toBe(body.error.details.retryAfterSec);
      expect(String(last!.headers['retry-after'])).toMatch(/^\d+$/);
    } finally {
      await h.close();
    }
  });

  it('429 на переборе invite-кода тоже с заголовком', async () => {
    const h = await makeHarness();
    try {
      let last: { statusCode: number; headers: Record<string, unknown> } | null = null;
      for (let i = 0; i < 8; i++) {
        last = await h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: '000000', displayName: 'Взломщик' } });
      }
      expect(last!.statusCode).toBe(429);
      expect(Number(last!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    } finally {
      await h.close();
    }
  });
});
