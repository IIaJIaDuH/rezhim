import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, bootstrapTwoParents, makeHarness, type Harness } from './helpers.js';
import { parseWhen } from '../src/agent/time.js';
import { isAllowedRedirect } from '../src/agent/oauth.js';
import { normalizeConnectCode } from '../src/agent/grants.js';

const PUBLIC = 'https://rezhim.example.test/api';
const REDIRECT = 'https://muse.example.test/oauth/callback';

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

const form = (data: Record<string, string>) => ({
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  payload: new URLSearchParams(data).toString(),
});

function settings(birthAt: string) {
  return {
    name: 'Мира',
    birthAt,
    edd: null,
    sex: 'f',
    softMode: false,
    gestationWeeks: 40,
    manualWindowMin: null,
    regressionEnabled: true,
    riseTime: '07:00',
    bedtime: '20:00',
    theme: 'auto',
    quietStart: '22:00',
    quietEnd: '07:00',
    notifications: { early: true, settle: true, late: true, wake: false },
  };
}

type Rpc = { result?: Record<string, unknown> & { content?: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> }; error?: { code: number } };

describe('ИИ-агент: OAuth + MCP', () => {
  let h: Harness;
  let tokens: { a: string; b: string };

  beforeEach(async () => {
    h = await makeHarness({ REZHIM_PUBLIC_URL: PUBLIC });
    tokens = await bootstrapTwoParents(h);
    const birth = new Date(h.now() - 120 * 86_400_000).toISOString().slice(0, 10);
    const res = await h.app.inject({ method: 'PATCH', url: '/v1/settings', headers: auth(tokens.a), payload: settings(birth) });
    expect(res.statusCode).toBe(200);
  });
  afterEach(async () => h.close());

  async function connect(name = 'Meta Muse') {
    const reg = await h.app.inject({ method: 'POST', url: '/v1/oauth/register', payload: { client_name: name, redirect_uris: [REDIRECT] } });
    expect(reg.statusCode).toBe(201);
    const clientId = (reg.json() as { client_id: string }).client_id;

    const codeRes = await h.app.inject({ method: 'POST', url: '/v1/agent/connect-code', headers: auth(tokens.a) });
    expect(codeRes.statusCode).toBe(201);
    const { code: connectCode, mcpUrl } = codeRes.json() as { code: string; mcpUrl: string };
    expect(mcpUrl).toBe(`${PUBLIC}/mcp`);
    expect(connectCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const { verifier, challenge } = pkce();
    const query = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: `${PUBLIC}/mcp`,
    };
    const page = await h.app.inject({ method: 'GET', url: `/v1/oauth/authorize?${new URLSearchParams(query)}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(name);
    expect(page.body).not.toContain('<script');

    const done = await h.app.inject({ method: 'POST', url: '/v1/oauth/authorize', ...form({ ...query, connect_code: connectCode.toLowerCase(), decision: 'allow' }) });
    expect(done.statusCode).toBe(200);
    const redirect = /url=([^"]+)"/.exec(done.body)?.[1]?.replaceAll('&amp;', '&');
    expect(redirect).toBeDefined();
    const back = new URL(redirect!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('xyz');
    expect(back.searchParams.get('iss')).toBe(PUBLIC);
    const authCode = back.searchParams.get('code')!;

    const tok = await h.app.inject({
      method: 'POST',
      url: '/v1/oauth/token',
      ...form({ grant_type: 'authorization_code', code: authCode, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }),
    });
    expect(tok.statusCode).toBe(200);
    const t = tok.json() as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
    expect(t.token_type).toBe('Bearer');
    return { ...t, clientId, authCode, verifier, connectCode };
  }

  let rpcId = 0;
  async function rpc(token: string, method: string, params: Record<string, unknown> = {}): Promise<Rpc> {
    const res = await h.app.inject({ method: 'POST', url: '/v1/mcp', headers: auth(token), payload: { jsonrpc: '2.0', id: ++rpcId, method, params } });
    expect(res.statusCode).toBe(200);
    return res.json() as Rpc;
  }
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).result!;
  const text = (r: Rpc['result']) => r!.content!.map((c) => c.text).join('\n');

  it('без токена MCP отвечает 401 с адресом метаданных; метаданные OAuth на месте', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toContain(`resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`);

    const prm = await h.app.inject({ method: 'GET', url: '/v1/.well-known/oauth-protected-resource/mcp' });
    expect(prm.json()).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });

    for (const url of ['/v1/.well-known/oauth-authorization-server', '/v1/.well-known/oauth-authorization-server/api', '/v1/.well-known/openid-configuration']) {
      const as = await h.app.inject({ method: 'GET', url });
      expect(as.json()).toMatchObject({
        issuer: PUBLIC,
        authorization_endpoint: `${PUBLIC}/oauth/authorize`,
        token_endpoint: `${PUBLIC}/oauth/token`,
        registration_endpoint: `${PUBLIC}/oauth/register`,
        code_challenge_methods_supported: ['S256'],
      });
    }
  });

  it('полный путь: подключение, статус, запись сна голосом, видно второму родителю', async () => {
    const { access_token } = await connect();

    const init = await rpc(access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'muse', version: '1' } });
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'rezhim' } });
    expect(String(init.result!.instructions)).toContain('педиатр');

    const note = await h.app.inject({ method: 'POST', url: '/v1/mcp', headers: auth(access_token), payload: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    expect(note.statusCode).toBe(202);

    const list = await rpc(access_token, 'tools/list');
    const names = (list.result!.tools as { name: string; inputSchema: { type: string } }[]).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['get_status', 'get_day_plan', 'get_statistics', 'start_sleep', 'end_sleep', 'log_feed', 'log_diaper', 'delete_entry']));
    for (const t of list.result!.tools as { inputSchema: { type: string } }[]) expect(t.inputSchema.type).toBe('object');

    const awake = await call(access_token, 'get_status');
    expect(awake.isError).toBeUndefined();
    expect(text(awake)).toContain('Мира');

    const started = await call(access_token, 'start_sleep', { minutesAgo: 30 });
    expect(started.isError).toBeUndefined();
    expect(text(started)).toContain('заснул');
    const sleepId = started.structuredContent!.id as string;

    const again = await call(access_token, 'start_sleep');
    expect(again.isError).toBe(true);
    expect(text(again)).toContain('уже идёт');

    const asleep = await call(access_token, 'get_status');
    expect(asleep.structuredContent!.state).toBe('asleep');
    expect(text(asleep)).toMatch(/спит с \d\d:\d\d \(30 мин/);

    const ended = await call(access_token, 'end_sleep');
    expect(ended.structuredContent).toMatchObject({ id: sleepId, minutes: 30 });

    const feed = await call(access_token, 'log_feed', { kind: 'bottle', amountMl: 120, minutesAgo: 5 });
    expect(text(feed)).toContain('120 мл');
    const diaper = await call(access_token, 'log_diaper', { kind: 'wet' });
    expect(diaper.isError).toBeUndefined();

    const journal = await call(access_token, 'get_journal', { hours: 2 });
    expect((journal.structuredContent!.entries as unknown[]).length).toBe(3);

    // Второй родитель видит запись агента, подписанную мамой (от её имени подключён агент).
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers: auth(tokens.a) })).json() as { memberId: string };
    const pull = await h.app.inject({ method: 'POST', url: '/v1/sync/pull', headers: auth(tokens.b), payload: { cursor: 0 } });
    type Payload = { id: string; byMember: string; data: { endAt: string | null } };
    const changes = (pull.json() as { changes: { payload: Payload }[] }).changes;
    const sleep = changes.map((c) => c.payload).filter((p) => p.id === sleepId).at(-1)!;
    expect(sleep.byMember).toBe(me.memberId);
    expect(sleep.data.endAt).not.toBeNull();

    const removed = await call(access_token, 'delete_entry', { id: diaper.structuredContent!.id as string });
    expect(removed.structuredContent).toMatchObject({ deleted: true });
    const after = await call(access_token, 'get_journal', { hours: 2 });
    expect((after.structuredContent!.entries as unknown[]).length).toBe(2);

    const stats = await call(access_token, 'get_statistics', { days: 7 });
    expect(stats.isError).toBeUndefined();
    expect(text(stats)).toContain('Норма');

    const plan = await call(access_token, 'get_day_plan');
    expect(plan.isError).toBeUndefined();
    expect((plan.structuredContent!.blocks as unknown[]).length).toBeGreaterThan(0);

    const prompt = await rpc(access_token, 'prompts/get', { name: 'sleep_advice', arguments: { question: 'Почему мало спит днём?' } });
    expect(JSON.stringify(prompt.result)).toContain('Почему мало спит днём?');

    const unknown = await rpc(access_token, 'nope/method');
    expect(unknown.error?.code).toBe(-32601);
  });

  it('агент виден в устройствах, отзыв гасит и токен доступа, и refresh', async () => {
    const t = await connect();
    const devices = (await h.app.inject({ method: 'GET', url: '/v1/devices', headers: auth(tokens.b) })).json() as {
      devices: { id: string; kind: string; label: string }[];
    };
    const agent = devices.devices.find((d) => d.kind === 'agent')!;
    expect(agent.label).toBe('Meta Muse');

    const info = (await h.app.inject({ method: 'GET', url: '/v1/agent/info', headers: auth(tokens.a) })).json() as { agents: unknown[]; mcpUrl: string };
    expect(info.agents).toHaveLength(1);
    expect(info.mcpUrl).toBe(`${PUBLIC}/mcp`);

    // Refresh работает и ротирует токен.
    const r1 = await h.app.inject({ method: 'POST', url: '/v1/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId }) });
    expect(r1.statusCode).toBe(200);
    const reused = await h.app.inject({ method: 'POST', url: '/v1/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: t.refresh_token }) });
    expect(reused.statusCode).toBe(400);
    const next = (r1.json() as { refresh_token: string; access_token: string }).refresh_token;

    const del = await h.app.inject({ method: 'DELETE', url: `/v1/devices/${agent.id}`, headers: auth(tokens.b) });
    expect(del.json()).toMatchObject({ revoked: true });

    const mcp = await h.app.inject({ method: 'POST', url: '/v1/mcp', headers: auth(t.access_token), payload: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    expect(mcp.statusCode).toBe(401);
    expect(mcp.headers['www-authenticate']).toContain('invalid_token');
    const r2 = await h.app.inject({ method: 'POST', url: '/v1/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: next }) });
    expect(r2.statusCode).toBe(400);
  });

  it('PKCE, одноразовые коды и проверки redirect', async () => {
    const t = await connect();
    // Повтор того же кода авторизации.
    const replay = await h.app.inject({
      method: 'POST',
      url: '/v1/oauth/token',
      ...form({ grant_type: 'authorization_code', code: t.authCode, code_verifier: t.verifier, client_id: t.clientId }),
    });
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toMatchObject({ error: 'invalid_grant' });

    // Код подключения одноразовый.
    const reg = (await h.app.inject({ method: 'POST', url: '/v1/oauth/register', payload: { redirect_uris: [REDIRECT] } })).json() as { client_id: string };
    const { challenge } = pkce();
    const q = { response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' };
    const reuse = await h.app.inject({ method: 'POST', url: '/v1/oauth/authorize', ...form({ ...q, connect_code: t.connectCode }) });
    expect(reuse.statusCode).toBe(400);
    expect(reuse.body).toContain('Код не подошёл');

    // Чужой redirect_uri — страница ошибки, без редиректа.
    const evil = await h.app.inject({ method: 'GET', url: `/v1/oauth/authorize?${new URLSearchParams({ ...q, redirect_uri: 'https://evil.example/cb' })}` });
    expect(evil.statusCode).toBe(400);
    expect(evil.headers.location).toBeUndefined();

    // Без PKCE — redirect с ошибкой.
    const noPkce = await h.app.inject({ method: 'GET', url: `/v1/oauth/authorize?${new URLSearchParams({ ...q, code_challenge_method: 'plain' })}` });
    expect(noPkce.statusCode).toBe(302);
    expect(noPkce.headers.location).toContain('error=invalid_request');

    // Неверный verifier.
    const code = (await h.app.inject({ method: 'POST', url: '/v1/agent/connect-code', headers: auth(tokens.a) })).json() as { code: string };
    const ok = await h.app.inject({ method: 'POST', url: '/v1/oauth/authorize', ...form({ ...q, connect_code: code.code }) });
    const authCode = new URL(/url=([^"]+)"/.exec(ok.body)![1]!.replaceAll('&amp;', '&')).searchParams.get('code')!;
    const bad = await h.app.inject({
      method: 'POST',
      url: '/v1/oauth/token',
      ...form({ grant_type: 'authorization_code', code: authCode, code_verifier: pkce().verifier, client_id: reg.client_id }),
    });
    expect(bad.json()).toMatchObject({ error: 'invalid_grant' });

    const js = await h.app.inject({ method: 'POST', url: '/v1/oauth/register', payload: { redirect_uris: ['javascript:alert(1)'] } });
    expect(js.statusCode).toBe(400);
  });

  it('агент не может выдавать коды; ключ API и REST для агентов без MCP', async () => {
    const t = await connect();
    const denied = await h.app.inject({ method: 'POST', url: '/v1/agent/connect-code', headers: auth(t.access_token) });
    expect(denied.statusCode).toBe(403);

    const code = (await h.app.inject({ method: 'POST', url: '/v1/agent/connect-code', headers: auth(tokens.b) })).json() as { code: string };
    const key = await h.app.inject({ method: 'POST', url: '/v1/agent/token', payload: { code: code.code, label: 'Мой бот' } });
    expect(key.statusCode).toBe(201);
    const apiKey = (key.json() as { token: string }).token;

    const tools = await h.app.inject({ method: 'GET', url: '/v1/agent/tools', headers: auth(apiKey) });
    expect((tools.json() as { tools: unknown[] }).tools.length).toBeGreaterThan(5);
    const status = await h.app.inject({ method: 'POST', url: '/v1/agent/tools/get_status', headers: auth(apiKey), payload: {} });
    expect(status.statusCode).toBe(200);
    expect((status.json() as { ok: boolean; text: string }).text).toContain('Мира');
    const wrong = await h.app.inject({ method: 'POST', url: '/v1/agent/tools/log_feed', headers: auth(apiKey), payload: { kind: 'pizza' } });
    expect(wrong.statusCode).toBe(422);
  });

  it('агенты не считаются за «последнее устройство» семьи', async () => {
    await connect();
    const devices = (await h.app.inject({ method: 'GET', url: '/v1/devices', headers: auth(tokens.a) })).json() as {
      devices: { id: string; kind: string; isSelf: boolean }[];
    };
    const papa = devices.devices.find((d) => d.kind === 'app' && !d.isSelf)!;
    expect((await h.app.inject({ method: 'DELETE', url: `/v1/devices/${papa.id}`, headers: auth(tokens.a) })).statusCode).toBe(200);
    const self = devices.devices.find((d) => d.isSelf)!;
    const last = await h.app.inject({ method: 'DELETE', url: `/v1/devices/${self.id}`, headers: auth(tokens.a) });
    expect(last.statusCode).toBe(403);
  });
});

describe('MCP выключен без REZHIM_PUBLIC_URL', () => {
  it('метаданные OAuth недоступны, статус честно говорит mcpEnabled=false', async () => {
    const h = await makeHarness();
    try {
      expect((await h.app.inject({ method: 'GET', url: '/v1/.well-known/oauth-authorization-server' })).statusCode).toBe(404);
      expect((await h.app.inject({ method: 'GET', url: '/v1/status' })).json()).toMatchObject({ mcpEnabled: false });
    } finally {
      await h.close();
    }
  });
});

describe('разбор времени и кодов', () => {
  const now = new Date(2026, 11, 7, 15, 0, 0).getTime();

  it('«ЧЧ:ММ» — сегодня, а ещё не наступившее — вчера', () => {
    expect(new Date(parseWhen('14:30', undefined, now) as number).getDate()).toBe(7);
    const late = new Date(parseWhen('23:10', undefined, now) as number);
    expect(late.getDate()).toBe(6);
    expect(late.getHours()).toBe(23);
  });

  it('minutesAgo, ISO с зоной и без, мусор', () => {
    expect(parseWhen(undefined, 20, now)).toBe(now - 20 * 60_000);
    expect(parseWhen(undefined, undefined, now)).toBe(now);
    expect(parseWhen('2026-12-07T10:00:00Z', undefined, now)).toBe(Date.parse('2026-12-07T10:00:00Z'));
    expect(parseWhen('2026-12-07 10:00', undefined, now)).toBe(new Date(2026, 11, 7, 10, 0).getTime());
    expect(typeof parseWhen('вчера вечером', undefined, now)).toBe('string');
    expect(typeof parseWhen('10:00', 5, now)).toBe('string');
  });

  it('redirect_uri и код подключения', () => {
    expect(isAllowedRedirect('https://muse.example/cb')).toBe(true);
    expect(isAllowedRedirect('http://127.0.0.1:3000/cb')).toBe(true);
    expect(isAllowedRedirect('com.meta.muse:/oauth')).toBe(true);
    expect(isAllowedRedirect('http://example.com/cb')).toBe(false);
    expect(isAllowedRedirect('javascript:alert(1)')).toBe(false);
    expect(isAllowedRedirect('https://x.example/cb#frag')).toBe(false);
    expect(normalizeConnectCode('abcd 2345')).toBe('ABCD-2345');
    expect(normalizeConnectCode('ABCD-1234')).toBeNull();
    expect(normalizeConnectCode(42)).toBeNull();
  });
});
