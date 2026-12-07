import { callTool, toolList, type ToolContext } from './tools.js';

/**
 * Минимальный MCP-сервер (Streamable HTTP, без состояния): JSON-RPC 2.0 поверх
 * POST, ответ — application/json. Сессии не нужны: каждый запрос несёт Bearer-токен,
 * а всё состояние живёт в БД семьи.
 */

export const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL = SUPPORTED_PROTOCOLS[0];

export const SERVER_INFO = { name: 'rezhim', title: 'Режим — сон малыша', version: '1.0.0' };

export const INSTRUCTIONS = [
  'Ты помогаешь родителям младенца вести режим сна через приложение «Режим». Отвечай по-русски, коротко и тепло.',
  'Данные — реальный журнал семьи: прежде чем советовать, вызови get_status (что сейчас), при вопросах о норме — get_statistics, о расписании — get_day_plan.',
  'Когда родитель говорит «заснул», «проснулся», «покормила», «поменяли подгузник» — сразу записывай соответствующим инструментом и коротко подтверждай, что записано и во сколько.',
  'Время — по часовому поясу семьи; «в 14:30» передавай как at="14:30", «полчаса назад» — как minutesAgo=30.',
  'Перед delete_entry переспроси, какую именно запись удалить.',
  'Ты не врач: не ставь диагнозов. При температуре, вялости, отказе от еды, затруднённом дыхании, обезвоживании или любой тревоге — советуй обратиться к педиатру или вызвать скорую.',
  'Безопасный сон: на спине, на ровном жёстком матрасе, без подушек, бортиков и мягких игрушек в кроватке.',
].join('\n');

type JsonRpcId = string | number | null;
type Request = { jsonrpc: '2.0'; id?: JsonRpcId; method: string; params?: Record<string, unknown> };
type Response = { jsonrpc: '2.0'; id: JsonRpcId; result?: unknown; error?: { code: number; message: string; data?: unknown } };

const rpcError = (id: JsonRpcId, code: number, message: string): Response => ({ jsonrpc: '2.0', id, error: { code, message } });

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;

const PROMPTS = [
  {
    name: 'sleep_advice',
    title: 'Совет по сну',
    description: 'Совет по сну малыша на основе текущего состояния и статистики за неделю.',
    arguments: [{ name: 'question', description: 'Что беспокоит родителя', required: false }],
  },
  {
    name: 'day_summary',
    title: 'Итоги дня',
    description: 'Короткие итоги дня: сколько спал, ел, что получилось с режимом и что попробовать завтра.',
    arguments: [],
  },
];

function textOf(result: ReturnType<typeof callTool>): string {
  return result.content.map((c) => c.text).join('\n');
}

function getPrompt(name: string, args: Record<string, unknown>, ctx: ToolContext) {
  const status = textOf(callTool('get_status', {}, ctx));
  if (name === 'sleep_advice') {
    const stats = textOf(callTool('get_statistics', { days: 7 }, ctx));
    const question = typeof args.question === 'string' && args.question.trim() ? args.question.trim() : 'Как сейчас лучше уложить малыша и что поправить в режиме?';
    return {
      description: 'Совет по сну с данными семьи',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Данные из «Режима».\n\nСейчас:\n${status}\n\nЗа неделю:\n${stats}\n\nВопрос родителя: ${question}\n\nДай 2–4 конкретных совета, опираясь на эти цифры и возрастные нормы.`,
          },
        },
      ],
    };
  }
  if (name === 'day_summary') {
    const today = textOf(callTool('get_statistics', { days: 1 }, ctx));
    const journal = textOf(callTool('get_journal', { hours: 24 }, ctx));
    return {
      description: 'Итоги дня',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Подведи итоги дня по данным «Режима»: тепло, в 3–5 предложениях, с одним советом на завтра.\n\nСейчас:\n${status}\n\nСутки:\n${today}\n\nЖурнал:\n${journal}`,
          },
        },
      ],
    };
  }
  return null;
}

function handleOne(msg: unknown, ctx: ToolContext): Response | null {
  if (!msg || typeof msg !== 'object' || (msg as Request).jsonrpc !== '2.0' || typeof (msg as Request).method !== 'string') {
    const id = msg && typeof msg === 'object' && 'id' in msg ? ((msg as Request).id ?? null) : null;
    return rpcError(id, INVALID_REQUEST, 'Invalid Request');
  }
  const req = msg as Request;
  const isNotification = !('id' in req) || req.id === undefined;
  const id = req.id ?? null;
  const params = req.params && typeof req.params === 'object' ? req.params : {};

  // Уведомления (initialized, cancelled, …) ответа не требуют.
  if (isNotification) return null;

  switch (req.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = (SUPPORTED_PROTOCOLS as readonly string[]).includes(asked) ? asked : LATEST_PROTOCOL;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: toolList() } };
    case 'tools/call': {
      if (typeof params.name !== 'string') return rpcError(id, INVALID_PARAMS, 'params.name обязателен');
      const exists = toolList().some((t) => t.name === params.name);
      if (!exists) return rpcError(id, INVALID_PARAMS, `Unknown tool: ${params.name}`);
      return { jsonrpc: '2.0', id, result: callTool(params.name, params.arguments ?? {}, ctx) };
    }
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: PROMPTS } };
    case 'prompts/get': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
      const prompt = getPrompt(name, args, ctx);
      return prompt ? { jsonrpc: '2.0', id, result: prompt } : rpcError(id, INVALID_PARAMS, `Unknown prompt: ${name}`);
    }
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    default:
      return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${req.method}`);
  }
}

/** Тело POST /mcp: одно сообщение или пакет (протокол 2025-03-26). null — ответа нет (202). */
export function handleMcp(body: unknown, ctx: ToolContext): Response | Response[] | null {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, INVALID_REQUEST, 'Пустой пакет');
    const out = body.map((m) => handleOne(m, ctx)).filter((r): r is Response => r !== null);
    return out.length ? out : null;
  }
  return handleOne(body, ctx);
}
