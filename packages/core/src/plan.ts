/** План суток из фактов — чистая часть, общая для клиента и сервера.
 *
 *  Базовый план строится движком по истории (факты — якоря), поверх него
 *  применяется решение родителя (компенсация, выезд, «не спал»). Хранение
 *  решения — забота платформы: клиент держит его в IndexedDB (`src/lib/dayPlan.ts`),
 *  сервер (MCP для ассистента) показывает базовый план. */
import {
  PlanInputError,
  buildPlan,
  compensate,
  dayAnchors,
  localDayKey,
  planInputError,
  rebuildDayTail,
  travelShift,
  type Block,
  type Entry,
  type PlanInput,
} from './engine.ts'
import type { ChildSettings, SleepRow } from './model.ts'

export type DayPlanChoice =
  | { readonly kind: 'compensation'; readonly reason: 'sooner-nap' | 'earlier-bedtime'; readonly shortNapIndex: number; readonly label: string }
  | { readonly kind: 'travel'; readonly from: number; readonly minutes: number; readonly label: string }
  | { readonly kind: 'skip-nap'; readonly at: number; readonly label: string }

export type DayPlan = {
  blocks: Block[]
  /** Базовый план без решения — для выбора компенсации и «не спал». */
  base: Block[]
  choice: DayPlanChoice | null
  day: string
}

export const isDayPlanChoice = (v: unknown): v is DayPlanChoice => {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  if (o.kind === 'compensation') return (o.reason === 'sooner-nap' || o.reason === 'earlier-bedtime') && typeof o.shortNapIndex === 'number' && typeof o.label === 'string'
  if (o.kind === 'travel') return typeof o.from === 'number' && typeof o.minutes === 'number' && typeof o.label === 'string'
  if (o.kind === 'skip-nap') return typeof o.at === 'number' && typeof o.label === 'string'
  return false
}

/** История для движка: только не удалённые, законченные сны; открытый сон
 *  идёт отдельным «идущим» — его в истории нет, он не якорь. */
export function historyOf(sleeps: readonly SleepRow[]): Entry[] {
  return sleeps
    .filter((s) => s.deletedAt === null && s.endAt !== null)
    .map((s) => ({ startAt: s.startAt, endAt: s.endAt as string, kind: s.kind }))
}

/** Вход плана из снапшота; `at` — «сейчас» по часам устройства. */
export function planInputOf(child: ChildSettings, sleeps: readonly SleepRow[], nowMs: number): PlanInput {
  return {
    riseAt: hhmmToMinutes(child.riseTime),
    bedtime: hhmmToMinutes(child.bedtime),
    child,
    history: historyOf(sleeps),
    softMode: child.softMode,
    at: nowMs,
  }
}

const hhmmToMinutes = (hhmm: string): number => {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm)
  return m ? Number(m[1]) * 60 + Number(m[2]) : Number.NaN
}

export type ResolveResult =
  | { readonly ok: true; readonly plan: DayPlan }
  | { readonly ok: false; readonly reason: string }

/** Собрать план: базовый по фактам + решение родителя. Любая невозможность —
 *  `{ ok: false, reason }` с русским текстом, никогда не битый план. */
export function resolveDayPlan(input: PlanInput, choice: DayPlanChoice | null, nowMs: number): ResolveResult {
  const reason = planInputError(input)
  if (reason) return { ok: false, reason }
  let base: Block[]
  try {
    base = buildPlan(input)
  } catch (e) {
    return { ok: false, reason: e instanceof PlanInputError ? e.reason : 'не удалось построить план' }
  }
  const day = localDayKey(nowMs)
  if (choice === null) return { ok: true, plan: { blocks: base, base, choice: null, day } }

  switch (choice.kind) {
    case 'compensation': {
      const options = compensate(input, base, choice.shortNapIndex)
      const picked = options.find((o) => o.reason === choice.reason)
      // Вариант исчез (сон уже не короткий / отбой раньше стал невозможен):
      // решение больше не применимо, показываем базовый план без него.
      if (!picked) return { ok: true, plan: { blocks: base, base, choice: null, day } }
      return { ok: true, plan: { blocks: picked.plan, base, choice, day } }
    }
    case 'travel': {
      const blocks = travelShift(base, choice.from, choice.minutes)
      if (blocks === base) return { ok: true, plan: { blocks: base, base, choice: null, day } }
      return { ok: true, plan: { blocks, base, choice, day } }
    }
    case 'skip-nap': {
      // «Не спал» (ТЗ §3): помечаем только ещё НЕ случившийся плановый сон.
      // Уже записанный факт пропустить нельзя — это часть истории.
      const nap = base.find((b) => b.kind === 'nap' && b.minutes > 0 && b.start === choice.at)
      const nowMin = minutesOfDay(nowMs)
      if (!nap || nap.start <= nowMin) return { ok: true, plan: { blocks: base, base, choice: null, day } }
      // Хвост пересобирается движком с числом снов на один меньше: пропущенный
      // сон не возвращается, окно перед следующим сном не растягивается
      // искусственно, фантомного сна нет. Если после точки ничего не влезает —
      // решение больше не применимо, показываем базовый план.
      const after = base.filter((b) => b.kind === 'nap' && b.minutes > 0 && b.start >= choice.at).length
      const tail = rebuildDayTail(base, choice.at, after - 1)
      if (!tail) return { ok: true, plan: { blocks: base, base, choice: null, day } }
      return { ok: true, plan: { blocks: tail, base, choice, day } }
    }
  }
}

const minutesOfDay = (ms: number): number => {
  const d = new Date(ms)
  return d.getHours() * 60 + d.getMinutes()
}

/** Подъём/отбой этих суток по факту, для подписи в шапке плана. */
export function dayAnchorsOf(sleeps: readonly SleepRow[], nowMs: number) {
  return dayAnchors(historyOf(sleeps), nowMs)
}

export { PlanInputError }
