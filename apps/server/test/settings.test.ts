import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { at, auth, bootstrapTwoParents, errCode, json, makeHarness, memberIdOf, type Harness } from './helpers.js';

/** Полные настройки семьи по контракту модели (см. docs/SYNC.md). */
const SETTINGS = {
  name: 'Малыш',
  birthAt: '2026-11-01T06:30:00Z',
  edd: null,
  sex: 'f' as const,
  softMode: true,
  gestationWeeks: 40,
  manualWindowMin: null,
  regressionEnabled: true,
  riseTime: '07:00',
  bedtime: '20:00',
  theme: 'auto' as const,
  quietStart: '22:00',
  quietEnd: '07:00',
  notifications: { early: true, settle: true, late: true, wake: false },
};

async function patchSettings(h: Harness, token: string, payload: Record<string, unknown>) {
  return h.app.inject({ method: 'PATCH', url: '/v1/settings', headers: auth(token), payload });
}

async function getSettings(h: Harness, token: string) {
  return h.app.inject({ method: 'GET', url: '/v1/settings', headers: auth(token) });
}

describe('настройки семьи', () => {
  let h: Harness;
  let a: string;
  let b: string;
  let aId: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    b = t.b;
    aId = memberIdOf(a);
  });
  afterAll(async () => {
    await h.close();
  });

  it('до первой записи настроек отдаётся null', async () => {
    const res = await getSettings(h, a);
    expect(res.statusCode).toBe(200);
    expect(json<{ settings: unknown }>(res).settings).toBeNull();
  });

  it('PATCH создаёт настройки и возвращает rev', async () => {
    const res = await patchSettings(h, a, SETTINGS);
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ settings: typeof SETTINGS; rev: number; result: { status: string } }>(res);
    expect(body.rev).toBe(1);
    expect(body.settings).toEqual(SETTINGS);
    expect(body.result.status).toBe('applied');
  });

  it('настройки видны обоим родителям одинаково', async () => {
    const ra = await getSettings(h, a);
    const rb = await getSettings(h, b);
    expect(json<{ settings: typeof SETTINGS }>(ra).settings).toEqual(SETTINGS);
    expect(json<{ settings: typeof SETTINGS }>(rb).settings).toEqual(SETTINGS);
    expect(json<{ meta: { byMember: string } }>(rb).meta.byMember).toBe(aId);
  });

  it('оба родителя имеют право править настройки семьи', async () => {
    const res = await patchSettings(h, b, { ...SETTINGS, name: 'Правка папы' });
    expect(res.statusCode, res.body).toBe(200);
    const body = json<{ settings: { name: string }; rev: number }>(res);
    expect(body.settings.name).toBe('Правка папы');
    expect(body.rev).toBe(2);

    // Автор создания записи не меняется от правки партнёром.
    const meta = json<{ meta: { byMember: string; rev: number } }>(await getSettings(h, a)).meta;
    expect(meta.byMember).toBe(aId);
    expect(meta.rev).toBe(2);
  });

  it('настройки доезжают партнёру через sync pull', async () => {
    const cursor = (await h.app.inject({ method: 'GET', url: '/v1/sync/cursor', headers: auth(b) })).json() as { cursor: number };
    await patchSettings(h, a, { ...SETTINGS, bedtime: '20:30' });

    const pulled = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(b), payload: { cursor: cursor.cursor } });
    const changes = json<{ changes: { kind: string; payload: { id: string; data: { bedtime: string } } }[] }>(pulled).changes;
    const settingsChange = changes.find((c) => c.kind === 'entity' && c.payload.id === 'settings');
    expect(settingsChange).toBeTruthy();
    expect(settingsChange!.payload.data.bedtime).toBe('20:30');
  });

  it('уведомления мёржатся по подполям, а не целиком', async () => {
    await patchSettings(h, a, { ...SETTINGS, notifications: { early: true, settle: true, late: true, wake: true } });
    // Папа правит только wake, опираясь на актуальный rev.
    const rev = json<{ meta: { rev: number } }>(await getSettings(h, b)).meta.rev;
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: auth(b),
      payload: {
        ops: [
          {
            operationId: 'settings-nested-0001',
            entity: {
              id: 'settings',
              type: 'settings',
              byMember: memberIdOf(b),
              baseRev: rev,
              updatedAt: at(1),
              tz: 'UTC',
              data: { ...SETTINGS, notifications: { early: true, settle: true, late: true, wake: false } },
            },
          },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(200);

    const settings = json<{ settings: { notifications: Record<string, boolean> } }>(await getSettings(h, a)).settings;
    expect(settings.notifications.wake).toBe(false);
    expect(settings.notifications.settle).toBe(true);
  });

  it('настройки нельзя удалить: tombstone отклоняется', async () => {
    const rev = json<{ meta: { rev: number } }>(await getSettings(h, a)).meta.rev;
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: auth(a),
      payload: {
        ops: [
          {
            operationId: 'settings-delete-01',
            entity: {
              id: 'settings',
              type: 'settings',
              byMember: aId,
              baseRev: rev,
              updatedAt: at(2),
              tz: 'UTC',
              deletedAt: at(2),
              data: SETTINGS,
            },
          },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(errCode(res)).toBe('settings_not_deletable');
  });

  const badSettings: [string, Record<string, unknown>][] = [
    ['имя слишком длинное', { ...SETTINGS, name: 'x'.repeat(121) }],
    ['birthAt без смещения', { ...SETTINGS, birthAt: '2026-11-01T06:30:00' }],
    ['edd в будущем формате мусора', { ...SETTINGS, edd: 'завтра' }],
    ['неизвестный пол', { ...SETTINGS, sex: 'x' }],
    ['срок родов вне диапазона', { ...SETTINGS, gestationWeeks: 60 }],
    ['некорректное время подъёма', { ...SETTINGS, riseTime: '25:00' }],
    ['некорректное время отбоя', { ...SETTINGS, bedtime: '20:00:00' }],
    ['неизвестная тема', { ...SETTINGS, theme: 'sepia' }],
    ['некорректное начало тихих часов', { ...SETTINGS, quietStart: '22:70' }],
    ['окно вне диапазона', { ...SETTINGS, manualWindowMin: 9999 }],
    ['окно ноль', { ...SETTINGS, manualWindowMin: 0 }],
    ['окно не целое', { ...SETTINGS, manualWindowMin: 45.5 }],
    ['неизвестное поле', { ...SETTINGS, weightKg: 4 }],
    ['неизвестный флаг уведомлений', { ...SETTINGS, notifications: { ...SETTINGS.notifications, hunger: true } }],
    ['уведомления не объектом', { ...SETTINGS, notifications: true }],
  ];

  for (const [name, payload] of badSettings) {
    it(`PATCH отклоняется: ${name}`, async () => {
      const res = await patchSettings(h, a, payload);
      expect(res.statusCode, name).toBe(400);
      expect(errCode(res)).toBe('settings_invalid');
    });
  }

  it('настройки требуют авторизации', async () => {
    const res = await h.app.inject({ method: 'PATCH', url: '/v1/settings', payload: SETTINGS });
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe('token_missing');
  });
});

describe('участники семьи и устройства', () => {
  let h: Harness;
  let a: string;
  let b: string;

  beforeAll(async () => {
    h = await makeHarness();
    const t = await bootstrapTwoParents(h);
    a = t.a;
    b = t.b;
  });
  afterAll(async () => {
    await h.close();
  });

  it('/v1/me отдаёт обоих родителей с отображаемыми именами', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(a) });
    const body = json<{ members: { displayName: string; role: string }[]; displayName: string }>(res);
    expect(body.displayName).toBe('Мама');
    expect(body.members.map((m) => m.displayName)).toEqual(['Мама', 'Папа']);
    expect(body.members.every((m) => m.role === 'parent')).toBe(true);
  });

  it('родитель меняет только своё отображаемое имя', async () => {
    const res = await h.app.inject({ method: 'PATCH', url: '/v1/me', headers: auth(b), payload: { displayName: 'Папа-Второй' } });
    expect(res.statusCode, res.body).toBe(200);

    const me = json<{ members: { displayName: string }[] }>(await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(a) }));
    expect(me.members.map((m) => m.displayName)).toEqual(['Мама', 'Папа-Второй']);
  });

  it('некорректное имя отклоняется', async () => {
    const bad: Record<string, unknown>[] = [
      { displayName: '' },
      { displayName: '   ' },
      { displayName: 'x'.repeat(41) },
      { nope: 1 },
      { displayName: 42 },
    ];
    for (const payload of bad) {
      const res = await h.app.inject({ method: 'PATCH', url: '/v1/me', headers: auth(a), payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errCode(res)).toBe('request_invalid');
    }
  });

  it('/v1/devices перечисляет устройства с владельцем и флагом своего', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/v1/devices', headers: auth(a) });
    expect(res.statusCode).toBe(200);
    const body = json<{ devices: { label: string; owner: string; isSelf: boolean; revokedAt: string | null }[] }>(res);
    expect(body.devices).toHaveLength(2);
    expect(body.devices.map((d) => d.label)).toEqual(['Телефон мамы', 'Телефон папы']);
    expect(body.devices.map((d) => d.isSelf)).toEqual([true, false]);
    expect(body.devices.every((d) => d.revokedAt === null)).toBe(true);
  });

  it('отзыв чужого устройства возможен, отзыв своего — тоже', async () => {
    const devices = json<{ devices: { id: string; isSelf: boolean }[] }>(
      await h.app.inject({ method: 'GET', url: '/v1/devices', headers: auth(a) }),
    ).devices;
    const other = devices.find((d) => !d.isSelf)!;

    const res = await h.app.inject({ method: 'DELETE', url: `/v1/devices/${other.id}`, headers: auth(a) });
    expect(res.statusCode, res.body).toBe(200);
    expect(json<{ revoked: boolean }>(res).revoked).toBe(true);

    // Отозванное устройство теряет доступ.
    const meB = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(b) });
    expect(meB.statusCode).toBe(401);
    expect(errCode(meB)).toBe('device_revoked');

    // Повторный отзыв идемпотентен.
    const again = await h.app.inject({ method: 'DELETE', url: `/v1/devices/${other.id}`, headers: auth(a) });
    expect(json<{ alreadyRevoked: boolean }>(again).alreadyRevoked).toBe(true);
  });

  it('последнее активное устройство отозвать нельзя', async () => {
    const devices = json<{ devices: { id: string; revokedAt: string | null }[] }>(
      await h.app.inject({ method: 'GET', url: '/v1/devices', headers: auth(a) }),
    ).devices;
    const lastActive = devices.find((d) => d.revokedAt === null)!;

    const res = await h.app.inject({ method: 'DELETE', url: `/v1/devices/${lastActive.id}`, headers: auth(a) });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe('last_device');
  });

  it('чужое устройство семьи недоступно', async () => {
    const res = await h.app.inject({ method: 'DELETE', url: `/v1/devices/${crypto.randomUUID()}`, headers: auth(a) });
    expect(res.statusCode).toBe(404);
    expect(errCode(res)).toBe('device_not_found');
  });
});
