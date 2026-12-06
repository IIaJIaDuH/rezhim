import { z } from 'zod';
import { badRequest } from '../errors.js';

/** ISO-8601 с обязательным смещением: «2026-12-05T14:03:00Z» или «+03:00». */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Дата без времени: «2026-06-01». Для birthAt/edd — дата родов не зависит от часового пояса. */
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Реальный календарный день (не 2026-02-31): проверяем через округление Date.UTC. */
function isRealDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return false;
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d <= dim;
}

export const iso = z
  .string()
  .min(10)
  .max(40)
  .refine((s) => ISO_RE.test(s) && Number.isFinite(Date.parse(s)), {
    message: 'Ожидается ISO-дата со смещением, например 2026-12-05T14:03:00Z',
  });

/** Дата или дата-время со смещением — для полей типа birthAt/edd (дата родов/ПДР). */
export const isoDateOrDateTime = z
  .string()
  .min(10)
  .max(40)
  .refine((s) => (DATE_RE.test(s) ? isRealDate(s) : ISO_RE.test(s) && Number.isFinite(Date.parse(s))), {
    message: 'Ожидается дата YYYY-MM-DD или ISO-дата со смещением',
  });

export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, {
  message: 'Ожидается UUID v4',
});

export const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Ожидается время в формате ЧЧ:ММ' });

export const tzName = z.string().min(1).max(64);

export const entityType = z.enum(['sleep', 'feed', 'diaper', 'settings']);
export type EntityType = z.infer<typeof entityType>;

const sleepData = z
  .object({
    startAt: iso,
    endAt: iso.nullable(),
    kind: z.enum(['nap', 'night']),
  })
  .strict()
  .refine((v) => v.endAt === null || Date.parse(v.endAt) >= Date.parse(v.startAt), {
    message: 'Конец сна не может быть раньше начала',
    path: ['endAt'],
  });

const feedData = z
  .object({
    at: iso,
    kind: z.enum(['breast_l', 'breast_r', 'bottle', 'solid']),
    // Лимиты совпадают с клиентом (DATA: AMOUNT_ML_MAX=5000, NOTE_MAX_LENGTH=2000),
    // чтобы сервер не отбрасывал данные, которые клиент считает валидными.
    amountMl: z.number().int().min(0).max(5000).nullable(),
    durationSec: z.number().int().min(0).max(86_400).nullable(),
    note: z.string().max(2000),
  })
  .strict();

const diaperData = z
  .object({
    at: iso,
    kind: z.enum(['wet', 'dirty', 'mixed']),
  })
  .strict();

const notificationsData = z
  .object({
    early: z.boolean(),
    settle: z.boolean(),
    late: z.boolean(),
    wake: z.boolean(),
  })
  .strict();

/**
 * Настройки семьи. Лимиты — контракт DATA-клиента: name ≤ 120 (пустое имя = «ребёнок
 * ещё не назван», валидное состояние), birthAt/edd — дата или дата-время, birthAt
 * может быть пустой строкой до заполнения, manualWindowMin кратен 5.
 */
export const settingsData = z
  .object({
    name: z.string().max(120),
    /** Пустая строка = дата родов ещё не введена (новорождённый «без даты»). */
    birthAt: isoDateOrDateTime.or(z.literal('')),
    edd: isoDateOrDateTime.nullable(),
    sex: z.enum(['m', 'f']).nullable(),
    softMode: z.boolean(),
    gestationWeeks: z.number().int().min(20).max(45),
    manualWindowMin: z.number().int().min(5).max(600).multipleOf(5).nullable(),
    regressionEnabled: z.boolean(),
    riseTime: hhmm,
    bedtime: hhmm,
    theme: z.enum(['auto', 'light', 'dark']),
    quietStart: hhmm,
    quietEnd: hhmm,
    notifications: notificationsData,
  })
  .strict();

export type SettingsData = z.infer<typeof settingsData>;

const dataByType: Record<EntityType, z.ZodTypeAny> = {
  sleep: sleepData,
  feed: feedData,
  diaper: diaperData,
  settings: settingsData,
};

/**
 * Zod на неизвестном ключе (strict) даёт path=[] и имя ключа только в message.
 * Для клиента полезнее точный путь: unrecognized_keys → path = сам ключ.
 */
function issueList(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((i) => {
    if (i.code === 'unrecognized_keys' && i.keys.length > 0) {
      const prefix = i.path.length ? `${i.path.join('.')}.` : '';
      return i.keys.map((k) => ({ path: `${prefix}${k}`, message: `Неизвестное поле «${k}»` }));
    }
    return [{ path: i.path.join('.'), message: i.message }];
  }).flat();
}

export function validateData(type: EntityType, raw: unknown): Record<string, unknown> {
  const parsed = dataByType[type].safeParse(raw);
  if (!parsed.success) {
    throw badRequest('entity_data_invalid', `Некорректные данные записи «${type}»`, { issues: issueList(parsed.error) });
  }
  return parsed.data as Record<string, unknown>;
}

/**
 * Карта полей для field-level LWW. Вложенные объекты (notifications) разворачиваются
 * в ключи с точкой, чтобы «early» и «settle» переживали друг друга независимо.
 */
export function flattenFields(type: EntityType, data: Record<string, unknown>): Record<string, unknown> {
  if (type !== 'settings') return { ...data };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === 'notifications' && v && typeof v === 'object') {
      for (const [nk, nv] of Object.entries(v as Record<string, unknown>)) out[`notifications.${nk}`] = nv;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function unflattenFields(type: EntityType, flat: Record<string, unknown>): Record<string, unknown> {
  if (type !== 'settings') return { ...flat };
  const out: Record<string, unknown> = {};
  const notifications: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(flat)) {
    if (k.startsWith('notifications.')) notifications[k.slice('notifications.'.length)] = v;
    else out[k] = v;
  }
  if (Object.keys(notifications).length) out.notifications = notifications;
  return out;
}

/**
 * Partial-патч: любое подмножество полей записи (для settings — включая вложенный
 * partial `notifications`). Неизвестные ключи отклоняются (strict), поэтому клиент
 * сразу узнает об опечатке в имени поля, а не получит «тихое» игнорирование.
 */
const notificationsPatch = z
  .object({
    early: z.boolean().optional(),
    settle: z.boolean().optional(),
    late: z.boolean().optional(),
    wake: z.boolean().optional(),
  })
  .strict();

const settingsPatch = z
  .object({
    name: z.string().max(120).optional(),
    birthAt: isoDateOrDateTime.or(z.literal('')).optional(),
    edd: isoDateOrDateTime.nullable().optional(),
    sex: z.enum(['m', 'f']).nullable().optional(),
    softMode: z.boolean().optional(),
    gestationWeeks: z.number().int().min(20).max(45).optional(),
    manualWindowMin: z.number().int().min(5).max(600).multipleOf(5).nullable().optional(),
    regressionEnabled: z.boolean().optional(),
    riseTime: hhmm.optional(),
    bedtime: hhmm.optional(),
    theme: z.enum(['auto', 'light', 'dark']).optional(),
    quietStart: hhmm.optional(),
    quietEnd: hhmm.optional(),
    notifications: notificationsPatch.optional(),
  })
  .strict();

const sleepPatch = z
  .object({ startAt: iso.optional(), endAt: iso.nullable().optional(), kind: z.enum(['nap', 'night']).optional() })
  .strict();

const feedPatch = z
  .object({
    at: iso.optional(),
    kind: z.enum(['breast_l', 'breast_r', 'bottle', 'solid']).optional(),
    amountMl: z.number().int().min(0).max(5000).nullable().optional(),
    durationSec: z.number().int().min(0).max(86_400).nullable().optional(),
    note: z.string().max(2000).optional(),
  })
  .strict();

const diaperPatch = z.object({ at: iso.optional(), kind: z.enum(['wet', 'dirty', 'mixed']).optional() }).strict();

/** Схема патча по типу (поля — те же имена, что в data). */
export function patchSchemaFor(type: EntityType): z.ZodTypeAny {
  switch (type) {
    case 'sleep':
      return sleepPatch;
    case 'feed':
      return feedPatch;
    case 'diaper':
      return diaperPatch;
    case 'settings':
      return settingsPatch;
  }
}

/**
 * Разобрать и проверить partial-патч по типу. Возвращает карту `{ поле: значение }`
 * в тех же именах, что `data` (для settings `notifications` остаётся вложенным
 * объектом — разворачивает flattenFields). Пустой патч — ошибка.
 */
export function validatePatch(type: EntityType, raw: unknown, opts: { allowEmpty?: boolean } = {}): Record<string, unknown> {
  const parsed = patchSchemaFor(type).safeParse(raw);
  if (!parsed.success) {
    throw badRequest('entity_patch_invalid', `Некорректный патч записи «${type}»`, { issues: issueList(parsed.error) });
  }
  const data = parsed.data as Record<string, unknown>;
  const present = Object.entries(data).filter(([, v]) => v !== undefined);
  if (present.length === 0 && !opts.allowEmpty) {
    throw badRequest('entity_patch_empty', 'Патч не содержит полей; для полной записи используйте data');
  }
  return Object.fromEntries(present) as Record<string, unknown>;
}

/** Схема `data` по типу (полная запись). */
export function dataSchemaFor(type: EntityType): z.ZodTypeAny {
  return dataByType[type];
}

export const operationIdSchema = z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/, {
  message: 'operationId — 8…64 символа [A-Za-z0-9_-]',
});

export const pushOpSchema = z
  .object({
    operationId: operationIdSchema,
    entity: z
      .object({
        id: z.union([uuid, z.literal('settings')]),
        type: entityType,
        byMember: z.string().min(1).max(64),
        /**
         * rev, от которого клиент построил эту операцию (обычно последний
         * синхронизированный). Сервер берёт снимок полей на этот rev и делает
         * three-way merge, поэтому устаревшая копия строки не затирает правку партнёра.
         */
        baseRev: z.number().int().min(0).max(1_000_000_000),
        updatedAt: iso,
        tz: tzName,
        deletedAt: iso.nullable().optional(),
        /**
         * Полная запись (новая сущность — обязательно; существующая — допустимо).
         * Либо `data`, либо `fields`, не оба сразу.
         */
        data: z.record(z.unknown()).optional(),
        /**
         * Partial-патч `{ поле: значение }` для существующей записи: только реально
         * изменённые клиентом поля. Метка `updatedAt` ставится только им; нетронутые
         * поля сохраняют свои per-field часы. Имена полей — те же, что в `data`;
         * для settings `notifications` — вложенный partial.
         */
        fields: z.record(z.unknown()).optional(),
      })
      .strict()
      .refine((e) => !(e.data !== undefined && e.fields !== undefined), {
        message: 'В операции должно быть либо data (полная запись), либо fields (патч), не оба',
        path: ['fields'],
      })
      .refine((e) => e.data !== undefined || e.fields !== undefined, {
        message: 'Нужна data (полная запись) или fields (патч)',
        path: ['data'],
      }),
  })
  .strict();

export type PushOpInput = z.infer<typeof pushOpSchema>;

export const pushRequestSchema = z
  .object({
    ops: z.array(pushOpSchema).min(1),
  })
  .strict();

export const pullRequestSchema = z
  .object({
    cursor: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).default(200),
  })
  .strict();
