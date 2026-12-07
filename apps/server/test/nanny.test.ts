import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, bootstrapTwoParents, makeHarness, type Harness } from './helpers.js';

type Poll = { seq: number; messages: { seq: number; from: string; fromRole: string; type: string; data: unknown }[]; peers: { deviceId: string; role: string; label: string }[] };

describe('видеоняня: сигналинг и тревога', () => {
  let h: Harness;
  let camera: string;
  let parent: string;
  let cameraId: string;
  let parentId: string;

  beforeEach(async () => {
    h = await makeHarness({ REZHIM_NANNY_POLL_MS: '200', REZHIM_TURN_URLS: 'turn:turn.example.test:3478', REZHIM_TURN_USERNAME: 'u', REZHIM_TURN_CREDENTIAL: 'secret-pass' });
    const t = await bootstrapTwoParents(h);
    camera = t.a;
    parent = t.b;
    cameraId = ((await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(camera) })).json() as { deviceId: string }).deviceId;
    parentId = ((await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(parent) })).json() as { deviceId: string }).deviceId;
  });
  afterEach(async () => h.close());

  const poll = async (token: string, role: string, after: number) => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/nanny/poll', headers: auth(token), payload: { role, after } });
    expect(res.statusCode).toBe(200);
    return res.json() as Poll;
  };
  const signal = (token: string, payload: Record<string, unknown>) =>
    h.app.inject({ method: 'POST', url: '/v1/nanny/signal', headers: auth(token), payload });

  it('ICE-серверы: STUN по умолчанию и TURN из окружения', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/nanny/config', headers: auth(parent), payload: {} });
    const body = res.json() as { iceServers: { urls: string[]; username?: string }[] };
    expect(body.iceServers[0]!.urls[0]).toMatch(/^stun:/);
    expect(body.iceServers[1]).toMatchObject({ urls: ['turn:turn.example.test:3478'], username: 'u' });
  });

  it('обмен hello → offer → answer → ice, присутствие и адресность', async () => {
    const c0 = await poll(camera, 'camera', -1);
    const p0 = await poll(parent, 'parent', -1);
    expect(p0.peers).toEqual([expect.objectContaining({ deviceId: cameraId, role: 'camera', label: 'Телефон мамы' })]);

    expect((await signal(parent, { role: 'parent', type: 'hello' })).statusCode).toBe(200);
    const c1 = await poll(camera, 'camera', c0.seq);
    expect(c1.messages).toEqual([expect.objectContaining({ from: parentId, fromRole: 'parent', type: 'hello' })]);

    await signal(camera, { role: 'camera', to: parentId, type: 'offer', data: { sdp: 'v=0 offer', type: 'offer' } });
    const p1 = await poll(parent, 'parent', p0.seq);
    expect(p1.messages[0]).toMatchObject({ type: 'offer', data: { sdp: 'v=0 offer' } });

    // Ожидающий poll просыпается, как только приходит сообщение.
    const waiting = poll(camera, 'camera', c1.seq);
    await signal(parent, { role: 'parent', to: cameraId, type: 'answer', data: { sdp: 'v=0 answer', type: 'answer' } });
    const c2 = await waiting;
    expect(c2.messages.map((m) => m.type)).toEqual(['answer']);

    // Свои сообщения не возвращаются отправителю; пустой poll ждёт и отдаёт тот же seq.
    const p2 = await poll(parent, 'parent', p1.seq);
    expect(p2.messages).toEqual([]);
    expect(p2.seq).toBe(p1.seq);

    await signal(parent, { role: 'parent', type: 'bye' });
    const c3 = await poll(camera, 'camera', c2.seq);
    expect(c3.messages.map((m) => m.type)).toEqual(['bye']);
    expect(c3.peers).toEqual([]);
  });

  it('сообщение ушедшему телефону — понятная ошибка; мусор отклоняется', async () => {
    await poll(camera, 'camera', -1);
    const gone = await signal(camera, { role: 'camera', to: '00000000-0000-4000-8000-000000000000', type: 'offer', data: {} });
    expect(gone.statusCode).toBe(400);
    expect((gone.json() as { error: { code: string } }).error.code).toBe('nanny_peer_gone');
    const bad = await signal(camera, { role: 'camera', type: 'alert' });
    expect(bad.statusCode).toBe(400);
    const huge = await signal(camera, { role: 'camera', type: 'state', data: 'x'.repeat(70_000) });
    expect(huge.statusCode).toBe(400);
  });

  it('тревога о плаче: push второму родителю (не камере), с ограничением частоты', async () => {
    for (const [token, endpoint] of [
      [parent, 'https://fcm.googleapis.com/fcm/send/parent-device-0001'],
      [camera, 'https://fcm.googleapis.com/fcm/send/camera-device-0002'],
    ] as const) {
      const res = await h.app.inject({
        method: 'PUT',
        url: '/v1/push/subscription',
        headers: auth(token),
        payload: { endpoint, keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } },
      });
      expect(res.statusCode).toBe(200);
    }
    const p0 = await poll(parent, 'parent', -1);

    const alert = await h.app.inject({ method: 'POST', url: '/v1/nanny/alert', headers: auth(camera), payload: { kind: 'cry', level: 24 } });
    expect(alert.json()).toMatchObject({ delivered: 1, subscribers: 1, throttled: false });
    expect(h.sender.calls).toHaveLength(1);
    expect(h.sender.calls[0]).toMatchObject({ endpoint: expect.stringContaining('parent-device'), title: 'Малыш плачет', key: 'nanny-alert', url: '/?nanny=watch' });

    const p1 = await poll(parent, 'parent', p0.seq);
    expect(p1.messages[0]).toMatchObject({ type: 'alert', data: { kind: 'cry', level: 24 } });

    const again = await h.app.inject({ method: 'POST', url: '/v1/nanny/alert', headers: auth(camera), payload: { kind: 'cry' } });
    expect(again.json()).toMatchObject({ throttled: true, delivered: 0 });
    expect(h.sender.calls).toHaveLength(1);
  });
});
