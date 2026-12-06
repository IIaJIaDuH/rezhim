import { afterEach, describe, expect, it } from 'vitest';
import { auth, bootstrapTwoParents, errCode, feedOp, makeHarness, memberIdOf, sleepOp, type Harness } from './helpers.js';
import type { EntityType } from '../src/sync/validators.js';

/**
 * Контракт partial-патча (docs/SYNC.md §2.3): клиент присылает только реально
 * изменённые поля (`entity.fields`), нетронутые поля сохраняют свои per-field часы,
 * `updatedAt` ставится только полям патча, `fields.<x>.by` — редактор.
 * Лимиты данных — контракт DATA-клиента (name ≤ 120 и '' допустимо, birthAt/edd
 * дата или дата-время, note ≤ 2000, amountMl ≤ 5000, manualWindowMin кратен 5).
 */

// Метки позже реального «сейчас»: PATCH /v1/settings ставит server-updatedAt = Date.now(),
// и LWW честно отбрасывает более старую правку. Для patch-тестов часов это важно.
const T0 = '2099-01-01T10:00:00Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();

const FEED = { at: at(0), kind: 'bottle', amountMl: 100, durationSec: null, note: '' };

const SETTINGS = {
  name: 'Малыш', birthAt: '2026-06-01', edd: null, sex: 'm', softMode: false, gestationWeeks: 40,
  manualWindowMin: null, regressionEnabled: false, riseTime: '07:00', bedtime: '20:00', theme: 'auto',
  quietStart: '22:00', quietEnd: '07:00', notifications: { early: true, settle: true, late: true, wake: false },
};

type Entity = { rev: number; byMember: string; data: Record<string, unknown>; fields: Record<string, { v: unknown; at: string; by: string }>; deletedAt: string | null };

async function get(h: Harness, token: string, id: string): Promise<Entity> {
  const res = await h.app.inject({ method: 'GET', url: `/v1/entities/${id}`, headers: auth(token) });
  if (res.statusCode !== 200) throw new Error(`GET ${id}: ${res.statusCode} ${res.body}`);
  return (res.json() as { entity: Entity }).entity;
}

function pushOp(h: Harness, token: string, op: Record<string, unknown>) {
  return h.app.inject({ method: 'POST', url: '/v1/sync/push', headers: auth(token), payload: { ops: [op] } });
}

describe('partial-патч entity.fields', () => {
  let h: Harness | null = null;
  afterEach(async () => {
    if (h) await h.close();
    h = null;
  });

  it('A меняет amount (fields), B офлайн меняет note (fields) с устаревшим amount → 150/noteB, часы полей независимы', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const bId = memberIdOf(t.b);
    const id = '77777777-7777-4777-8777-777777777777';

    const r0 = await pushOp(h, t.a, feedOp('pp-create-000001', id, aId, FEED, { updatedAt: at(0) }));
    expect(r0.statusCode, r0.body).toBe(200);

    // A: только amountMl @ t+10, baseRev 1
    const r1 = await pushOp(h, t.a, {
      operationId: 'pp-a-amount-0001',
      entity: { id, type: 'feed', byMember: aId, baseRev: 1, updatedAt: at(10), tz: 'UTC', fields: { amountMl: 150 } },
    });
    expect(r1.statusCode, r1.body).toBe(200);
    expect(((r1.json() as { ops: { status: string; rev: number }[] }).ops[0])).toMatchObject({ status: 'applied', rev: 2 });

    // B: только note @ t+20, baseRev 1 (его копия ещё не видит amount=150 — и не шлёт amount)
    const r2 = await pushOp(h, t.b, {
      operationId: 'pp-b-note-000001',
      entity: { id, type: 'feed', byMember: bId, baseRev: 1, updatedAt: at(20), tz: 'UTC', fields: { note: 'noteB' } },
    });
    expect(r2.statusCode, r2.body).toBe(200);

    const e = await get(h, t.a, id);
    expect(e.data).toMatchObject({ amountMl: 150, note: 'noteB', at: at(0), kind: 'bottle' });
    // per-field часы: amount — метка A, note — метка B, нетронутые — исходная.
    expect(e.fields.amountMl).toEqual({ v: 150, at: at(10), by: aId });
    expect(e.fields.note).toEqual({ v: 'noteB', at: at(20), by: bId });
    expect(e.fields.at).toEqual({ v: at(0), at: at(0), by: aId });
    expect(e.fields.kind).toEqual({ v: 'bottle', at: at(0), by: aId });
    expect(e.byMember).toBe(aId); // created-by фиксирован
    expect(e.rev).toBe(3);
  });

  it('полная data по-прежнему принимается; нетронутые поля при полной data НЕ рестампятся (three-way по baseRev)', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const id = '88888888-8888-4888-8888-888888888888';
    await pushOp(h, t.a, feedOp('pd-create-000001', id, aId, FEED, { updatedAt: at(0) }));
    // Полная data с актуальным baseRev: значения совпали с base → поля не менялись → часы исходные.
    const r = await pushOp(h, t.a, feedOp('pd-full-0000001', id, aId, { ...FEED, amountMl: 150 }, { baseRev: 1, updatedAt: at(30) }));
    expect(r.statusCode, r.body).toBe(200);
    const e = await get(h, t.a, id);
    expect(e.fields.amountMl).toEqual({ v: 150, at: at(30), by: aId });
    expect(e.fields.note).toEqual({ v: '', at: at(0), by: aId }); // не рестампнулось на at(30)
  });

  it('новая запись с fields вместо data → 400 (нужна полная data)', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const r = await pushOp(h, t.a, {
      operationId: 'pp-new-patch-0001',
      entity: { id: '99999999-9999-4999-8999-999999999999', type: 'feed', byMember: aId, baseRev: 0, updatedAt: at(0), tz: 'UTC', fields: { amountMl: 5 } },
    });
    expect(r.statusCode).toBe(400);
    expect(errCode(r)).toBe('entity_patch_on_create');
    const n = h.db.$client.prepare('SELECT COUNT(*) AS c FROM entity').get() as { c: number };
    expect(n.c).toBe(0);
  });

  it('неизвестное поле в патче → 400 entity_patch_invalid; запись не изменена', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await pushOp(h, t.a, feedOp('pu-create-000001', id, aId, FEED, { updatedAt: at(0) }));
    const r = await pushOp(h, t.a, {
      operationId: 'pu-unknown-000001',
      entity: { id, type: 'feed', byMember: aId, baseRev: 1, updatedAt: at(5), tz: 'UTC', fields: { amountML: 7 } },
    });
    expect(r.statusCode).toBe(400);
    expect(errCode(r)).toBe('entity_patch_invalid');
    expect((r.json() as { error: { details: { issues: { path: string }[] } } }).error.details.issues[0]!.path).toBe('amountML');
    const e = await get(h, t.a, id);
    expect(e.rev).toBe(1);
    expect(e.data.amountMl).toBe(100);
  });

  it('пустой патч {} → 400 entity_patch_empty; data и fields вместе → 400 push_request_invalid; без обоих → 400', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await pushOp(h, t.a, feedOp('pe-create-000001', id, aId, FEED, { updatedAt: at(0) }));
    const base = { id, type: 'feed', byMember: aId, baseRev: 1, updatedAt: at(5), tz: 'UTC' };

    const empty = await pushOp(h, t.a, { operationId: 'pe-empty-00000001', entity: { ...base, fields: {} } });
    expect(empty.statusCode).toBe(400);
    expect(errCode(empty)).toBe('entity_patch_empty');

    const both = await pushOp(h, t.a, { operationId: 'pe-both-000000001', entity: { ...base, data: FEED, fields: { note: 'x' } } });
    expect(both.statusCode).toBe(400);
    expect(errCode(both)).toBe('push_request_invalid');

    const neither = await pushOp(h, t.a, { operationId: 'pe-neither-00001', entity: { ...base } });
    expect(neither.statusCode).toBe(400);
    expect(errCode(neither)).toBe('push_request_invalid');
    const e = await get(h, t.a, id);
    expect(e.rev).toBe(1);
  });

  it('патч на удалённую запись без deletedAt сохраняет tombstone; fields + deletedAt:null восстанавливает', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await pushOp(h, t.a, feedOp('pt-create-000001', id, aId, FEED, { updatedAt: at(0) }));
    await pushOp(h, t.a, feedOp('pt-delete-000001', id, aId, FEED, { baseRev: 1, updatedAt: at(5), deletedAt: at(5) }));
    expect((await get(h, t.a, id)).deletedAt).toBe(at(5));

    const edit = await pushOp(h, t.a, { operationId: 'pt-edit-000000001', entity: { id, type: 'feed', byMember: aId, baseRev: 2, updatedAt: at(7), tz: 'UTC', fields: { note: 'правка' } } });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await get(h, t.a, id)).deletedAt).toBe(at(5)); // tombstone держится

    const restore = await pushOp(h, t.a, { operationId: 'pt-restore-00001', entity: { id, type: 'feed', byMember: aId, baseRev: 3, updatedAt: at(9), tz: 'UTC', deletedAt: null, fields: { note: 'вернул' } } });
    expect(restore.statusCode, restore.body).toBe(200);
    const e = await get(h, t.a, id);
    expect(e.deletedAt).toBeNull();
    expect(e.data.note).toBe('вернул');
  });

  it('tombstone-only: fields:{} + deletedAt проходит и НЕ рестампит ни одного поля; fields:{} без deletedAt → 400', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const bId = memberIdOf(t.b);
    const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await pushOp(h, t.a, feedOp('ts-create-000001', id, aId, { ...FEED, note: 'n' }, { updatedAt: at(0) }));
    const before = await get(h, t.a, id);

    // Удаление: только tombstone, ни одного поля данных.
    const del = await pushOp(h, t.b, { operationId: 'ts-delete-0000001', entity: { id, type: 'feed', byMember: bId, baseRev: 1, updatedAt: at(10), tz: 'UTC', deletedAt: at(10), fields: {} } });
    expect(del.statusCode, del.body).toBe(200);
    expect((del.json() as { ops: { status: string }[] }).ops[0]?.status).toBe('applied');
    const after = await get(h, t.a, id);
    expect(after.deletedAt).toBe(at(10));
    // Все поля данных — байт-в-байт те же часы и авторы, что до удаления.
    const { deletedAt: _b, ...dataBefore2 } = before.fields;
    const { deletedAt: _a, ...dataAfter2 } = after.fields;
    expect(dataAfter2).toEqual(dataBefore2);
    expect(after.fields.deletedAt).toEqual({ v: at(10), at: at(10), by: bId });

    // Повторное удаление тем же deletedAt (идемпотентный retry) — без изменений.
    const again = await pushOp(h, t.b, { operationId: 'ts-delete-0000002', entity: { id, type: 'feed', byMember: bId, baseRev: 2, updatedAt: at(11), tz: 'UTC', deletedAt: at(10), fields: {} } });
    expect(again.statusCode, again.body).toBe(200);
    expect((again.json() as { ops: { status: string }[] }).ops[0]?.status).toBe('unchanged');
    expect((await get(h, t.a, id)).fields).toEqual(after.fields);

    // Восстановление: только снятие tombstone.
    const restore = await pushOp(h, t.b, { operationId: 'ts-restore-00001', entity: { id, type: 'feed', byMember: bId, baseRev: 2, updatedAt: at(20), tz: 'UTC', deletedAt: null, fields: {} } });
    expect(restore.statusCode, restore.body).toBe(200);
    const restored = await get(h, t.a, id);
    expect(restored.deletedAt).toBeNull();
    const { deletedAt: _d, ...dataBefore } = before.fields;
    const { deletedAt: _r, ...dataAfter } = restored.fields;
    expect(dataAfter).toEqual(dataBefore); // поля данных не тронуты

    // Чистый fields:{} без deletedAt — по-прежнему ошибка.
    const empty = await pushOp(h, t.a, { operationId: 'ts-empty-000000001', entity: { id, type: 'feed', byMember: aId, baseRev: 3, updatedAt: at(30), tz: 'UTC', fields: {} } });
    expect(empty.statusCode).toBe(400);
    expect(errCode(empty)).toBe('entity_patch_empty');

    // Старое восстановление (deletedAt:null раньше текущего tombstone) не снимает tombstone: LWW.
    await pushOp(h, t.a, { operationId: 'ts-delete-0000003', entity: { id, type: 'feed', byMember: aId, baseRev: 3, updatedAt: at(40), tz: 'UTC', deletedAt: at(40), fields: {} } });
    const stale = await pushOp(h, t.b, { operationId: 'ts-stale-00000001', entity: { id, type: 'feed', byMember: bId, baseRev: 3, updatedAt: at(25), tz: 'UTC', deletedAt: null, fields: {} } });
    expect(stale.statusCode, stale.body).toBe(200);
    expect((await get(h, t.a, id)).deletedAt).toBe(at(40));
  });

  it('инвариант проверяется на собранной записи: patch endAt < startAt → 400, хотя сам патч валиден по схеме', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await pushOp(h, t.a, sleepOp('pi-create-000001', id, aId, { startAt: at(0), endAt: at(60), kind: 'nap' }, { updatedAt: at(0) }));
    const r = await pushOp(h, t.a, { operationId: 'pi-bad-end-000001', entity: { id, type: 'sleep', byMember: aId, baseRev: 1, updatedAt: at(5), tz: 'UTC', fields: { endAt: at(-30) } } });
    expect(r.statusCode).toBe(400);
    expect(errCode(r)).toBe('entity_data_invalid');
    const e = await get(h, t.a, id);
    expect(e.data.endAt).toBe(at(60));
  });

  it('settings: вложенный partial notifications мержится с текущим, а не заменяет его', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const bId = memberIdOf(t.b);
    const r0 = await h.app.inject({ method: 'PATCH', url: '/v1/settings', headers: auth(t.a), payload: SETTINGS });
    expect(r0.statusCode, r0.body).toBe(200);

    const r = await pushOp(h, t.b, {
      operationId: 'ps-wake-00000001',
      entity: { id: 'settings', type: 'settings', byMember: bId, baseRev: 1, updatedAt: at(5), tz: 'UTC', fields: { notifications: { wake: true } } },
    });
    expect(r.statusCode, r.body).toBe(200);
    const e = await get(h, t.a, 'settings');
    expect(e.data.notifications).toEqual({ early: true, settle: true, late: true, wake: true });
    expect(e.fields['notifications.wake']).toEqual({ v: true, at: at(5), by: bId });
    expect(e.fields['notifications.early']).toMatchObject({ v: true, by: aId }); // не тронуто
  });

  it('settings: неизвестное подп поле notifications → 400, ничего не изменено', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const bId = memberIdOf(t.b);
    await h.app.inject({ method: 'PATCH', url: '/v1/settings', headers: auth(t.a), payload: SETTINGS });
    const r = await pushOp(h, t.b, {
      operationId: 'ps-hunger-0000001',
      entity: { id: 'settings', type: 'settings', byMember: bId, baseRev: 1, updatedAt: at(5), tz: 'UTC', fields: { notifications: { hunger: true } } },
    });
    expect(r.statusCode).toBe(400);
    expect(errCode(r)).toBe('entity_patch_invalid');
    expect((r.json() as { error: { details: { issues: { path: string }[] } } }).error.details.issues[0]!.path).toBe('notifications.hunger');
  });
});

describe('лимиты данных — контракт DATA-клиента', () => {
  let h: Harness | null = null;
  afterEach(async () => {
    if (h) await h.close();
    h = null;
  });

  it('settings: пустое имя, date-only birthAt, пустая birthAt, date-only edd, manualWindowMin=45 — принимаются', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const r = await pushOp(h, t.a, {
      operationId: 'lm-settings-00001',
      entity: { id: 'settings', type: 'settings', byMember: aId, baseRev: 0, updatedAt: at(0), tz: 'UTC', data: { ...SETTINGS, name: '', manualWindowMin: 45 } },
    });
    expect(r.statusCode, r.body).toBe(200);

    // Затем date-only edd и пустую birthAt — вторым push с более поздней меткой
    // (PATCH ставит реальное Date.now() < наши 2099-метки, и LWW бы его отклонил).
    const r1 = await get(h, t.a, 'settings');
    const r2 = await pushOp(h, t.a, { operationId: 'lm-settings-00002', entity: { id: 'settings', type: 'settings', byMember: aId, baseRev: r1.rev, updatedAt: at(1), tz: 'UTC', fields: { birthAt: '', edd: '2026-05-01' } } });
    expect(r2.statusCode, r2.body).toBe(200);
    const e = await get(h, t.a, 'settings');
    expect(e.data.birthAt).toBe('');
    expect(e.data.edd).toBe('2026-05-01');
    expect(e.data.manualWindowMin).toBe(45);
  });

  it('settings: невозможная дата 2026-02-31, manualWindowMin=47, name 121 → 400', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const cases: [string, Record<string, unknown>][] = [
      ['birthAt 2026-02-31', { ...SETTINGS, birthAt: '2026-02-31' }],
      ['manualWindowMin 47', { ...SETTINGS, manualWindowMin: 47 }],
      ['name 121', { ...SETTINGS, name: 'x'.repeat(121) }],
    ];
    let i = 0;
    for (const [name, data] of cases) {
      const r = await pushOp(h, t.a, { operationId: `lm-bad-${i++}-00000001`, entity: { id: 'settings', type: 'settings', byMember: aId, baseRev: 0, updatedAt: at(0), tz: 'UTC', data } });
      expect(r.statusCode, name).toBe(400);
      expect(errCode(r), name).toBe('entity_data_invalid');
    }
  });

  it('feed: note 2000 и amountMl 5000 принимаются, note 2001 и amountMl 5001 → 400', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const mk = (i: number, note: string, amountMl: number) => ({
      operationId: `lm-feed-${i}-00000001`,
      entity: { id: crypto.randomUUID(), type: 'feed' as EntityType, byMember: aId, baseRev: 0, updatedAt: at(0), tz: 'UTC', data: { ...FEED, note, amountMl } },
    });
    const ok1 = await pushOp(h, t.a, mk(0, 'x'.repeat(2000), 5000));
    expect(ok1.statusCode, ok1.body).toBe(200);
    const bad1 = await pushOp(h, t.a, mk(1, 'x'.repeat(2001), 10));
    expect(bad1.statusCode).toBe(400);
    const bad2 = await pushOp(h, t.a, mk(2, '', 5001));
    expect(bad2.statusCode).toBe(400);
    expect(errCode(bad2)).toBe('entity_data_invalid');
  });

  it('дата-время со смещением по-прежнему принимается для birthAt; birthAt без смещения с временем → 400', async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const ok = await pushOp(h, t.a, { operationId: 'lm-dt-ok-00000001', entity: { id: 'settings', type: 'settings', byMember: aId, baseRev: 0, updatedAt: at(0), tz: 'UTC', data: { ...SETTINGS, birthAt: '2026-06-01T00:00:00Z' } } });
    expect(ok.statusCode, ok.body).toBe(200);
    const bad = await pushOp(h, t.a, { operationId: 'lm-dt-bad-000001', entity: { id: 'settings', type: 'settings', byMember: aId, baseRev: 1, updatedAt: at(1), tz: 'UTC', fields: { birthAt: '2026-06-01T00:00:00' } } });
    expect(bad.statusCode).toBe(400);
    expect(errCode(bad)).toBe('entity_patch_invalid');
  });
});
