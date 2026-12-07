import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { consume } from '../auth.js';
import { forbidden, tooMany, unauthorized } from '../errors.js';
import type { AuthContext, RouteContext } from '../http/context.js';
import { bearerOf } from '../http/guards.js';
import { iso } from '../http/validate.js';
import { createAgentDevice, issueConnectCode, normalizeConnectCode, redeemConnectCode, signAgentToken } from './grants.js';
import { handleMcp } from './mcp.js';
import { registerOAuthRoutes } from './oauth.js';
import { helpPage } from './pages.js';
import { callTool, isToolName, toolList, type ToolContext } from './tools.js';

/**
 * ИИ-агенты: MCP-сервер (/v1/mcp → публично /api/mcp), OAuth для его подключения,
 * код подключения для родителя и простой REST для агентов без MCP.
 */
export function registerAgentRoutes(app: FastifyInstance, ctx: RouteContext, authToken: (token: string) => Promise<AuthContext>): void {
  const { client, config, db, now } = ctx;
  const pub = (path: string) => `${config.publicUrl}${path}`;
  const mcpUrl = config.publicUrl ? pub('/mcp') : null;

  registerOAuthRoutes(app, ctx);

  const toolCtx = (agent: AuthContext): ToolContext => ({ client, db, config, now, agent });

  const deviceKind = (deviceId: string) =>
    (client.prepare('SELECT kind FROM device WHERE id = ?').get(deviceId) as { kind: string } | undefined)?.kind ?? 'app';

  /** Предел частоты вызовов агента: защита журнала от зациклившегося ассистента. */
  function throttleAgent(agent: AuthContext): void {
    const bucket = consume(client, `agent:calls:${agent.deviceId}`, { windowMs: 60_000, max: 120, maxLockMs: 5 * 60_000, now: now() });
    if (!bucket.ok) throw tooMany('agent_throttled', 'Слишком много запросов от агента', bucket.retryAfterSec);
  }

  /* -------------------------------------------------------------- MCP */

  const challenge = (reply: FastifyReply, error?: string) => {
    const parts = ['Bearer realm="rezhim"'];
    if (error) parts.push(`error="${error}"`);
    if (config.publicUrl) parts.push(`resource_metadata="${pub('/.well-known/oauth-protected-resource')}"`);
    return reply
      .status(401)
      .header('www-authenticate', parts.join(', '))
      .send({ error: { code: error ?? 'token_missing', message: 'Нужна авторизация: подключите агента к «Режиму»' } });
  };

  async function mcpAuth(req: FastifyRequest, reply: FastifyReply): Promise<AuthContext | null> {
    const token = bearerOf(req);
    if (!token) {
      await challenge(reply);
      return null;
    }
    try {
      return await authToken(token);
    } catch {
      await challenge(reply, 'invalid_token');
      return null;
    }
  }

  app.post('/v1/mcp', async (req, reply) => {
    const agent = await mcpAuth(req, reply);
    if (!agent) return reply;
    throttleAgent(agent);
    const result = handleMcp(req.body, toolCtx(agent));
    if (result === null) return reply.status(202).send();
    return reply.header('cache-control', 'no-store').send(result);
  });

  app.get('/v1/mcp', async (req, reply) => {
    const accept = String(req.headers.accept ?? '');
    // Открыли адрес в браузере — короткая справка вместо голого 405.
    if (accept.includes('text/html') && mcpUrl) {
      return reply.header('content-type', 'text/html; charset=utf-8').send(helpPage(mcpUrl));
    }
    // SSE-поток от сервера не нужен: все ответы приходят в ответ на POST.
    return reply.status(405).header('allow', 'POST').send({ error: { code: 'method_not_allowed', message: 'MCP: используйте POST' } });
  });

  app.delete('/v1/mcp', async (_req, reply) => reply.status(405).header('allow', 'POST').send());

  app.get('/v1/agent/help', async (_req, reply) =>
    reply.header('content-type', 'text/html; charset=utf-8').send(helpPage(mcpUrl ?? 'не настроен (REZHIM_PUBLIC_URL)')),
  );

  /* ---------------------------------------- подключение из приложения */

  /** Что показать в Настройках: адрес MCP и подключённые агенты. */
  app.get('/v1/agent/info', async (req) => {
    const me = await ctx.auth(req);
    const agents = client
      .prepare(
        `SELECT d.id, d.label, d.created_at, d.last_seen_at, m.display_name FROM device d JOIN member m ON m.id = d.member_id
         WHERE m.family_id = ? AND d.kind = 'agent' AND d.revoked_at IS NULL ORDER BY d.created_at`,
      )
      .all(me.familyId) as { id: string; label: string; created_at: number; last_seen_at: number; display_name: string }[];
    return {
      enabled: Boolean(mcpUrl),
      mcpUrl,
      restUrl: config.publicUrl ? pub('/agent/tools') : null,
      timeZone: config.familyTz,
      agents: agents.map((a) => ({ id: a.id, label: a.label, owner: a.display_name, createdAt: iso(a.created_at), lastSeenAt: iso(a.last_seen_at) })),
    };
  });

  /** Код подключения: родитель вводит его на странице согласия агента. */
  app.post('/v1/agent/connect-code', async (req, reply) => {
    const me = await ctx.auth(req);
    if (deviceKind(me.deviceId) !== 'app') throw forbidden('agent_cannot_connect', 'Агент не может подключать других агентов');
    const bucket = consume(client, `agent:code:${me.memberId}`, { windowMs: 60 * 60_000, max: 20, maxLockMs: 60 * 60_000, now: now() });
    if (!bucket.ok) throw tooMany('connect_code_throttled', 'Слишком много кодов подряд', bucket.retryAfterSec);
    const { code, expiresAt } = issueConnectCode(client, { familyId: me.familyId, memberId: me.memberId, now: now(), ttlMin: config.mcpConnectCodeTtlMin });
    return reply.status(201).send({ code, expiresAt: iso(expiresAt), ttlMin: config.mcpConnectCodeTtlMin, mcpUrl });
  });

  /**
   * Ключ API для агентов без OAuth (свой бот, Shortcuts, n8n): код подключения →
   * долгоживущий токен устройства-агента. Отзывается в списке устройств.
   */
  app.post('/v1/agent/token', async (req, reply) => {
    const body = z
      .object({ code: z.unknown(), label: z.string().trim().min(1).max(40).default('ИИ-агент') })
      .strict()
      .parse(req.body ?? {});
    const ipBucket = consume(client, `oauth:connect:ip:${ctx.ipOf(req)}`, { windowMs: 15 * 60_000, max: 10, maxLockMs: 60 * 60_000, now: now() });
    if (!ipBucket.ok) throw tooMany('connect_throttled', 'Слишком много попыток', ipBucket.retryAfterSec);
    const globalBucket = consume(client, 'oauth:connect:all', { windowMs: 15 * 60_000, max: 60, maxLockMs: 30 * 60_000, now: now() });
    if (!globalBucket.ok) throw tooMany('connect_throttled', 'Сервер временно не принимает коды подключения', globalBucket.retryAfterSec);

    const code = normalizeConnectCode(body.code);
    if (!code) throw unauthorized('connect_code_invalid', 'Код подключения — 8 символов, например ABCD-2345');
    const who = redeemConnectCode(client, code, now());
    if (!who) throw unauthorized('connect_code_invalid', 'Код не подошёл: неверный, истёк или уже использован');

    const deviceId = createAgentDevice(client, { memberId: who.memberId, label: body.label, now: now() });
    const token = await signAgentToken(db, config, { deviceId, memberId: who.memberId, familyId: who.familyId }, config.jwtTtlDays * 24);
    return reply.status(201).send({ token, deviceId, mcpUrl, ttlDays: config.jwtTtlDays });
  });

  /* ------------------------------------------- REST для агентов без MCP */

  app.get('/v1/agent/tools', async (req) => {
    await ctx.auth(req);
    return { tools: toolList() };
  });

  app.post('/v1/agent/tools/:name', async (req, reply) => {
    const agent = await ctx.auth(req);
    throttleAgent(agent);
    const { name } = z.object({ name: z.string().max(64) }).parse(req.params);
    if (!isToolName(name)) return reply.status(404).send({ error: { code: 'tool_not_found', message: `Нет инструмента «${name}»` } });
    const result = callTool(name, req.body ?? {}, toolCtx(agent));
    return reply.status(result.isError ? 422 : 200).send({
      ok: !result.isError,
      text: result.content.map((c) => c.text).join('\n'),
      data: result.structuredContent ?? null,
    });
  });
}
