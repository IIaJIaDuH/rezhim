import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, bootstrapTwoParents, errCode, makeHarness, type Harness } from './helpers.js';

describe('первичная настройка и доступ', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it('setup без токена настройки отклоняется', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/setup', payload: { displayName: 'Кто-то' } });
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe('setup_token_invalid');
  });

  it('setup с неверным токеном отклоняется', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/setup',
      headers: { 'x-setup-token': 'wrong' },
      payload: { displayName: 'Кто-то' },
    });
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe('setup_token_invalid');
  });

  it('setup с корректным токеном создаёт семью, родителя и устройство', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/setup',
      headers: { 'x-setup-token': 'setup-secret-token' },
      payload: { displayName: 'Мама', deviceLabel: 'Телефон мамы' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { token: string; familyId: string; memberId: string; deviceId: string };
    expect(body.token.split('.')).toHaveLength(3);
    expect(body.familyId).toMatch(/^[0-9a-f-]{36}$/);

    const members = h.db.$client.prepare('SELECT display_name, role FROM member').all() as { display_name: string; role: string }[];
    expect(members).toEqual([{ display_name: 'Мама', role: 'parent' }]);
    const devices = h.db.$client.prepare('SELECT label FROM device').all() as { label: string }[];
    expect(devices).toEqual([{ label: 'Телефон мамы' }]);
  });

  it('повторный setup запрещён', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/setup',
      headers: { 'x-setup-token': 'setup-secret-token' },
      payload: { displayName: 'Второй владелец' },
    });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe('already_bootstrapped');
  });

  it('статус не раскрывает секретов', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/v1/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ bootstrapped: true, pushEnabled: false, pushConfigured: false, mcpEnabled: false, version: 'v1' });
    expect(res.body).not.toContain('setup-secret-token');
    expect(res.body).not.toContain('test-jwt-secret');
  });
});

describe('настройка без токена: только loopback', () => {
  it('с loopback разрешено, с внешнего адреса — нет', async () => {
    const h = await makeHarness({ REZHIM_SETUP_TOKEN: '' });
    const local = await h.app.inject({
      method: 'POST',
      url: '/v1/setup',
      remoteAddress: '127.0.0.1',
      payload: { displayName: 'Мама' },
    });
    expect(local.statusCode).toBe(201);

    const h2 = await makeHarness({ REZHIM_SETUP_TOKEN: '' });
    const remote = await h2.app.inject({
      method: 'POST',
      url: '/v1/setup',
      remoteAddress: '203.0.113.7',
      payload: { displayName: 'Чужой' },
    });
    expect(remote.statusCode).toBe(403);
    expect(errCode(remote)).toBe('setup_loopback_only');

    const h3 = await makeHarness({ REZHIM_SETUP_TOKEN: '', REZHIM_ALLOW_LOOPBACK_SETUP: '0' });
    const disabled = await h3.app.inject({ method: 'POST', url: '/v1/setup', remoteAddress: '127.0.0.1', payload: { displayName: 'Мама' } });
    expect(disabled.statusCode).toBe(403);
    expect(errCode(disabled)).toBe('setup_disabled');

    await h.close();
    await h2.close();
    await h3.close();
  });
});

describe('приглашения', () => {
  let h: Harness;
  let tokenA: string;

  beforeAll(async () => {
    h = await makeHarness();
    const setup = await h.app.inject({
      method: 'POST',
      url: '/v1/setup',
      headers: { 'x-setup-token': 'setup-secret-token' },
      payload: { displayName: 'Мама' },
    });
    tokenA = (setup.json() as { token: string }).token;
  });
  afterAll(async () => {
    await h.close();
  });

  it('код — ровно 6 цифр, хранится только хэш', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA) });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { code: string; expiresAt: string; ttlHours: number };
    expect(body.code).toMatch(/^\d{6}$/);
    expect(body.ttlHours).toBe(24);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeCloseTo(24 * 3600_000, -4);

    const rows = h.db.$client.prepare('SELECT code_hash FROM invite').all() as { code_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code_hash).not.toContain(body.code);
    expect(rows[0]!.code_hash).toHaveLength(64);
  });

  it('приглашение требует авторизации', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/invites' });
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe('token_missing');
  });

  it('повторное приглашение отзывает прежний код (ротация)', async () => {
    const first = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA) });
    const firstCode = (first.json() as { code: string }).code;

    const second = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA) });
    const secondCode = (second.json() as { code: string }).code;
    expect(secondCode).not.toBe(firstCode);

    const stale = await h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: firstCode, displayName: 'Третий' } });
    expect(stale.statusCode).toBe(401);
    expect(errCode(stale)).toBe('invite_invalid');

    const active = await h.app.inject({ method: 'GET', url: '/v1/invites/active', headers: auth(tokenA) });
    const activeBody = active.json() as { invite: { inviteId: string } };
    expect(activeBody.invite.inviteId).toBe((second.json() as { inviteId: string }).inviteId);
  });

  it('истёкший код не принимается', async () => {
    const inv = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA) });
    const code = (inv.json() as { code: string }).code;
    h.setNow(h.now() + 25 * 3600_000);

    const res = await h.app.inject({ method: 'POST', url: '/v1/join', payload: { code, displayName: 'Папа' } });
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe('invite_expired');
    h.setNow(Date.now());
  });

  it('некорректный формат кода отклоняется без обращения к БД', async () => {
    for (const bad of ['12345', '1234567', 'abcdef', '', null, 123456]) {
      const res = await h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: bad, displayName: 'Папа' } });
      expect(res.statusCode, `код ${String(bad)}`).toBe(403);
      expect(errCode(res)).toBe('invite_code_invalid');
    }
  });

  it('перебор одного кода блокируется: после 5 попыток — 429 с retryAfter', async () => {
    let last = 0;
    let body: { error?: { code?: string; details?: { retryAfterSec?: number } } } = {};
    for (let i = 0; i < 8; i++) {
      const res = await h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: '000000', displayName: 'Взломщик' } });
      last = res.statusCode;
      body = res.json() as typeof body;
    }
    expect(last).toBe(429);
    expect(body.error?.code).toBe('invite_throttled');
    expect(body.error?.details?.retryAfterSec).toBeGreaterThan(0);

    // Блокировка держится: следующая попытка по тому же коду сразу 429.
    const again = await h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: '000000', displayName: 'Взломщик' } });
    expect(again.statusCode).toBe(429);
  });

  it('перебор вслепую разными кодами упирается в лимит по IP', async () => {
    const h2 = await makeHarness();
    const setup = await h2.app.inject({
      method: 'POST',
      url: '/v1/setup',
      headers: { 'x-setup-token': 'setup-secret-token' },
      payload: { displayName: 'Мама' },
    });
    const token = (setup.json() as { token: string }).token;
    await h2.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(token) });

    let statuses: number[] = [];
    for (let i = 0; i < 30; i++) {
      const code = String(i).padStart(6, '0');
      const res = await h2.app.inject({ method: 'POST', url: '/v1/join', payload: { code, displayName: 'Перебор' } });
      statuses.push(res.statusCode);
    }
    // 20 попыток на 15 минут, дальше — 429. Ни одна неверная попытка не создаёт родителя.
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect(statuses.filter((s) => s === 201)).toHaveLength(0);
    const members = h2.db.$client.prepare('SELECT COUNT(*) AS c FROM member').get() as { c: number };
    expect(members.c).toBe(1);
    await h2.close();
  });

  it('код одноразовый', async () => {
    const h2 = await makeHarness();
    const t = await bootstrapTwoParents(h2);
    const inv = await h2.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(t.a) });
    // второй родитель уже есть — приглашение создаваться не должно
    expect(inv.statusCode).toBe(403);
    expect(errCode(inv)).toBe('member_limit');

    const reuse = await h2.app.inject({ method: 'POST', url: '/v1/join', payload: { code: t.code, displayName: 'Ещё кто-то' } });
    expect(reuse.statusCode).toBe(401);
    expect(errCode(reuse)).toBe('invite_used');
    await h2.close();
  });
});

describe('лимит двух родителей', () => {
  it('третий родитель не создаётся', async () => {
    const h = await makeHarness();
    const t = await bootstrapTwoParents(h);

    const members = h.db.$client.prepare('SELECT COUNT(*) AS c FROM member').get() as { c: number };
    expect(members.c).toBe(2);

    const me = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(t.a) });
    const meBody = me.json() as { members: { displayName: string }[] };
    expect(meBody.members.map((m) => m.displayName)).toEqual(['Мама', 'Папа']);
    await h.close();
  });

  it('гонка двух подключений по двум кодам даёт ровно двух родителей', async () => {
    const h = await makeHarness();
    const setup = await h.app.inject({
      method: 'POST',
      url: '/v1/setup',
      headers: { 'x-setup-token': 'setup-secret-token' },
      payload: { displayName: 'Мама' },
    });
    const tokenA = (setup.json() as { token: string }).token;

    const i1 = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA) });
    const code1 = (i1.json() as { code: string }).code;
    // Второй код получить нельзя (ротация отзывает первый), поэтому проверяем гонку
    // так: два параллельных join с одним и тем же кодом.
    const [r1, r2] = await Promise.all([
      h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: code1, displayName: 'Папа' } }),
      h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: code1, displayName: 'Кто-то ещё' } }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([201, 401]);

    const members = h.db.$client.prepare('SELECT COUNT(*) AS c FROM member').get() as { c: number };
    expect(members.c).toBe(2);
    await h.close();
  });

  it('гонка двух разных кодов при одном свободном месте', async () => {
    const h = await makeHarness();
    const setup = await h.app.inject({
      method: 'POST',
      url: '/v1/setup',
      headers: { 'x-setup-token': 'setup-secret-token' },
      payload: { displayName: 'Мама' },
    });
    const tokenA = (setup.json() as { token: string }).token;

    // Создаём два кода подряд: первый отзывается, поэтому в БД вручную оставляем
    // два активных приглашения — модель «родитель успел показать код двум устройствам».
    const i1 = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA) });
    const code1 = (i1.json() as { code: string }).code;
    const i2 = await h.app.inject({ method: 'POST', url: '/v1/invites', headers: auth(tokenA) });
    const code2 = (i2.json() as { code: string }).code;

    // Вернём первый код в активное состояние.
    h.db.$client.prepare('UPDATE invite SET revoked_at = NULL WHERE code_hash = (SELECT code_hash FROM invite WHERE id = ?)').run(
      (i1.json() as { inviteId: string }).inviteId,
    );

    const [r1, r2] = await Promise.all([
      h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: code1, displayName: 'Папа' } }),
      h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: code2, displayName: 'Бабушка' } }),
    ]);

    const ok = [r1.statusCode, r2.statusCode].filter((s) => s === 201).length;
    const rejected = [r1.statusCode, r2.statusCode].filter((s) => s === 403).length;
    expect(ok).toBe(1);
    expect(rejected).toBe(1);

    const members = h.db.$client.prepare('SELECT COUNT(*) AS c FROM member').get() as { c: number };
    expect(members.c).toBe(2);
    await h.close();
  });
});

describe('изоляция по JWT', () => {
  let h: Harness;
  let t: { a: string; b: string };

  beforeAll(async () => {
    h = await makeHarness();
    t = await bootstrapTwoParents(h);
  });
  afterAll(async () => {
    await h.close();
  });

  it('запрос без токена и со случайным токеном отклоняются', async () => {
    const noToken = await h.app.inject({ method: 'GET', url: '/v1/me' });
    expect(noToken.statusCode).toBe(401);

    const garbage = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth('a.b.c') });
    expect(garbage.statusCode).toBe(401);
    expect(errCode(garbage)).toBe('token_invalid');

    const forged = await h.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: auth('eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJ4IiwiZmFtaWx5X2lkIjoiMSJ9.'),
    });
    expect(forged.statusCode).toBe(401);
  });

  it('оба родителя видят одну семью и разных участников', async () => {
    const a = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(t.a) })).json() as { familyId: string; displayName: string };
    const b = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(t.b) })).json() as { familyId: string; displayName: string };
    expect(a.familyId).toBe(b.familyId);
    expect(a.displayName).toBe('Мама');
    expect(b.displayName).toBe('Папа');
  });

  it('отозванное устройство теряет доступ', async () => {
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(t.b) })).json() as { deviceId: string };
    h.db.$client.prepare('UPDATE device SET revoked_at = ? WHERE id = ?').run(Date.now(), me.deviceId);

    const res = await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(t.b) });
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe('device_revoked');
  });
});

describe('CORS и границы запроса', () => {
  it('чужой Origin отклоняется, разрешённый — проходит', async () => {
    const h = await makeHarness();
    const bad = await h.app.inject({
      method: 'OPTIONS',
      url: '/v1/sync/push',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(bad.statusCode).toBe(403);

    const good = await h.app.inject({
      method: 'OPTIONS',
      url: '/v1/sync/push',
      headers: { origin: 'https://pwa.example.test', 'access-control-request-method': 'POST' },
    });
    expect(good.statusCode).toBe(204);
    expect(good.headers['access-control-allow-origin']).toBe('https://pwa.example.test');
    await h.close();
  });

  it('слишком большое тело отклоняется', async () => {
    const h = await makeHarness({ REZHIM_MAX_BODY_BYTES: '2048' });
    const res = await h.app.inject({ method: 'POST', url: '/v1/join', payload: { code: '123456', displayName: 'x'.repeat(5000) } });
    expect(res.statusCode).toBe(413);
    await h.close();
  });

  it('битый JSON — понятная ошибка, а не 500', async () => {
    const h = await makeHarness();
    const res = await h.app.inject({ method: 'POST', url: '/v1/join', payload: '{not json', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe('body_invalid_json');
    await h.close();
  });
});
