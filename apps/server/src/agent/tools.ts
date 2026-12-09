import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { correctedAgeDays, ageDays as calendarAgeDays, type Child } from '@rezhim/core/age.ts';
import { bandFor } from '@rezhim/core/bands.ts';
import { validateDiaper, validateFeed, validateSleep, type SleepRow, type Snapshot } from '@rezhim/core/model.ts';
import { planInputOf, resolveDayPlan } from '@rezhim/core/plan.ts';
import { statisticsFor } from '@rezhim/core/statistics.ts';
import { dayStatus, isNightNow, statusBlocker } from '@rezhim/core/status.ts';
import type { Config } from '../config.js';
import { nextSeq, type Db } from '../db/index.js';
import type { AuthContext } from '../http/context.js';
import { readEntity } from '../sync/merge.js';
import { applyBatch } from '../sync/service.js';
import type { EntityType } from '../sync/validators.js';
import { loadSnapshot } from './family.js';
import { axisClock, clockOf, duration, localIso, parseWhen } from './time.js';

export type ToolContext = {
  client: Db['$client'];
  db: Db;
  config: Config;
  now: () => number;
  agent: AuthContext;
};

export type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type ToolDef<S extends z.ZodTypeAny> = {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false };
  run: (args: z.output<S>, ctx: ToolContext) => ToolResult;
};

/** Ошибка, понятная родителю: агент перескажет её своими словами. */
class ToolError extends Error {}

const ok = (text: string, data: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text }],
  structuredContent: data,
});

const FEED_LABEL = { breast_l: 'грудь (левая)', breast_r: 'грудь (правая)', bottle: 'бутылочка', solid: 'прикорм' } as const;
const DIAPER_LABEL = { wet: 'мокрый', dirty: 'грязный', mixed: 'мокрый и грязный' } as const;
const SLEEP_LABEL = { nap: 'дневной сон', night: 'ночной сон' } as const;
const BLOCK_LABEL = { wake: 'бодрствование', nap: 'дневной сон', feed: 'кормление', night: 'ночной сон' } as const;

const BLOCKER_TEXT = {
  'no-profile': 'Профиль ребёнка ещё не заполнен в приложении «Режим» — попросите родителя открыть Настройки.',
  'no-birth-date': 'В профиле нет даты рождения — без неё режим не рассчитать. Её вводят в Настройках приложения.',
  'not-born-yet': 'Дата рождения в будущем — расчёт режима начнётся после родов.',
} as const;

/** Снимок + проверка, что по нему вообще можно считать. */
function requireSnapshot(ctx: ToolContext): Snapshot {
  const snapshot = loadSnapshot(ctx.client, ctx.agent.familyId);
  const blocker = statusBlocker(snapshot, ctx.now());
  if (blocker || !snapshot) throw new ToolError(BLOCKER_TEXT[blocker ?? 'no-profile']);
  return snapshot;
}

/** «1 день», «3 дня», «5 дней» — ассистент читает ответ вслух, сокращения звучат плохо. */
function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = mod10 === 1 && mod100 !== 11 ? one : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
  return `${n} ${word}`;
}

function ageText(child: Child, now: number): string {
  const days = calendarAgeDays(child.birthAt, now);
  if (days < 14) return plural(days, 'день', 'дня', 'дней');
  if (days < 60) return plural(Math.floor(days / 7), 'неделя', 'недели', 'недель');
  const months = Math.floor(days / 30.44);
  if (months < 24) return plural(months, 'месяц', 'месяца', 'месяцев');
  const years = plural(Math.floor(months / 12), 'год', 'года', 'лет');
  return months % 12 ? `${years} ${plural(months % 12, 'месяц', 'месяца', 'месяцев')}` : years;
}

const runningSleep = (snapshot: Snapshot): SleepRow | null =>
  snapshot.sleeps.find((s) => s.deletedAt === null && s.endAt === null) ?? null;

/** Запись в журнал через тот же applyBatch, что и синхронизация телефонов. */
function writeEntity(
  ctx: ToolContext,
  op: { id: string; type: EntityType; baseRev: number; data?: Record<string, unknown>; fields?: Record<string, unknown>; deletedAt?: string },
) {
  const res = applyBatch(
    ctx.client,
    () => nextSeq(ctx.db),
    { familyId: ctx.agent.familyId, memberId: ctx.agent.memberId, deviceId: ctx.agent.deviceId, maxOps: 5 },
    [
      {
        operationId: randomUUID(),
        entity: {
          id: op.id,
          type: op.type,
          byMember: ctx.agent.memberId,
          baseRev: op.baseRev,
          updatedAt: new Date(ctx.now()).toISOString(),
          tz: ctx.config.familyTz,
          ...(op.data ? { data: op.data } : {}),
          ...(op.fields ? { fields: op.fields } : {}),
          ...(op.deletedAt ? { deletedAt: op.deletedAt } : {}),
        },
      },
    ],
  );
  const result = res.ops[0];
  return { rev: result?.rev ?? 0, conflicts: result?.conflicts ?? [] };
}

function when(at: string | undefined, minutesAgo: number | undefined, now: number): number {
  const ms = parseWhen(at, minutesAgo, now);
  if (typeof ms === 'string') throw new ToolError(ms);
  return ms;
}

function assertValid(errors: string[]): void {
  if (errors.length) throw new ToolError(`Запись не прошла проверку: ${errors.join('; ')}`);
}

const conflictNote = (conflicts: unknown[]) =>
  conflicts.length ? ' Внимание: похожая запись уже есть у второго родителя — в приложении появится плашка «разные записи».' : '';

/* ------------------------------------------------------------------ схемы */

const atField = z
  .string()
  .max(40)
  .optional()
  .describe('Когда: «ЧЧ:ММ» (сегодня, а если ещё не наступило — вчера) или ISO-дата со временем. Не указано — сейчас.');
const agoField = z.number().int().min(0).max(24 * 60).optional().describe('Сколько минут назад (вместо at).');
const empty = z.object({}).strict();

/* ------------------------------------------------------------- инструменты */

const getStatus: ToolDef<typeof empty> = {
  name: 'get_status',
  title: 'Что сейчас с малышом',
  description:
    'Текущее состояние ребёнка: спит или бодрствует и сколько, окно бодрствования по возрасту и истории, ' +
    'когда укладывать (самое раннее / идеально / самое позднее), последние кормление и подгузник. ' +
    'Вызывайте первым, когда родитель спрашивает «когда укладывать?», «сколько он не спит?» и т. п.',
  input: empty,
  annotations: { readOnlyHint: true, openWorldHint: false },
  run(_args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    const s = dayStatus(snapshot, now);
    if (!s) throw new ToolError(BLOCKER_TEXT['no-profile']);
    const name = s.child.name || 'Малыш';
    const lines: string[] = [];
    const data: Record<string, unknown> = {
      child: { name: s.child.name, age: ageText(s.child as Child, now), correctedAgeDays: s.ageDays, band: s.band.label },
      now: localIso(now),
      state: s.running ? 'asleep' : 'awake',
      since: localIso(s.sinceMs),
      elapsedMin: s.elapsedMin,
      newborn: s.newborn,
    };
    if (s.running) {
      lines.push(`${name} спит с ${clockOf(s.sinceMs)} (${duration(s.elapsedMin)}, ${SLEEP_LABEL[s.running.kind]}).`);
      data.sleep = { id: s.running.id, kind: s.running.kind, startAt: s.running.startAt };
    } else {
      lines.push(`${name} бодрствует с ${clockOf(s.sinceMs)} — уже ${duration(s.elapsedMin)}.`);
      data.window = {
        windowMin: s.windowMin,
        progress: Math.round(s.windowProgress * 100) / 100,
        settleEarliest: axisClock(s.settle.earliest),
        settleIdeal: axisClock(s.settle.ideal),
        settleLatest: axisClock(s.settle.latest),
        regression: s.settle.regression,
      };
      if (s.newborn) {
        lines.push(`Окно бодрствования новорождённого ≈ ${duration(s.windowMin)}; режима по часам в этом возрасте нет — укладывать по признакам усталости.`);
      } else {
        lines.push(
          `Окно бодрствования ≈ ${duration(s.windowMin)}. Укладывать около ${axisClock(s.settle.ideal)} ` +
            `(коридор ${axisClock(s.settle.earliest)}–${axisClock(s.settle.latest)}).` +
            (s.settle.regression ? ' Сейчас возможен регресс сна — окна чуть короче.' : ''),
        );
      }
      if (s.windowProgress >= 1) lines.push('Окно уже вышло — лучше укладывать сейчас.');
    }
    if (s.lastFeed) {
      const ago = Math.round((now - Date.parse(s.lastFeed.at)) / 60_000);
      lines.push(`Последнее кормление: ${clockOf(Date.parse(s.lastFeed.at))} (${duration(ago)} назад), ${FEED_LABEL[s.lastFeed.kind]}.`);
      data.lastFeed = { id: s.lastFeed.id, at: s.lastFeed.at, kind: s.lastFeed.kind, amountMl: s.lastFeed.amountMl, minutesAgo: ago };
    }
    if (s.lastDiaper) {
      const ago = Math.round((now - Date.parse(s.lastDiaper.at)) / 60_000);
      lines.push(`Последний подгузник: ${clockOf(Date.parse(s.lastDiaper.at))} (${duration(ago)} назад), ${DIAPER_LABEL[s.lastDiaper.kind]}.`);
      data.lastDiaper = { id: s.lastDiaper.id, at: s.lastDiaper.at, kind: s.lastDiaper.kind, minutesAgo: ago };
    }
    return ok(lines.join('\n'), data);
  },
};

const getDayPlan: ToolDef<typeof empty> = {
  name: 'get_day_plan',
  title: 'План дня',
  description:
    'Расписание на сегодня: бодрствования, дневные сны и отбой, построенное по возрасту, подъёму/отбою из настроек и ' +
    'фактическим снам за последние дни. Прошедшие блоки — по фактам. До 8 недель плана нет.',
  input: empty,
  annotations: { readOnlyHint: true, openWorldHint: false },
  run(_args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    const res = resolveDayPlan(planInputOf(snapshot.child, snapshot.sleeps, now), null, now);
    if (!res.ok) throw new ToolError(`План на сегодня не построить: ${res.reason}.`);
    const blocks = res.plan.blocks.filter((b) => b.minutes > 0);
    const nowMin = new Date(now).getHours() * 60 + new Date(now).getMinutes();
    const lines = blocks.map((b) => {
      const mark = b.start + b.minutes <= nowMin ? '✓' : b.start <= nowMin ? '▶' : '·';
      return `${mark} ${axisClock(b.start)}–${axisClock(b.start + b.minutes)} ${BLOCK_LABEL[b.kind]} (${duration(b.minutes)})${b.advisory ? ', ориентир' : ''}`;
    });
    const naps = blocks.filter((b) => b.kind === 'nap').length;
    return ok(`План на ${res.plan.day}: ${naps} дневн. сна.\n${lines.join('\n')}`, {
      day: res.plan.day,
      blocks: blocks.map((b) => ({
        kind: b.kind,
        start: axisClock(b.start),
        end: axisClock(b.start + b.minutes),
        minutes: b.minutes,
        advisory: b.advisory,
        status: b.start + b.minutes <= nowMin ? 'done' : b.start <= nowMin ? 'now' : 'planned',
      })),
    });
  },
};

const statsInput = z
  .object({ days: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(7).describe('За сколько суток: 1, 7 или 30.') })
  .strict();

const NORM_WORD = { below: 'ниже нормы', in: 'в норме', above: 'выше нормы' } as const;

const getStatistics: ToolDef<typeof statsInput> = {
  name: 'get_statistics',
  title: 'Статистика сна',
  description:
    'Средние за 1/7/30 суток: общий, дневной и ночной сон, число снов, кормлений и подгузников, самое длинное ' +
    'бодрствование, время отбоя — и сравнение с возрастной нормой. Используйте для советов и ответов «нормально ли…».',
  input: statsInput,
  annotations: { readOnlyHint: true, openWorldHint: false },
  run(args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    const { stat, norms, band } = statisticsFor(snapshot, now, args.days);
    const lines = [
      `За ${args.days} сут. (дней с записями: ${stat.daysWithData}). Норма для возраста «${band.label}».`,
      `Сон в сутки: ${duration(stat.avgSleep)} — ${NORM_WORD[norms.total]} (${duration(band.totalMin)}–${duration(band.totalMax)}).`,
      `Днём: ${duration(stat.avgDay)} — ${NORM_WORD[norms.day]}; ночью: ${duration(stat.avgNight)} — ${NORM_WORD[norms.night]}.`,
      `Дневных снов: ${stat.avgNaps.toFixed(1)} — ${NORM_WORD[norms.naps]} (${band.napsMin}–${band.napsMax}).`,
      `Самое длинное бодрствование (медиана): ${duration(stat.medianLongestWake)} — ${NORM_WORD[norms.longestWake]} (${duration(band.wwMin)}–${duration(band.wwMax)}).`,
      `Кормлений в сутки: ${stat.avgFeeds.toFixed(1)}, подгузников: ${stat.avgDiapers.toFixed(1)}.`,
    ];
    if (stat.avgBedtime !== null) lines.push(`Средний отбой: ${axisClock(stat.avgBedtime % 1440)}.`);
    return ok(lines.join('\n'), {
      days: args.days,
      daysWithData: stat.daysWithData,
      averages: {
        sleepMin: stat.avgSleep,
        daySleepMin: stat.avgDay,
        nightSleepMin: stat.avgNight,
        naps: stat.avgNaps,
        feeds: stat.avgFeeds,
        diapers: stat.avgDiapers,
        longestWakeMin: stat.medianLongestWake,
        bedtime: stat.avgBedtime === null ? null : axisClock(stat.avgBedtime % 1440),
      },
      norms: { band, ...Object.fromEntries(Object.entries(norms).filter(([k]) => k !== 'band')) },
      perDay: stat.days.map((d) => ({
        date: localIso(d.start).slice(0, 10),
        sleepMin: d.sleep,
        dayMin: d.day,
        nightMin: d.night,
        naps: d.naps,
        feeds: d.feeds,
        diapers: d.diapers,
      })),
    });
  },
};

const journalInput = z
  .object({ hours: z.number().int().min(1).max(168).default(24).describe('За сколько последних часов (до 168).') })
  .strict();

const getJournal: ToolDef<typeof journalInput> = {
  name: 'get_journal',
  title: 'Журнал событий',
  description: 'Сны, кормления и подгузники за последние N часов по времени, с id записей (нужны для delete_entry).',
  input: journalInput,
  annotations: { readOnlyHint: true, openWorldHint: false },
  run(args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    const from = now - args.hours * 3_600_000;
    type Item = { at: number; text: string; data: Record<string, unknown> };
    const items: Item[] = [];
    for (const s of snapshot.sleeps) {
      if (s.deletedAt) continue;
      const start = Date.parse(s.startAt);
      const end = s.endAt ? Date.parse(s.endAt) : null;
      if ((end ?? now) < from) continue;
      items.push({
        at: start,
        text: `${clockOf(start)}–${end ? clockOf(end) : 'спит'} ${SLEEP_LABEL[s.kind]} (${duration(((end ?? now) - start) / 60_000)})`,
        data: { id: s.id, type: 'sleep', kind: s.kind, startAt: s.startAt, endAt: s.endAt },
      });
    }
    for (const f of snapshot.feeds) {
      const at = Date.parse(f.at);
      if (f.deletedAt || at < from) continue;
      const extra = [f.amountMl ? `${f.amountMl} мл` : '', f.durationSec ? duration(f.durationSec / 60) : '', f.note].filter(Boolean).join(', ');
      items.push({ at, text: `${clockOf(at)} кормление: ${FEED_LABEL[f.kind]}${extra ? `, ${extra}` : ''}`, data: { id: f.id, type: 'feed', kind: f.kind, at: f.at, amountMl: f.amountMl, durationSec: f.durationSec, note: f.note } });
    }
    for (const d of snapshot.diapers) {
      const at = Date.parse(d.at);
      if (d.deletedAt || at < from) continue;
      items.push({ at, text: `${clockOf(at)} подгузник: ${DIAPER_LABEL[d.kind]}`, data: { id: d.id, type: 'diaper', kind: d.kind, at: d.at } });
    }
    items.sort((a, b) => a.at - b.at);
    const text = items.length ? items.map((i) => i.text).join('\n') : `За последние ${args.hours} ч записей нет.`;
    return ok(text, { hours: args.hours, entries: items.map((i) => i.data) });
  },
};

const startSleepInput = z
  .object({
    kind: z.enum(['nap', 'night']).optional().describe('nap — дневной, night — ночной. Не указано — по времени суток.'),
    at: atField,
    minutesAgo: agoField,
  })
  .strict();

const startSleep: ToolDef<typeof startSleepInput> = {
  name: 'start_sleep',
  title: 'Заснул',
  description: 'Отметить, что ребёнок заснул (сейчас или в указанное время). Если сон уже идёт — вернёт ошибку.',
  input: startSleepInput,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  run(args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    const running = runningSleep(snapshot);
    if (running) throw new ToolError(`Сон уже идёт с ${clockOf(Date.parse(running.startAt))}. Сначала отметьте пробуждение (end_sleep).`);
    const startMs = when(args.at, args.minutesAgo, now);
    const kind = args.kind ?? (isNightNow(snapshot.child, startMs) ? 'night' : 'nap');
    const data = { startAt: new Date(startMs).toISOString(), endAt: null, kind };
    assertValid(validateSleep(data, now));
    const id = randomUUID();
    const res = writeEntity(ctx, { id, type: 'sleep', baseRev: 0, data });
    return ok(`Записал: заснул в ${clockOf(startMs)} (${SLEEP_LABEL[kind]}).${conflictNote(res.conflicts)}`, { id, ...data });
  },
};

const endSleepInput = z.object({ at: atField, minutesAgo: agoField }).strict();

const endSleep: ToolDef<typeof endSleepInput> = {
  name: 'end_sleep',
  title: 'Проснулся',
  description: 'Отметить пробуждение: закрывает идущий сон. Если ребёнок не спит — вернёт ошибку.',
  input: endSleepInput,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  run(args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    const running = runningSleep(snapshot);
    if (!running) throw new ToolError('Сейчас нет идущего сна. Чтобы записать прошедший сон целиком, используйте log_sleep.');
    const endMs = when(args.at, args.minutesAgo, now);
    const startMs = Date.parse(running.startAt);
    if (endMs < startMs) throw new ToolError(`Пробуждение раньше засыпания (${clockOf(startMs)}).`);
    const endAt = new Date(endMs).toISOString();
    assertValid(validateSleep({ startAt: running.startAt, endAt, kind: running.kind }, now));
    const rev = readEntity(ctx.client, ctx.agent.familyId, running.id)?.rev ?? running.rev;
    writeEntity(ctx, { id: running.id, type: 'sleep', baseRev: rev, fields: { endAt } });
    const minutes = (endMs - startMs) / 60_000;
    return ok(`Записал: проснулся в ${clockOf(endMs)}, спал ${duration(minutes)}.`, {
      id: running.id,
      startAt: running.startAt,
      endAt,
      minutes: Math.round(minutes),
    });
  },
};

const logSleepInput = z
  .object({
    start: z.string().max(40).describe('Начало сна: «ЧЧ:ММ» или ISO.'),
    end: z.string().max(40).describe('Конец сна: «ЧЧ:ММ» или ISO.'),
    kind: z.enum(['nap', 'night']).optional(),
  })
  .strict();

const logSleep: ToolDef<typeof logSleepInput> = {
  name: 'log_sleep',
  title: 'Записать прошедший сон',
  description: 'Добавить уже закончившийся сон целиком (например, «спал с 13:10 до 14:40»).',
  input: logSleepInput,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  run(args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    let startMs = when(args.start, undefined, now);
    const endMs = when(args.end, undefined, now);
    // «С 22:30 до 06:10»: начало «вчера», если оно получилось позже конца.
    if (startMs > endMs && /^\d{1,2}[:.]\d{2}$/.test(args.start.trim())) startMs -= 86_400_000;
    if (endMs <= startMs) throw new ToolError('Конец сна должен быть позже начала.');
    if (endMs - startMs > 16 * 3_600_000) throw new ToolError('Сон длиннее 16 часов — проверьте время.');
    const kind = args.kind ?? (isNightNow(snapshot.child, startMs) ? 'night' : 'nap');
    const data = { startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString(), kind };
    assertValid(validateSleep(data, now));
    const id = randomUUID();
    const res = writeEntity(ctx, { id, type: 'sleep', baseRev: 0, data });
    return ok(
      `Записал ${SLEEP_LABEL[kind]}: ${clockOf(startMs)}–${clockOf(endMs)} (${duration((endMs - startMs) / 60_000)}).${conflictNote(res.conflicts)}`,
      { id, ...data },
    );
  },
};

const feedInput = z
  .object({
    kind: z.enum(['breast_l', 'breast_r', 'bottle', 'solid']).describe('breast_l / breast_r — грудь левая/правая, bottle — бутылочка, solid — прикорм.'),
    amountMl: z.number().int().min(0).max(5000).optional().describe('Объём, мл (для бутылочки).'),
    durationMin: z.number().int().min(0).max(240).optional().describe('Длительность, мин (для груди).'),
    note: z.string().max(500).optional(),
    at: atField,
    minutesAgo: agoField,
  })
  .strict();

const logFeed: ToolDef<typeof feedInput> = {
  name: 'log_feed',
  title: 'Записать кормление',
  description: 'Добавить кормление: грудь (какая), бутылочка (сколько мл) или прикорм.',
  input: feedInput,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  run(args, ctx) {
    const now = ctx.now();
    requireSnapshot(ctx);
    const atMs = when(args.at, args.minutesAgo, now);
    const data = {
      at: new Date(atMs).toISOString(),
      kind: args.kind,
      amountMl: args.amountMl ?? null,
      durationSec: args.durationMin !== undefined ? args.durationMin * 60 : null,
      note: args.note ?? '',
    };
    assertValid(validateFeed(data, now));
    const id = randomUUID();
    writeEntity(ctx, { id, type: 'feed', baseRev: 0, data });
    const extra = [data.amountMl !== null ? `${data.amountMl} мл` : '', args.durationMin ? duration(args.durationMin) : ''].filter(Boolean).join(', ');
    return ok(`Записал кормление в ${clockOf(atMs)}: ${FEED_LABEL[args.kind]}${extra ? `, ${extra}` : ''}.`, { id, ...data });
  },
};

const diaperInput = z
  .object({
    kind: z.enum(['wet', 'dirty', 'mixed']).describe('wet — мокрый, dirty — грязный, mixed — и то и другое.'),
    at: atField,
    minutesAgo: agoField,
  })
  .strict();

const logDiaper: ToolDef<typeof diaperInput> = {
  name: 'log_diaper',
  title: 'Записать подгузник',
  description: 'Добавить смену подгузника: мокрый, грязный или смешанный.',
  input: diaperInput,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  run(args, ctx) {
    const now = ctx.now();
    requireSnapshot(ctx);
    const atMs = when(args.at, args.minutesAgo, now);
    const data = { at: new Date(atMs).toISOString(), kind: args.kind };
    assertValid(validateDiaper(data, now));
    const id = randomUUID();
    writeEntity(ctx, { id, type: 'diaper', baseRev: 0, data });
    return ok(`Записал подгузник в ${clockOf(atMs)}: ${DIAPER_LABEL[args.kind]}.`, { id, ...data });
  },
};

const deleteInput = z.object({ id: z.string().uuid().describe('id записи из get_journal или ответа записи.') }).strict();

const deleteEntry: ToolDef<typeof deleteInput> = {
  name: 'delete_entry',
  title: 'Удалить запись',
  description: 'Удалить ошибочную запись сна, кормления или подгузника по id. Перед удалением уточните у родителя.',
  input: deleteInput,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  run(args, ctx) {
    const row = readEntity(ctx.client, ctx.agent.familyId, args.id);
    if (!row || row.type === 'settings') throw new ToolError('Запись не найдена.');
    if (row.deletedAt) return ok('Эта запись уже удалена.', { id: row.id, deleted: true });
    writeEntity(ctx, { id: row.id, type: row.type, baseRev: row.rev, fields: {}, deletedAt: new Date(ctx.now()).toISOString() });
    return ok('Запись удалена. Её можно восстановить из журнала в приложении, пока не прошла синхронизация.', { id: row.id, deleted: true });
  },
};

const getProfile: ToolDef<typeof empty> = {
  name: 'get_child_profile',
  title: 'Профиль и нормы',
  description: 'Имя, возраст (и скорректированный для недоношенных), подъём/отбой из настроек и возрастные нормы сна.',
  input: empty,
  annotations: { readOnlyHint: true, openWorldHint: false },
  run(_args, ctx) {
    const now = ctx.now();
    const snapshot = requireSnapshot(ctx);
    const child = snapshot.child;
    const corrected = correctedAgeDays(child as Child, now);
    const band = bandFor(corrected);
    const text = [
      `${child.name || 'Малыш'}, ${ageText(child as Child, now)}${child.gestationWeeks < 37 ? ` (недоношенный, ${child.gestationWeeks} нед.; возраст считаем от ПДР)` : ''}.`,
      `Подъём ${child.riseTime}, отбой ${child.bedtime}.`,
      `Нормы для «${band.label}»: сон ${duration(band.totalMin)}–${duration(band.totalMax)} в сутки, ночью ${duration(band.nightMin)}–${duration(band.nightMax)}, ` +
        `${band.napsMin}–${band.napsMax} дневн. сна, окно бодрствования ${duration(band.wwMin)}–${duration(band.wwMax)}.`,
    ].join('\n');
    return ok(text, {
      name: child.name,
      birthAt: child.birthAt,
      sex: child.sex,
      gestationWeeks: child.gestationWeeks,
      correctedAgeDays: corrected,
      riseTime: child.riseTime,
      bedtime: child.bedtime,
      band,
    });
  },
};

export const TOOLS = [getStatus, getDayPlan, getStatistics, getJournal, getProfile, startSleep, endSleep, logSleep, logFeed, logDiaper, deleteEntry] as const;

/** Описание инструментов для MCP tools/list. */
export function toolList() {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: jsonSchemaOf(t.input),
    annotations: { title: t.title, ...t.annotations },
  }));
}

/** Вызов инструмента: аргументы проверяются схемой, ошибки — текстом для агента, не исключением. */
export function callTool(name: string, rawArgs: unknown, ctx: ToolContext): ToolResult {
  const tool = (TOOLS as unknown as readonly ToolDef<z.ZodTypeAny>[]).find((t) => t.name === name);
  if (!tool) return { content: [{ type: 'text', text: `Нет инструмента «${name}»` }], isError: true };
  const parsed = tool.input.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'аргументы'}: ${i.message}`).join('; ');
    return { content: [{ type: 'text', text: `Некорректные аргументы: ${issues}` }], isError: true };
  }
  try {
    return tool.run(parsed.data, ctx);
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: 'text', text: e.message }], isError: true };
    const code = (e as { code?: string }).code;
    if (code) return { content: [{ type: 'text', text: `Не удалось выполнить: ${(e as Error).message}` }], isError: true };
    throw e;
  }
}

export const isToolName = (name: string): boolean => TOOLS.some((t) => t.name === name);

/* ----------------------------------------------- zod → JSON Schema (узко) */

/** Небольшой конвертер для используемых здесь конструкций zod (без внешней зависимости). */
export function jsonSchemaOf(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = schema._def as { typeName: string; description?: string };
  const withDesc = (s: Record<string, unknown>) => (schema.description ? { ...s, description: schema.description } : s);
  switch (def.typeName) {
    case 'ZodObject': {
      const shape = (schema as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = jsonSchemaOf(value);
        if (!value.isOptional()) required.push(key);
      }
      return withDesc({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });
    }
    case 'ZodOptional':
      return withDesc(jsonSchemaOf((schema as z.ZodOptional<z.ZodTypeAny>).unwrap()));
    case 'ZodDefault': {
      const inner = (schema as z.ZodDefault<z.ZodTypeAny>)._def;
      return withDesc({ ...jsonSchemaOf(inner.innerType), default: inner.defaultValue() });
    }
    case 'ZodString': {
      const checks = (schema as z.ZodString)._def.checks;
      const out: Record<string, unknown> = { type: 'string' };
      for (const c of checks) {
        if (c.kind === 'max') out.maxLength = c.value;
        if (c.kind === 'min') out.minLength = c.value;
        if (c.kind === 'uuid') out.format = 'uuid';
      }
      return withDesc(out);
    }
    case 'ZodNumber': {
      const checks = (schema as z.ZodNumber)._def.checks;
      const out: Record<string, unknown> = { type: checks.some((c) => c.kind === 'int') ? 'integer' : 'number' };
      for (const c of checks) {
        if (c.kind === 'min') out.minimum = c.value;
        if (c.kind === 'max') out.maximum = c.value;
      }
      return withDesc(out);
    }
    case 'ZodEnum':
      return withDesc({ type: 'string', enum: (schema as z.ZodEnum<[string, ...string[]]>).options });
    case 'ZodUnion': {
      const options = (schema as z.ZodUnion<[z.ZodTypeAny, ...z.ZodTypeAny[]]>).options;
      if (options.every((o) => o._def.typeName === 'ZodLiteral')) {
        const values = options.map((o) => (o as z.ZodLiteral<unknown>).value);
        return withDesc({ type: typeof values[0] === 'number' ? 'integer' : 'string', enum: values });
      }
      return withDesc({ anyOf: options.map(jsonSchemaOf) });
    }
    case 'ZodLiteral':
      return withDesc({ const: (schema as z.ZodLiteral<unknown>).value });
    default:
      return withDesc({});
  }
}
