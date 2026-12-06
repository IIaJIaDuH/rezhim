import { afterEach, describe, expect, it, vi } from 'vitest';
import { auth, bootstrapTwoParents, errCode, feedOp, makeHarness, sleepOp, memberIdOf, type Harness } from './helpers.js';
import { jwtSecret, signToken } from '../src/auth.js';
import { loadConfig } from '../src/config.js';

/**
 * Регрессии B3 (bootstrap через прокси), B6 (канонический id конфликта),
 * B7 (кэш auth ограничен exp), B8 (права второго родителя на настройки).
 * Каждый тест воспроизводил дефект на baseline до фикса.
 */

const SETTINGS = {
  name: 'Малыш', birthAt: '2026-06-01T00:00:00Z', edd: null, sex: 'm', softMode: false, gestationWeeks: 40,
  manualWindowMin: null, regressionEnabled: false, riseTime: '07:00', bedtime: '20:00', theme: 'auto',
  quietStart: '22:00', quietEnd: '07:00', notifications: { early: true, settle: true, late: true, wake: false },
};

describe('B3: bootstrap без токена через прокси запрещён', () => {
  let h: Harness | null = null;
  afterEach(async () => {
    if (h) await h.close();
    h = null;
  });

  it.each([
    ['x-forwarded-for', '203.0.113.45'],
    ['x-real-ip', '203.0.113.45'],
    ['x-forwarded-proto', 'https'],
    ['x-forwarded-host', 'glazkam.ru'],
  ])('peer 127.0.0.1 + %s → 403 setup_proxy_forbidden, семья не создана', async (header, value) => {
    h = await makeHarness({ REZHIM_SETUP_TOKEN: '' });
    const res = await h.app.inject({ method: 'POST', url: '/v1/setup', remoteAddress: '127.0.0.1', headers: { [header]: value }, payload: { displayName: 'Злоумышленник' } });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe('setup_proxy_forbidden');
    const families = h.db.$client.prepare('SELECT COUNT(*) AS c FROM family').get() as { c: number };
    expect(families.c).toBe(0);
    const members = h.db.$client.prepare('SELECT COUNT(*) AS c FROM member').get() as { c: number };
    expect(members.c).toBe(0);
  });

  it('настоящий loopback без прокси-заголовков по-прежнему разрешён (режим одной машины)', async () => {
    h = await makeHarness({ REZHIM_SETUP_TOKEN: '' });
    const res = await h.app.inject({ method: 'POST', url: '/v1/setup', remoteAddress: '127.0.0.1', payload: { displayName: 'Мама' } });
    expect(res.statusCode).toBe(201);
  });

  it('через прокси с корректным токеном — разрешено (единственный путь в production)', async () => {
    h = await makeHarness();
    const res = await h.app.inject({
      method: 'POST', url: '/v1/setup', remoteAddress: '127.0.0.1',
      headers: { 'x-setup-token': 'setup-secret-token', 'x-forwarded-for': '203.0.113.45', 'x-forwarded-proto': 'https' },
      payload: { displayName: 'Мама' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('REZHIM_ALLOW_LOOPBACK_SETUP=0 → 403 setup_disabled и без прокси', async () => {
    h = await makeHarness({ REZHIM_SETUP_TOKEN: '', REZHIM_ALLOW_LOOPBACK_SETUP: '0' });
    const res = await h.app.inject({ method: 'POST', url: '/v1/setup', remoteAddress: '127.0.0.1', payload: { displayName: 'Мама' } });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe('setup_disabled');
  });

  it('дефолт конфига: allowLoopbackSetup=true, trustProxy=false (bootstrap без токена разрешён только локально)', () => {
    const cfg = loadConfig({});
    expect(cfg.allowLoopbackSetup).toBe(true);
    expect(cfg.trustProxy).toBe(false);
    expect(cfg.setupToken).toBe('');
  });
});

describe('B6: канонический id конфликта и incremental pull', () => {
  it('повторная детекция возвращает сохранённый id; change_log ссылается на существующий id; pull отдаёт обновление', async () => {
    const h = await makeHarness();
    try {
      const t = await bootstrapTwoParents(h);
      const aId = memberIdOf(t.a);
      const bId = memberIdOf(t.b);
      const idA = '33333333-3333-4333-8333-333333333333';
      const idB = '44444444-4444-4444-8444-444444444444';
      const push = (token: string, op: unknown) =>
        h.app.inject({ method: 'POST', url: '/v1/sync/push', headers: auth(token), payload: { ops: [op] } });

      const r1 = await push(t.a, sleepOp('b6-a-create-00001', idA, aId, { startAt: '2026-12-05T09:00:00Z', endAt: '2026-12-05T10:00:00Z', kind: 'nap' }));
      expect(r1.statusCode).toBe(200);
      const r2 = await push(t.b, sleepOp('b6-b-create-00001', idB, bId, { startAt: '2026-12-05T09:30:00Z', endAt: '2026-12-05T10:30:00Z', kind: 'nap' }));
      const first = (r2.json() as { ops: { conflicts: { id: string }[] }[] }).ops[0]!.conflicts[0]!;
      expect(first).toBeDefined();

      const cursorAfterFirst = (r2.json() as { serverCursor: number }).serverCursor;
      const firstSeq = (h.db.$client.prepare('SELECT seq FROM conflict WHERE id = ?').get(first.id) as { seq: number }).seq;
      const storedRows = h.db.$client.prepare('SELECT id FROM conflict').all() as { id: string }[];
      expect(storedRows).toHaveLength(1);
      expect(storedRows[0]!.id).toBe(first.id);

      // B правит свою запись, перекрытие сохраняется → повторная детекция той же пары.
      const r3 = await push(t.b, sleepOp('b6-b-edit-000002', idB, bId, { startAt: '2026-12-05T09:30:00Z', endAt: '2026-12-05T10:45:00Z', kind: 'nap' }, { baseRev: 1, updatedAt: '2026-12-05T11:00:00Z' }));
      expect(r3.statusCode).toBe(200);
      const second = (r3.json() as { ops: { conflicts: { id: string }[] }[] }).ops[0]!.conflicts[0]!;
      expect(second).toBeDefined();
      expect(second.id).toBe(first.id); // канонический id, не новый uuid
      const secondSeq = (h.db.$client.prepare('SELECT seq FROM conflict WHERE id = ?').get(second.id) as { seq: number }).seq;
      expect(secondSeq).toBeGreaterThan(firstSeq);

      // В таблице по-прежнему одна строка — тот же id.
      const after = h.db.$client.prepare('SELECT id, seq, resolved_at FROM conflict').all() as { id: string; seq: number; resolved_at: number | null }[];
      expect(after).toHaveLength(1);
      expect(after[0]!.id).toBe(first.id);
      expect(after[0]!.seq).toBe(secondSeq);
      expect(after[0]!.resolved_at).toBeNull();

      // change_log: обе записи op='conflict' ссылаются на СУЩЕСТВУЮЩИЙ id.
      const log = h.db.$client.prepare("SELECT seq, entity_id FROM change_log WHERE op = 'conflict' ORDER BY seq").all() as { seq: number; entity_id: string }[];
      expect(log).toHaveLength(2);
      for (const row of log) {
        const exists = h.db.$client.prepare('SELECT 1 FROM conflict WHERE id = ?').get(row.entity_id);
        expect(exists, `change_log seq=${row.seq} ссылается на ${row.entity_id}`).toBeDefined();
        expect(row.entity_id).toBe(first.id);
      }

      // Incremental pull с курсора ПЕРВОЙ детекции отдаёт обновление (second.seq), не теряет его.
      const pull = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(t.a), payload: { cursor: cursorAfterFirst, limit: 50 } });
      expect(pull.statusCode).toBe(200);
      const changes = (pull.json() as { changes: { seq: number; kind: string; payload: { id: string; deltaMin: number } }[] }).changes;
      const conflictChanges = changes.filter((c) => c.kind === 'conflict');
      expect(conflictChanges).toHaveLength(1);
      expect(conflictChanges[0]!.seq).toBe(secondSeq);
      expect(conflictChanges[0]!.payload.id).toBe(first.id);
      expect(conflictChanges[0]!.payload.deltaMin).toBe(30);

      // Full pull с 0 отдаёт обе ревизии конфликта — клиент видит историю.
      const full = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(t.b), payload: { cursor: 0, limit: 100 } });
      const fullConflicts = (full.json() as { changes: { kind: string }[] }).changes.filter((c) => c.kind === 'conflict');
      expect(fullConflicts).toHaveLength(2);
    } finally {
      await h.close();
    }
  });
});

describe('B7: кэш проверки токена не переживает exp', () => {
  it('token с exp через 1 с: me 200, clock +2 с → 401 token_invalid', async () => {
    // jose проверяет exp по new Date(): подменяем системные часы вместе с часами harness.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'));
    let h: Harness | null = null;
    try {
      h = await makeHarness();
      h.setNow(Date.now());
      const setup = await h.app.inject({ method: 'POST', url: '/v1/setup', headers: { 'x-setup-token': 'setup-secret-token' }, payload: { displayName: 'Мама' } });
      const { deviceId, memberId, familyId } = setup.json() as { deviceId: string; memberId: string; familyId: string };
      // ttlDays = 1/86400 → ровно 1 секунда.
      const short = await signToken(jwtSecret(h.db, 'test-jwt-secret-not-used-in-production-0123456789'), { deviceId, memberId, familyId }, 1 / 86_400);
      const m1 = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(short) });
      expect(m1.statusCode).toBe(200); // прогрев кэша

      // Кэш ещё жив (validUntil = exp), но jose уже отказал бы — важно, что сервер
      // не держит запись в кэше дольше exp и перепроверяет токен после него.
      vi.setSystemTime(new Date('2026-12-05T12:00:02Z'));
      h.setNow(Date.now());
      const m2 = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(short) });
      expect(m2.statusCode).toBe(401);
      expect(errCode(m2)).toBe('token_invalid');
    } finally {
      await h?.close();
      vi.useRealTimers();
    }
  });

  it('токен без exp отклоняется (requiredClaims)', async () => {
    const h = await makeHarness();
    try {
      const setup = await h.app.inject({ method: 'POST', url: '/v1/setup', headers: { 'x-setup-token': 'setup-secret-token' }, payload: { displayName: 'Мама' } });
      const { deviceId, memberId, familyId } = setup.json() as { deviceId: string; memberId: string; familyId: string };
      const { SignJWT } = await import('jose');
      const noExp = await new SignJWT({ member_id: memberId, family_id: familyId })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(deviceId)
        .sign(jwtSecret(h.db, 'test-jwt-secret-not-used-in-production-0123456789'));
      const res = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(noExp) });
      expect(res.statusCode).toBe(401);
      expect(errCode(res)).toBe('token_invalid');
    } finally {
      await h.close();
    }
  });
});

describe('B8: второй родитель имеет полные права на настройки', () => {
  it('A создаёт настройки, B правит через PATCH и через sync push — оба применяются', async () => {
    const h = await makeHarness();
    try {
      const t = await bootstrapTwoParents(h);
      const aId = memberIdOf(t.a);
      const bId = memberIdOf(t.b);

      const r1 = await h.app.inject({ method: 'PATCH', url: '/v1/settings', headers: auth(t.a), payload: SETTINGS });
      expect(r1.statusCode, r1.body).toBe(200);
      const rev1 = (r1.json() as { rev: number }).rev;

      const r2 = await h.app.inject({ method: 'PATCH', url: '/v1/settings', headers: auth(t.b), payload: { ...SETTINGS, name: 'Правка папы' } });
      expect(r2.statusCode, r2.body).toBe(200);
      expect((r2.json() as { settings: { name: string } }).settings.name).toBe('Правка папы');
      expect((r2.json() as { rev: number }).rev).toBe(rev1 + 1);

      // И через очередь — это офлайн-путь второго родителя.
      const r3 = await h.app.inject({
        method: 'POST', url: '/v1/sync/push', headers: auth(t.b),
        payload: { ops: [{ operationId: 'b8-b-push-000001', entity: { id: 'settings', type: 'settings', byMember: bId, baseRev: rev1 + 1, updatedAt: new Date(h.now() + 60_000).toISOString(), tz: 'UTC', data: { ...SETTINGS, name: 'Через sync' } } }] },
      });
      expect(r3.statusCode, r3.body).toBe(200);
      const op = (r3.json() as { ops: { status: string; rev: number }[] }).ops[0]!;
      expect(op.status).toBe('applied');
      expect(op.rev).toBe(rev1 + 2);

      const cur = await h.app.inject({ method: 'GET', url: '/v1/settings', headers: auth(t.a) });
      const body = cur.json() as { settings: { name: string }; meta: { byMember: string; rev: number } };
      expect(body.settings.name).toBe('Через sync');
      // byMember = автор создания записи (фиксируется при создании), не последний редактор.
      expect(body.meta.byMember).toBe(aId);
      expect(body.meta.rev).toBe(rev1 + 2);
      expect(errCode(cur)).toBe('');
    } finally {
      await h.close();
    }
  });

  it('запись от имени партнёра по-прежнему запрещена (member_mismatch), а не settings_foreign', async () => {
    const h = await makeHarness();
    try {
      const t = await bootstrapTwoParents(h);
      const aId = memberIdOf(t.a);
      const r = await h.app.inject({
        method: 'POST', url: '/v1/sync/push', headers: auth(t.b),
        payload: { ops: [{ operationId: 'b8-b-forgery-001', entity: { id: 'settings', type: 'settings', byMember: aId, baseRev: 0, updatedAt: new Date().toISOString(), tz: 'UTC', data: SETTINGS } }] },
      });
      expect(r.statusCode).toBe(403);
      expect(errCode(r)).toBe('member_mismatch');
    } finally {
      await h.close();
    }
  });

  it('поMember записи не-настроек остаётся автором создания, но второй родитель может править поля', async () => {
    const h = await makeHarness();
    try {
      const t = await bootstrapTwoParents(h);
      const aId = memberIdOf(t.a);
      const bId = memberIdOf(t.b);
      const id = '66666666-6666-4666-8666-666666666666';
      const t0 = '2026-12-05T10:00:00Z';
      await h.app.inject({ method: 'POST', url: '/v1/sync/push', headers: auth(t.a), payload: { ops: [feedOp('b8-a-feed-000001', id, aId, { at: t0, kind: 'bottle', amountMl: 100, durationSec: null, note: '' }, { updatedAt: t0 })] } });
      const r = await h.app.inject({ method: 'POST', url: '/v1/sync/push', headers: auth(t.b), payload: { ops: [feedOp('b8-b-feed-000001', id, bId, { at: t0, kind: 'bottle', amountMl: 120, durationSec: null, note: '' }, { baseRev: 1, updatedAt: '2026-12-05T11:00:00Z' })] } });
      expect(r.statusCode).toBe(200);
      const e = await h.app.inject({ method: 'GET', url: `/v1/entities/${id}`, headers: auth(t.a) });
      const entity = (e.json() as { entity: { byMember: string; data: { amountMl: number }; fields: { amountMl: { by: string; at: string } } } }).entity;
      expect(entity.byMember).toBe(aId); // автор создания фиксирован
      expect(entity.data.amountMl).toBe(120);
      // per-field audit: .by = редактор поля (B), created-by остаётся aId.
      expect(entity.fields.amountMl.by).toBe(bId);
      expect(entity.fields.amountMl.at).toBe('2026-12-05T11:00:00Z'); // метка времени правки B сохранена
    } finally {
      await h.close();
    }
  });
});
