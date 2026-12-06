import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  at,
  auth,
  bootstrapTwoParents,
  diaperOp,
  errCode,
  feedOp,
  json,
  makeHarness,
  memberIdOf,
  sleepOp,
  type Harness,
} from './helpers.js';

type PullPayload = {
  id: string;
  type: string;
  byMember: string;
  rev: number;
  deletedAt: string | null;
  data: Record<string, unknown>;
};

async function pullAll(h: Harness, token: string, cursor = 0) {
  const res = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(token), payload: { cursor } });
  expect(res.statusCode).toBe(200);
  return json<{ changes: { seq: number; kind: string; payload: unknown }[]; cursor: number; hasMore: boolean; serverNow: string }>(res);
}

async function push(h: Harness, token: string, ops: unknown[]) {
  return h.app.inject({ method: 'POST', url: '/v1/sync/push', headers: auth(token), payload: { ops } });
}

async function getEntity(h: Harness, token: string, id: string) {
  const res = await h.app.inject({ method: 'GET', url: `/v1/entities/${id}`, headers: auth(token) });
  return json<{ entity: { rev: number; deletedAt: string | null; byMember: string; data: Record<string, unknown> } }>(res);
}

async function cursorOf(h: Harness, token: string) {
  return (await h.app.inject({ method: 'GET', url: '/v1/sync/cursor', headers: auth(token) })).json() as { cursor: number };
}

describe('синхронизация: push/pull и серверный курсор', () => {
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

  it('push создаёт запись, pull отдаёт её с автором', async () => {
    const id = crypto.randomUUID();
    const res = await push(h, a, [sleepOp('op-create-1', id, aId, { startAt: at(-120), endAt: at(-60), kind: 'nap' })]);
    expect(res.statusCode).toBe(200);
    const body = json<{ ops: { status: string; rev: number; seq: number | null }[]; serverCursor: number }>(res);
    expect(body.ops[0]!.status).toBe('applied');
    expect(body.ops[0]!.rev).toBe(1);
    expect(body.ops[0]!.seq).not.toBeNull();

    const pulled = await pullAll(h, b);
    const found = pulled.changes.map((c) => c.payload as PullPayload).find((p) => p.id === id);
    expect(found).toBeTruthy();
    expect(found!.data).toEqual({ startAt: at(-120), endAt: at(-60), kind: 'nap' });
    expect(found!.byMember).toBe(aId);
    expect(found!.deletedAt).toBeNull();
  });

  it('курсор монотонный серверный, а не клиентские часы', async () => {
    const before = await cursorOf(h, a);

    // Клиентские updatedAt намеренно из 2020 года: курсор всё равно растёт.
    const id = crypto.randomUUID();
    const res = await push(h, b, [
      sleepOp(
        'op-old-clock',
        id,
        bId,
        { startAt: '2020-01-01T10:00:00Z', endAt: '2020-01-01T11:00:00Z', kind: 'nap' },
        { updatedAt: '2020-01-01T12:00:00Z' },
      ),
    ]);
    expect(res.statusCode).toBe(200);
    const after = await cursorOf(h, b);
    expect(after.cursor).toBeGreaterThan(before.cursor);

    const pulled = await pullAll(h, a, before.cursor);
    const ids = pulled.changes.map((c) => (c.payload as PullPayload).id);
    expect(ids).toContain(id);
    expect(pulled.cursor).toBeGreaterThanOrEqual(after.cursor);
  });

  it('pull идемпотентен: повторный тот же курсор отдаёт то же окно', async () => {
    const first = await pullAll(h, a, 0);
    const second = await pullAll(h, a, 0);
    expect(second.changes.map((c) => c.seq)).toEqual(first.changes.map((c) => c.seq));
    expect(second.cursor).toBe(first.cursor);
  });

  it('pull ограничивает размер страницы и сообщает hasMore', async () => {
    for (let i = 0; i < 3; i++) {
      await push(h, a, [sleepOp(`op-page-${i}`, crypto.randomUUID(), aId, { startAt: at(-400 + i * 30), endAt: at(-380 + i * 30), kind: 'nap' })]);
    }
    const res = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(a), payload: { cursor: 0, limit: 2 } });
    const body = json<{ changes: { seq: number }[]; hasMore: boolean; cursor: number }>(res);
    expect(body.changes).toHaveLength(2);
    expect(body.hasMore).toBe(true);

    // Продолжение с отданного курсора не теряет и не дублирует записи.
    const next = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(a), payload: { cursor: body.cursor, limit: 2 } });
    const body2 = json<{ changes: { seq: number }[] }>(next);
    const seqs = [...body.changes, ...body2.changes].map((c) => c.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('pull за пределами лимита конфигурации отсекается', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(a), payload: { cursor: 0, limit: 10_000 } });
    const body = json<{ changes: unknown[] }>(res);
    expect(body.changes.length).toBeLessThanOrEqual(500);
  });

  it('снимок в pull полный: tz, fields и data соответствуют документированному контракту', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [
      sleepOp('op-snap-1', id, aId, { startAt: at(-500), endAt: null, kind: 'nap' }, { tz: 'Europe/Berlin', updatedAt: at(-500) }),
    ]);
    await push(h, a, [
      sleepOp('op-snap-2', id, aId, { startAt: at(-500), endAt: at(-450), kind: 'nap' }, { tz: 'Europe/Berlin', baseRev: 1, updatedAt: at(-450) }),
    ]);

    const pulled = await pullAll(h, b, 0);
    const snaps = pulled.changes
      .map((c) => c.payload as PullPayload & { tz: string | null; fields: Record<string, { v: unknown; at: string; by: string }> })
      .filter((p) => p.id === id)
      .sort((x, y) => x.rev - y.rev);

    expect(snaps).toHaveLength(2);
    for (const s of snaps) {
      // Клиент при повторной сборке записи по снимкам не должен терять ни одного поля.
      expect(s.tz).toBe('Europe/Berlin');
      expect(s.byMember).toBe(aId);
      expect(s.fields.kind?.v).toBe('nap');
      expect(s.fields.startAt?.at).toBe(at(-500));
      expect(s.fields.startAt?.by).toBe(aId);
    }
    expect(snaps[1]!.data.endAt).toBe(at(-450));
    expect(snaps[1]!.fields.endAt?.at).toBe(at(-450));
  });

  it('журнал append-only: pull отдаёт каждую ревизию отдельно', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [sleepOp('op-hist-1', id, aId, { startAt: at(-300), endAt: null, kind: 'nap' })]);
    await push(h, a, [sleepOp('op-hist-2', id, aId, { startAt: at(-300), endAt: at(-240), kind: 'nap' }, { baseRev: 1 })]);

    const pulled = await pullAll(h, b, 0);
    const revisions = pulled.changes
      .map((c) => c.payload as PullPayload)
      .filter((p) => p.id === id)
      .sort((x, y) => x.rev - y.rev);

    expect(revisions).toHaveLength(2);
    expect(revisions[0]!.rev).toBe(1);
    expect(revisions[0]!.data.endAt).toBeNull();
    expect(revisions[1]!.rev).toBe(2);
    expect(revisions[1]!.data.endAt).toBe(at(-240));
  });
});

describe('идемпотентность операций', () => {
  let h: Harness;
  let a: string;
  let aId: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    aId = memberIdOf(a);
  });
  afterAll(async () => {
    await h.close();
  });

  it('повторный operationId не создаёт ревизию', async () => {
    const id = crypto.randomUUID();
    const op = sleepOp('op-dup-1', id, aId, { startAt: at(-60), endAt: at(-30), kind: 'nap' });

    const first = await push(h, a, [op]);
    expect(json<{ ops: { status: string; rev: number }[] }>(first).ops[0]).toMatchObject({ status: 'applied', rev: 1 });

    const second = await push(h, a, [op]);
    expect(second.statusCode).toBe(200);
    expect(json<{ ops: { status: string; rev: number }[] }>(second).ops[0]).toMatchObject({ status: 'duplicate', rev: 1 });

    const row = h.db.$client.prepare('SELECT rev FROM entity WHERE id = ?').get(id) as { rev: number };
    expect(row.rev).toBe(1);
  });

  it('повтор в другом батче тоже duplicate, и курсор не растёт', async () => {
    const id = crypto.randomUUID();
    const op = sleepOp('op-dup-2', id, aId, { startAt: at(-90), endAt: at(-45), kind: 'nap' });
    await push(h, a, [op]);
    const c1 = await cursorOf(h, a);
    const res = await push(h, a, [op]);
    const c2 = await cursorOf(h, a);
    expect(json<{ ops: { status: string }[] }>(res).ops[0]!.status).toBe('duplicate');
    expect(c2.cursor).toBe(c1.cursor);
  });

  it('дубликат operationId внутри одного батча отклоняется целиком', async () => {
    const op = sleepOp('op-dup-3', crypto.randomUUID(), aId, { startAt: at(-10), endAt: null, kind: 'nap' });
    const res = await push(h, a, [op, op]);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('duplicate_operation_in_batch');
  });

  it('батч атомарен: одна некорректная операция откатывает весь батч', async () => {
    const goodId = crypto.randomUUID();
    const res = await push(h, a, [
      sleepOp('op-atomic-good', goodId, aId, { startAt: at(-200), endAt: at(-150), kind: 'nap' }),
      feedOp('op-atomic-bad', crypto.randomUUID(), aId, { at: at(-10), kind: 'bottle', amountMl: -5, durationSec: null, note: '' }),
    ]);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('entity_data_invalid');

    const row = h.db.$client.prepare('SELECT id FROM entity WHERE id = ?').get(goodId);
    expect(row).toBeUndefined();
    const log = h.db.$client.prepare('SELECT COUNT(*) AS c FROM change_log WHERE entity_id = ?').get(goodId) as { c: number };
    expect(log.c).toBe(0);
  });

  it('слишком большой батч отклоняется', async () => {
    const ops = Array.from({ length: 201 }, (_, i) =>
      sleepOp(`op-batch-overflow-${i}`, crypto.randomUUID(), aId, { startAt: at(i), endAt: null, kind: 'nap' }),
    );
    const res = await push(h, a, ops);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('batch_too_large');
  });
});

describe('last-write-wins по полю, а не по строке', () => {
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

  it('устаревшая копия строки не затирает правку партнёра', async () => {
    const id = crypto.randomUUID();

    // 1. Мама создаёт сон (rev 1).
    await push(h, a, [sleepOp('lww-create', id, aId, { startAt: at(-300), endAt: null, kind: 'nap' })]);

    // 2. Папа получил rev 1 и правит тип сна.
    await push(h, b, [sleepOp('lww-partner', id, bId, { startAt: at(-300), endAt: null, kind: 'night' }, { baseRev: 1, updatedAt: at(1) })]);

    // 3. Мама оффлайн дописывает конец сна, отставая: её копия всё ещё kind:'nap'.
    const res = await push(h, a, [
      sleepOp('lww-stale', id, aId, { startAt: at(-300), endAt: at(-240), kind: 'nap' }, { baseRev: 1, updatedAt: at(2) }),
    ]);
    expect(res.statusCode).toBe(200);

    const entity = await getEntity(h, b, id);
    // Конец сна от мамы дописался, тип от папы сохранился: строка не «перетёрта» целиком.
    expect(entity.entity.data.endAt).toBe(at(-240));
    expect(entity.entity.data.kind).toBe('night');
    expect(entity.entity.rev).toBe(3);
  });

  it('оба правили одно поле — побеждает более поздняя метка', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [feedOp('lwwf-create', id, aId, { at: at(-100), kind: 'bottle', amountMl: 100, durationSec: null, note: '' })]);
    await push(h, b, [
      feedOp('lwwf-partner', id, bId, { at: at(-100), kind: 'bottle', amountMl: 120, durationSec: null, note: '' }, { baseRev: 1, updatedAt: at(5) }),
    ]);
    const stale = await push(h, a, [
      feedOp('lwwf-stale', id, aId, { at: at(-100), kind: 'bottle', amountMl: 90, durationSec: null, note: '' }, { baseRev: 1, updatedAt: at(4) }),
    ]);
    expect(stale.statusCode).toBe(200);

    const entity = await getEntity(h, a, id);
    expect(entity.entity.data.amountMl).toBe(120);
  });

  it('операция без изменений не создаёт ревизию', async () => {
    const id = crypto.randomUUID();
    const data = { at: at(-50), kind: 'wet' };
    await push(h, a, [diaperOp('lwwd-create', id, aId, data)]);
    const res = await push(h, b, [diaperOp('lwwd-same', id, bId, data, { baseRev: 1, updatedAt: at(9) })]);
    expect(json<{ ops: { status: string }[] }>(res).ops[0]!.status).toBe('unchanged');
    const entity = await getEntity(h, b, id);
    expect(entity.entity.rev).toBe(1);
  });

  it('родитель не может приписать запись партнёру', async () => {
    const res = await push(h, b, [sleepOp('attr-forged', crypto.randomUUID(), aId, { startAt: at(-10), endAt: null, kind: 'nap' })]);
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe('member_mismatch');
  });

  it('автор записи не меняется при правке партнёром', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [diaperOp('author-1', id, aId, { at: at(-30), kind: 'dirty' })]);
    await push(h, b, [diaperOp('author-2', id, bId, { at: at(-30), kind: 'mixed' }, { baseRev: 1, updatedAt: at(3) })]);
    const entity = await getEntity(h, b, id);
    expect(entity.entity.byMember).toBe(aId);
    expect(entity.entity.data.kind).toBe('mixed');
  });
});

describe('мягкое удаление и восстановление', () => {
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

  it('удаление помечает tombstone и доезжает партнёру', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [feedOp('del-create', id, aId, { at: at(-30), kind: 'solid', amountMl: null, durationSec: null, note: 'каша' })]);

    const deletedAt = at(1);
    const res = await push(h, a, [
      feedOp('del-remove', id, aId, { at: at(-30), kind: 'solid', amountMl: null, durationSec: null, note: 'каша' }, { baseRev: 1, deletedAt, updatedAt: deletedAt }),
    ]);
    expect(res.statusCode).toBe(200);

    const entity = await getEntity(h, b, id);
    expect(entity.entity.deletedAt).toBe(deletedAt);
    // Данные не уничтожаются: запись остаётся для истории и undo.
    expect(entity.entity.data.note).toBe('каша');

    const pulled = await pullAll(h, b, 0);
    const tomb = pulled.changes.map((c) => c.payload as PullPayload).filter((p) => p.id === id).at(-1);
    expect(tomb!.deletedAt).toBe(deletedAt);
  });

  it('правка другого поля не воскресает удалённую запись', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [diaperOp('delx-create', id, aId, { at: at(-20), kind: 'wet' })]);
    await push(h, a, [diaperOp('delx-remove', id, aId, { at: at(-20), kind: 'wet' }, { baseRev: 1, deletedAt: at(1), updatedAt: at(1) })]);
    // deletedAt не передан вовсе — значит «удаление не трогали».
    await push(h, b, [diaperOp('delx-edit', id, bId, { at: at(-20), kind: 'mixed' }, { baseRev: 1, updatedAt: at(2) })]);

    const entity = await getEntity(h, b, id);
    expect(entity.entity.deletedAt).toBe(at(1));
    expect(entity.entity.data.kind).toBe('mixed');
  });

  it('восстановление снимает tombstone', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [diaperOp('res-create', id, aId, { at: at(-20), kind: 'wet' })]);
    await push(h, a, [diaperOp('res-remove', id, aId, { at: at(-20), kind: 'wet' }, { baseRev: 1, deletedAt: at(1), updatedAt: at(1) })]);
    const res = await push(h, a, [diaperOp('res-restore', id, aId, { at: at(-20), kind: 'wet' }, { baseRev: 2, deletedAt: null, updatedAt: at(2) })]);
    expect(res.statusCode).toBe(200);

    const entity = await getEntity(h, b, id);
    expect(entity.entity.deletedAt).toBeNull();
  });

  it('более старая метка партнёра не отменяет свежее удаление автора', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [diaperOp('resx-create', id, aId, { at: at(-20), kind: 'mixed' })]);
    await push(h, a, [diaperOp('resx-remove', id, aId, { at: at(-20), kind: 'mixed' }, { baseRev: 1, deletedAt: at(10), updatedAt: at(10) })]);
    await push(h, b, [diaperOp('resx-restore', id, bId, { at: at(-20), kind: 'mixed' }, { baseRev: 1, deletedAt: null, updatedAt: at(5) })]);

    const entity = await getEntity(h, b, id);
    expect(entity.entity.deletedAt).toBe(at(10));
  });
});

describe('конфликтующие записи сна', () => {
  it('расхождение > 15 мин по одному типу даёт плашку, обе записи сохранены', async () => {
    const h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const bId = memberIdOf(t.b);

    const idA = crypto.randomUUID();
    const idB = crypto.randomUUID();
    await push(h, t.a, [sleepOp('cf-mom-a', idA, aId, { startAt: at(-120), endAt: at(-60), kind: 'nap' })]);
    const res = await push(h, t.b, [sleepOp('cf-dad-a', idB, bId, { startAt: at(-90), endAt: at(-30), kind: 'nap' })]);

    expect(res.statusCode).toBe(200);
    const body = json<{ ops: { conflicts: { kind: string; deltaMin: number; entityA: string; entityB: string }[] }[] }>(res);
    expect(body.ops[0]!.conflicts).toHaveLength(1);
    expect(body.ops[0]!.conflicts[0]!.kind).toBe('sleep_overlap');
    expect(body.ops[0]!.conflicts[0]!.deltaMin).toBe(30);

    // Ни одна запись не потеряна.
    const both = h.db.$client.prepare("SELECT id FROM entity WHERE type = 'sleep' AND deleted_at IS NULL").all() as { id: string }[];
    expect(both.map((r) => r.id).sort()).toEqual([idA, idB].sort());

    // Плашка доезжает через pull.
    const pulled = await pullAll(h, t.a, 0);
    const conflicts = pulled.changes
      .filter((c) => c.kind === 'conflict')
      .map((c) => c.payload as { kind: string; deltaMin: number; entityA: string; entityB: string });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.kind).toBe('sleep_overlap');
    expect(conflicts[0]!.entityA < conflicts[0]!.entityB).toBe(true);

    // Повторная доставка той же операции не плодит вторую плашку.
    await push(h, t.b, [sleepOp('cf-dad-a', idB, bId, { startAt: at(-90), endAt: at(-30), kind: 'nap' })]);
    const rows = h.db.$client.prepare('SELECT COUNT(*) AS c FROM conflict').get() as { c: number };
    expect(rows.c).toBe(1);
    await h.close();
  });

  it('расхождение в пределах порога конфликтом не считается', async () => {
    const h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    await push(h, t.a, [sleepOp('cfok-mom', crypto.randomUUID(), memberIdOf(t.a), { startAt: at(-120), endAt: at(-60), kind: 'nap' })]);
    const res = await push(h, t.b, [sleepOp('cfok-dad', crypto.randomUUID(), memberIdOf(t.b), { startAt: at(-110), endAt: at(-55), kind: 'nap' })]);
    expect(json<{ ops: { conflicts: unknown[] }[] }>(res).ops[0]!.conflicts).toHaveLength(0);
    await h.close();
  });

  it('разные типы сна не конфликтуют', async () => {
    const h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    await push(h, t.a, [sleepOp('cft-mom-a', crypto.randomUUID(), memberIdOf(t.a), { startAt: at(-120), endAt: at(-60), kind: 'nap' })]);
    const res = await push(h, t.b, [sleepOp('cft-dad-a', crypto.randomUUID(), memberIdOf(t.b), { startAt: at(-90), endAt: at(-20), kind: 'night' })]);
    expect(json<{ ops: { conflicts: unknown[] }[] }>(res).ops[0]!.conflicts).toHaveLength(0);
    await h.close();
  });

  it('открытый сон у одного и закрытый у партнёра — конфликт, а не потеря', async () => {
    const h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    await push(h, t.a, [sleepOp('cfrun-mom', crypto.randomUUID(), memberIdOf(t.a), { startAt: at(-120), endAt: at(-40), kind: 'nap' })]);
    const res = await push(h, t.b, [sleepOp('cfrun-dad', crypto.randomUUID(), memberIdOf(t.b), { startAt: at(-80), endAt: null, kind: 'nap' })]);
    const conflicts = json<{ ops: { conflicts: { kind: string }[] }[] }>(res).ops[0]!.conflicts;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.kind).toBe('sleep_overlap');
    await h.close();
  });

  it('расхождение только по концу сна тоже помечается', async () => {
    const h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    await push(h, t.a, [sleepOp('cfe-mom-a', crypto.randomUUID(), memberIdOf(t.a), { startAt: at(-120), endAt: at(-60), kind: 'nap' })]);
    const res = await push(h, t.b, [sleepOp('cfe-dad-a', crypto.randomUUID(), memberIdOf(t.b), { startAt: at(-120), endAt: at(-20), kind: 'nap' })]);
    const conflicts = json<{ ops: { conflicts: { kind: string; deltaMin: number }[] }[] }>(res).ops[0]!.conflicts;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.kind).toBe('sleep_end_disagree');
    expect(conflicts[0]!.deltaMin).toBe(40);
    await h.close();
  });

  it('правка своего же сна чужой записью не считается', async () => {
    const h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    const aId = memberIdOf(t.a);
    const id = crypto.randomUUID();
    await push(h, t.a, [sleepOp('cfself-1', id, aId, { startAt: at(-120), endAt: at(-60), kind: 'nap' })]);
    const res = await push(h, t.a, [sleepOp('cfself-2', id, aId, { startAt: at(-200), endAt: at(-60), kind: 'nap' }, { baseRev: 1 })]);
    expect(json<{ ops: { conflicts: unknown[] }[] }>(res).ops[0]!.conflicts).toHaveLength(0);
    await h.close();
  });
});

describe('валидация данных на каждом маршруте', () => {
  let h: Harness;
  let a: string;
  let aId: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    aId = memberIdOf(a);
  });
  afterAll(async () => {
    await h.close();
  });

  const badCases: [string, typeof sleepOp, Record<string, unknown>][] = [
    ['неизвестный тип сна', sleepOp, { startAt: at(0), endAt: null, kind: 'sleepy' }],
    ['лишнее поле в данных', sleepOp, { startAt: at(0), endAt: null, kind: 'nap', extra: 1 }],
    ['конец сна раньше начала', sleepOp, { startAt: at(-10), endAt: at(-60), kind: 'nap' }],
    ['startAt без смещения', sleepOp, { startAt: '2026-12-05T10:00:00', endAt: null, kind: 'nap' }],
    ['отрицательный объём', feedOp, { at: at(0), kind: 'bottle', amountMl: -1, durationSec: null, note: '' }],
    ['неправдоподобный объём', feedOp, { at: at(0), kind: 'bottle', amountMl: 99999, durationSec: null, note: '' }],
    ['заметка длиннее лимита', feedOp, { at: at(0), kind: 'solid', amountMl: null, durationSec: null, note: 'x'.repeat(2001) }],
    ['отрицательная длительность', feedOp, { at: at(0), kind: 'bottle', amountMl: 100, durationSec: -5, note: '' }],
    ['неизвестный тип кормления', feedOp, { at: at(0), kind: 'cup', amountMl: null, durationSec: null, note: '' }],
    ['неизвестный тип подгузника', diaperOp, { at: at(0), kind: 'soaked' }],
    ['подгузник без поля at', diaperOp, { kind: 'wet' }],
  ];

  for (const [name, opFn, data] of badCases) {
    it(`отклоняется: ${name}`, async () => {
      // Уникальный operationId на кейс: иначе первый прошедший схему кейс записывает sync_op,
      // а остальные возвращаются как duplicate (200) до всякой валидации.
      const res = await push(h, a, [opFn('bad-case-' + crypto.randomUUID().slice(0, 8), crypto.randomUUID(), aId, data)]);
      expect(res.statusCode, name).toBe(400);
      expect(errCode(res)).toBe('entity_data_invalid');
    });
  }

  it('некорректный id записи отклоняется', async () => {
    const res = await push(h, a, [sleepOp('badid-op-1', 'not-a-uuid', aId, { startAt: at(0), endAt: null, kind: 'nap' })]);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_request_invalid');
  });

  it('короткий operationId отклоняется', async () => {
    const res = await push(h, a, [sleepOp('x', crypto.randomUUID(), aId, { startAt: at(0), endAt: null, kind: 'nap' })]);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_request_invalid');
  });

  it('без baseRev операция не принимается', async () => {
    const op = sleepOp('norev-op-1', crypto.randomUUID(), aId, { startAt: at(0), endAt: null, kind: 'nap' });
    delete (op.entity as Record<string, unknown>).baseRev;
    const res = await push(h, a, [op]);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_request_invalid');
  });

  it('пустой батч отклоняется', async () => {
    const res = await push(h, a, []);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_request_invalid');
  });

  it('неизвестное поле верхнего уровня отклоняется', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/sync/push', headers: auth(a), payload: { ops: [], extraField: true } });
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('push_request_invalid');
  });

  it('несовпадение типа у существующего id', async () => {
    const id = crypto.randomUUID();
    await push(h, a, [diaperOp('type-mismatch-1', id, aId, { at: at(0), kind: 'wet' })]);
    const res = await push(h, a, [sleepOp('type-mismatch-2', id, aId, { startAt: at(0), endAt: null, kind: 'nap' }, { baseRev: 1 })]);
    expect(res.statusCode).toBe(409);
    expect(errCode(res)).toBe('entity_type_mismatch');
  });

  it('несуществующая запись недоступна по id', async () => {
    const res = await h.app.inject({ method: 'GET', url: `/v1/entities/${crypto.randomUUID()}`, headers: auth(a) });
    expect(res.statusCode).toBe(404);
    expect(errCode(res)).toBe('entity_not_found');
  });
});

describe('изоляция семьи на уровне данных', () => {
  it('вторая семья не видит и не трогает записи первой', async () => {
    const h = await makeHarness();
    const t1 = await bootstrapTwoParents(h);
    const id = crypto.randomUUID();
    const pushed = await push(h, t1.a, [sleepOp('isolation-1', id, memberIdOf(t1.a), { startAt: at(-10), endAt: null, kind: 'nap' })]);
    expect(pushed.statusCode).toBe(200);

    const pulled = await pullAll(h, t1.a, 0);
    expect(pulled.changes.map((c) => (c.payload as PullPayload).id)).toContain(id);

    // Вторая семья в той же БД — проверка guard-условия (в бою инстанс односемейный).
    const fam2 = crypto.randomUUID();
    const member2 = crypto.randomUUID();
    const device2 = crypto.randomUUID();
    h.db.$client.prepare('INSERT INTO family (id, created_at, bootstrapped_at) VALUES (?, ?, ?)').run(fam2, Date.now(), Date.now());
    h.db.$client
      .prepare('INSERT INTO member (id, family_id, display_name, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(member2, fam2, 'Другая семья', 'parent', Date.now());
    h.db.$client
      .prepare('INSERT INTO device (id, member_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run(device2, member2, 'dev', Date.now(), Date.now());

    const { signToken } = await import('../src/auth.js');
    const token2 = await signToken(
      new TextEncoder().encode('test-jwt-secret-not-used-in-production-0123456789'),
      { deviceId: device2, memberId: member2, familyId: fam2 },
      1,
    );

    const foreign = await push(h, token2, [sleepOp('isolation-2', id, member2, { startAt: at(-10), endAt: null, kind: 'nap' })]);
    expect(foreign.statusCode).toBe(403);
    expect(errCode(foreign)).toBe('entity_foreign');

    const own = await pullAll(h, token2, 0);
    expect(own.changes).toHaveLength(0);

    const readForeign = await h.app.inject({ method: 'GET', url: `/v1/entities/${id}`, headers: auth(token2) });
    expect(readForeign.statusCode).toBe(404);

    const settingsOfOther = await h.app.inject({ method: 'GET', url: '/v1/settings', headers: auth(token2) });
    expect(settingsOfOther.statusCode).toBe(200);
    expect(json<{ settings: unknown }>(settingsOfOther).settings).toBeNull();
    await h.close();
  });
});
