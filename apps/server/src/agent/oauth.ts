import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { consume, randomToken } from '../auth.js';
import type { RouteContext } from '../http/context.js';
import { base64urlSha256, createAgentDevice, issueGrant, normalizeConnectCode, redeemConnectCode, sha256, signAgentToken, tokenResponse } from './grants.js';
import { consentPage, donePage, errorPage } from './pages.js';

/**
 * OAuth 2.1 для MCP-клиентов (Meta Muse и любых других): метаданные (RFC 9728,
 * RFC 8414), динамическая регистрация (RFC 7591), authorization code + PKCE S256,
 * refresh с ротацией. Согласие — код подключения из приложения «Режим».
 *
 * Все пути живут под /v1 (nginx публикует их как /api/…): публичный адрес
 * `${REZHIM_PUBLIC_URL}/oauth/token` = внутренний `/v1/oauth/token`.
 */

const REDIRECT_MAX = 512;
const CODE_TTL_MS = 2 * 60_000;

/** https, loopback по http (нативные клиенты) или собственная схема приложения. */
export function isAllowedRedirect(uri: string): boolean {
  if (uri.length > REDIRECT_MAX) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (['javascript:', 'data:', 'file:', 'blob:', 'about:', 'vbscript:', 'ftp:', 'ws:', 'wss:'].includes(url.protocol)) return false;
  // Собственная схема (com.example.app:/callback): только буквы, цифры, «.+-».
  return /^[a-z][a-z0-9.+-]*:$/i.test(url.protocol);
}

const registerBody = z
  .object({
    client_name: z.string().trim().max(80).optional(),
    redirect_uris: z.array(z.string()).min(1).max(10),
    grant_types: z.array(z.string()).optional(),
    response_types: z.array(z.string()).optional(),
    token_endpoint_auth_method: z.string().optional(),
  })
  .passthrough();

const authorizeQuery = z.object({
  response_type: z.string().optional(),
  client_id: z.string().max(64).optional(),
  redirect_uri: z.string().max(REDIRECT_MAX).optional(),
  code_challenge: z.string().max(128).optional(),
  code_challenge_method: z.string().max(10).optional(),
  state: z.string().max(1024).optional(),
  scope: z.string().max(200).optional(),
  resource: z.string().max(REDIRECT_MAX).optional(),
});

type ClientRow = { id: string; name: string; redirect_uris: string };

function oauthError(reply: FastifyReply, status: number, error: string, description: string) {
  return reply.status(status).header('cache-control', 'no-store').send({ error, error_description: description });
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

export function registerOAuthRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { client, config, db, now } = ctx;
  const issuer = config.publicUrl;
  const pub = (path: string) => `${issuer}${path}`;

  const requireIssuer = (reply: FastifyReply) => {
    if (issuer) return true;
    void oauthError(reply, 404, 'temporarily_unavailable', 'Подключение ИИ-агентов выключено: на сервере не задан REZHIM_PUBLIC_URL');
    return false;
  };

  const authServerMetadata = () => ({
    issuer,
    authorization_endpoint: pub('/oauth/authorize'),
    token_endpoint: pub('/oauth/token'),
    registration_endpoint: pub('/oauth/register'),
    revocation_endpoint: pub('/oauth/revoke'),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['rezhim'],
    service_documentation: pub('/agent/help'),
  });

  const resourceMetadata = () => ({
    resource: pub('/mcp'),
    authorization_servers: [issuer],
    scopes_supported: ['rezhim'],
    bearer_methods_supported: ['header'],
    resource_name: 'Режим — сон малыша',
  });

  // Метаданные отдаются и по «плоскому» пути, и с суффиксом пути ресурса/issuer:
  // клиенты разных версий MCP ищут их по-разному.
  for (const path of ['/v1/.well-known/oauth-protected-resource', '/v1/.well-known/oauth-protected-resource/*']) {
    app.get(path, async (_req, reply) => (requireIssuer(reply) ? reply.header('cache-control', 'no-store').send(resourceMetadata()) : reply));
  }
  for (const path of [
    '/v1/.well-known/oauth-authorization-server',
    '/v1/.well-known/oauth-authorization-server/*',
    '/v1/.well-known/openid-configuration',
    '/v1/.well-known/openid-configuration/*',
  ]) {
    app.get(path, async (_req, reply) => (requireIssuer(reply) ? reply.header('cache-control', 'no-store').send(authServerMetadata()) : reply));
  }

  /* ------------------------------------------ динамическая регистрация */

  app.post('/v1/oauth/register', async (req, reply) => {
    if (!requireIssuer(reply)) return reply;
    const bucket = consume(client, `oauth:register:${ctx.ipOf(req)}`, { windowMs: 60 * 60_000, max: 20, maxLockMs: 60 * 60_000 });
    if (!bucket.ok) return oauthError(reply.header('retry-after', String(bucket.retryAfterSec)), 429, 'slow_down', 'Слишком много регистраций');

    const parsed = registerBody.safeParse(req.body ?? {});
    if (!parsed.success) return oauthError(reply, 400, 'invalid_client_metadata', 'Некорректные метаданные клиента');
    const body = parsed.data;
    const bad = body.redirect_uris.find((u) => !isAllowedRedirect(u));
    if (bad !== undefined) return oauthError(reply, 400, 'invalid_redirect_uri', `Недопустимый redirect_uri: ${bad.slice(0, 100)}`);
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
      // Публичный клиент: секреты клиента не выдаём и не храним — защита за PKCE.
      app.log.info({ method: body.token_endpoint_auth_method }, 'oauth: клиент просил аутентификацию, выдаём public client');
    }

    const id = `rz_${randomToken(18)}`;
    const name = body.client_name || 'ИИ-агент';
    const ts = now();
    client.transaction(() => {
      client.prepare('INSERT INTO oauth_client (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run(id, name, JSON.stringify(body.redirect_uris), ts);
      // Брошенные регистрации не копятся: держим не больше 100 клиентов.
      client
        .prepare(
          `DELETE FROM oauth_client WHERE id IN (
             SELECT id FROM oauth_client WHERE id NOT IN (SELECT DISTINCT client_id FROM oauth_grant)
             ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT -1 OFFSET 100)`,
        )
        .run();
    })();

    return reply.status(201).header('cache-control', 'no-store').send({
      client_id: id,
      client_id_issued_at: Math.floor(ts / 1000),
      client_name: name,
      redirect_uris: body.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  /* ------------------------------------------------------ согласие */

  /** Проверка запроса авторизации. Ошибки клиента/redirect — страница, остальное — redirect с error. */
  function checkAuthorize(raw: unknown):
    | { ok: true; client: ClientRow; q: z.infer<typeof authorizeQuery> & { client_id: string; redirect_uri: string; code_challenge: string } }
    | { ok: false; page: string }
    | { ok: false; redirect: string } {
    const q = authorizeQuery.safeParse(raw ?? {});
    if (!q.success || !q.data.client_id) return { ok: false, page: errorPage('Некорректная ссылка подключения: нет client_id.') };
    const row = client.prepare('SELECT id, name, redirect_uris FROM oauth_client WHERE id = ?').get(q.data.client_id) as ClientRow | undefined;
    if (!row) return { ok: false, page: errorPage('Этот агент не зарегистрирован на сервере «Режима». Начните подключение в агенте заново.') };
    const uris = JSON.parse(row.redirect_uris) as string[];
    const redirect = q.data.redirect_uri ?? (uris.length === 1 ? uris[0] : undefined);
    if (!redirect || !uris.includes(redirect)) return { ok: false, page: errorPage('Адрес возврата не совпадает с зарегистрированным у агента.') };
    const fail = (error: string, description: string) => ({
      ok: false as const,
      redirect: withParams(redirect, { error, error_description: description, state: q.data.state, iss: issuer }),
    });
    if (q.data.response_type !== 'code') return fail('unsupported_response_type', 'Поддерживается только response_type=code');
    if (!q.data.code_challenge || q.data.code_challenge_method !== 'S256') return fail('invalid_request', 'Нужен PKCE: code_challenge и code_challenge_method=S256');
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(q.data.code_challenge)) return fail('invalid_request', 'Некорректный code_challenge');
    return { ok: true, client: row, q: { ...q.data, client_id: row.id, redirect_uri: redirect, code_challenge: q.data.code_challenge } };
  }

  const html = (reply: FastifyReply, status: number, body: string) =>
    reply
      .status(status)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-frame-options', 'DENY')
      .header('referrer-policy', 'no-referrer')
      .send(body);

  app.get('/v1/oauth/authorize', async (req, reply) => {
    if (!issuer) return html(reply, 404, errorPage('Подключение ИИ-агентов на этом сервере выключено.'));
    const check = checkAuthorize(req.query);
    if (!check.ok) return 'page' in check ? html(reply, 400, check.page) : reply.redirect(check.redirect, 302);
    return html(reply, 200, consentPage({ clientName: check.client.name, action: pub('/oauth/authorize'), hidden: check.q }));
  });

  app.post('/v1/oauth/authorize', async (req, reply) => {
    if (!issuer) return html(reply, 404, errorPage('Подключение ИИ-агентов на этом сервере выключено.'));
    const body = (req.body ?? {}) as Record<string, unknown>;
    const check = checkAuthorize(body);
    if (!check.ok) return 'page' in check ? html(reply, 400, check.page) : html(reply, 200, donePage(check.redirect, false));
    const retry = (message: string, status = 400) =>
      html(reply, status, consentPage({ clientName: check.client.name, action: pub('/oauth/authorize'), hidden: check.q, error: message }));

    if (body.decision === 'deny') {
      return html(reply, 200, donePage(withParams(check.q.redirect_uri, { error: 'access_denied', state: check.q.state, iss: issuer }), false));
    }

    const ipBucket = consume(client, `oauth:connect:ip:${ctx.ipOf(req)}`, { windowMs: 15 * 60_000, max: 10, maxLockMs: 60 * 60_000 });
    if (!ipBucket.ok) return retry(`Слишком много попыток. Повторите через ${Math.ceil(ipBucket.retryAfterSec / 60)} мин.`, 429);
    // Общий бакет: перебор кода с разных адресов тоже упирается в предел.
    const globalBucket = consume(client, 'oauth:connect:all', { windowMs: 15 * 60_000, max: 60, maxLockMs: 30 * 60_000 });
    if (!globalBucket.ok) return retry('Сервер временно не принимает коды подключения. Попробуйте позже.', 429);

    const code = normalizeConnectCode(body.connect_code);
    if (!code) return retry('Код подключения — 8 символов, например ABCD-2345.');
    const who = redeemConnectCode(client, code, now());
    if (!who) return retry('Код не подошёл: он неверный, истёк или уже использован. Получите новый в приложении.');

    const authCode = randomToken(32);
    client
      .prepare(
        `INSERT INTO oauth_code (hash, kind, family_id, member_id, client_id, redirect_uri, code_challenge, scope, created_at, expires_at)
         VALUES (?, 'authorization', ?, ?, ?, ?, ?, 'rezhim', ?, ?)`,
      )
      .run(sha256(authCode), who.familyId, who.memberId, check.q.client_id, check.q.redirect_uri, check.q.code_challenge, now(), now() + CODE_TTL_MS);

    // Не 302: форма под CSP form-action 'self' не может уйти редиректом на чужой адрес.
    return html(reply, 200, donePage(withParams(check.q.redirect_uri, { code: authCode, state: check.q.state, iss: issuer }), true));
  });

  /* --------------------------------------------------------- токены */

  app.post('/v1/oauth/token', async (req, reply) => {
    if (!requireIssuer(reply)) return reply;
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const bucket = consume(client, `oauth:token:${ctx.ipOf(req)}`, { windowMs: 15 * 60_000, max: 60, maxLockMs: 30 * 60_000 });
    if (!bucket.ok) return oauthError(reply.header('retry-after', String(bucket.retryAfterSec)), 429, 'slow_down', 'Слишком много запросов');

    if (body.grant_type === 'authorization_code') {
      const { code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri } = body;
      if (!code || !verifier || !clientId) return oauthError(reply, 400, 'invalid_request', 'Нужны code, code_verifier и client_id');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError(reply, 400, 'invalid_grant', 'Некорректный code_verifier');

      const row = client
        .prepare("SELECT * FROM oauth_code WHERE hash = ? AND kind = 'authorization'")
        .get(sha256(code)) as
        | { family_id: string; member_id: string; client_id: string; redirect_uri: string; code_challenge: string; expires_at: number; used_at: number | null }
        | undefined;
      if (!row || row.client_id !== clientId) return oauthError(reply, 400, 'invalid_grant', 'Код авторизации не найден');
      if (row.used_at !== null) return oauthError(reply, 400, 'invalid_grant', 'Код авторизации уже использован');
      if (row.expires_at < now()) return oauthError(reply, 400, 'invalid_grant', 'Код авторизации истёк');
      if (redirectUri !== undefined && redirectUri !== row.redirect_uri) return oauthError(reply, 400, 'invalid_grant', 'redirect_uri не совпадает');
      if (base64urlSha256(verifier) !== row.code_challenge) return oauthError(reply, 400, 'invalid_grant', 'PKCE: code_verifier не подходит');

      const used = client.prepare('UPDATE oauth_code SET used_at = ? WHERE hash = ? AND used_at IS NULL').run(now(), sha256(code));
      if (used.changes === 0) return oauthError(reply, 400, 'invalid_grant', 'Код авторизации уже использован');

      const clientRow = client.prepare('SELECT name FROM oauth_client WHERE id = ?').get(clientId) as { name: string } | undefined;
      const deviceId = createAgentDevice(client, { memberId: row.member_id, label: clientRow?.name ?? 'ИИ-агент', now: now() });
      client.prepare('UPDATE oauth_client SET last_used_at = ? WHERE id = ?').run(now(), clientId);
      const tokens = await issueGrant(db, config, { familyId: row.family_id, memberId: row.member_id, deviceId, clientId, now: now() });
      return reply.header('cache-control', 'no-store').send(tokens);
    }

    if (body.grant_type === 'refresh_token') {
      const { refresh_token: refresh, client_id: clientId } = body;
      if (!refresh) return oauthError(reply, 400, 'invalid_request', 'Нужен refresh_token');
      const grant = client
        .prepare(
          `SELECT g.id, g.family_id, g.device_id, g.client_id, g.expires_at, g.revoked_at, d.member_id, d.revoked_at AS device_revoked
           FROM oauth_grant g JOIN device d ON d.id = g.device_id WHERE g.refresh_hash = ?`,
        )
        .get(sha256(refresh)) as
        | { id: string; family_id: string; device_id: string; client_id: string; expires_at: number; revoked_at: number | null; member_id: string; device_revoked: number | null }
        | undefined;
      if (!grant || (clientId !== undefined && grant.client_id !== clientId)) return oauthError(reply, 400, 'invalid_grant', 'refresh_token не найден');
      if (grant.revoked_at !== null || grant.device_revoked !== null) return oauthError(reply, 400, 'invalid_grant', 'Доступ агента отозван');
      if (grant.expires_at < now()) return oauthError(reply, 400, 'invalid_grant', 'refresh_token истёк — подключите агента заново');

      // Ротация: старый refresh больше не действует.
      const next = randomToken(32);
      client
        .prepare('UPDATE oauth_grant SET refresh_hash = ?, last_used_at = ?, expires_at = ? WHERE id = ?')
        .run(sha256(next), now(), now() + config.mcpRefreshTtlDays * 86_400_000, grant.id);
      const access = await signAgentToken(db, config, { deviceId: grant.device_id, memberId: grant.member_id, familyId: grant.family_id }, config.mcpAccessTtlHours);
      return reply.header('cache-control', 'no-store').send(tokenResponse(access, next, config));
    }

    return oauthError(reply, 400, 'unsupported_grant_type', 'Поддерживаются authorization_code и refresh_token');
  });

  /** RFC 7009: отзыв refresh-токена. Неизвестный токен — тоже 200. */
  app.post('/v1/oauth/revoke', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    if (body.token) {
      const grant = client.prepare('SELECT id, device_id FROM oauth_grant WHERE refresh_hash = ?').get(sha256(body.token)) as
        | { id: string; device_id: string }
        | undefined;
      if (grant) {
        client.transaction(() => {
          client.prepare('UPDATE oauth_grant SET revoked_at = ? WHERE id = ?').run(now(), grant.id);
          client.prepare('UPDATE device SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), grant.device_id);
        })();
      }
    }
    return reply.status(200).header('cache-control', 'no-store').send({});
  });

}
