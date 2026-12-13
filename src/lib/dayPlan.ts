/** Общий план суток: одно состояние для экрана «План» и для уведомлений.
 *
 *  Раньше выбор родителя («следующий сон раньше», «выезд») жил в `useState`
 *  экрана «План»: уход с вкладки его терял, а глобальный рантайм уведомлений
 *  его не видел и ставил будильники по другому плану. Теперь выбор —
 *  **сохраняемое решение**, а сам план всегда пересобирается из фактов:
 *
 *  - храним не блоки, а решение `{ kind, label, … }` на локальную дату;
 *  - `resolveDayPlan` строит базовый план по истории (факты — якоря) и
 *    применяет решение поверх него: после правки сна остаток дня честно
 *    перестраивается, сумма 1440 и сетка 5 держатся, факты не трогаются;
 *  - невалидный вход → `PlanInputError` движка, план НЕ строится по мусору;
 *  - решение прошлой даты игнорируется и не показывается.
 *
 *  Хранилище — та же таблица `settings` (ключ/значение) с ключом
 *  `dayPlan:<YYYY-MM-DD>`; схему базы не трогаем. Секретов здесь нет. */
import { SHORT_NAP_MIN } from './bands.ts'
import { db } from './db.ts'
import {
  PlanInputError,
  buildPlanWithBasis,
  compensate,
  dayAnchors,
  localDayKey,
  planInputError,
  rebuildDayTail,
  travelShift,
  type Anchors,
  type Block,
  type Entry,
  type PlanInput,
  type WakeWindow,
} from './engine.ts'
import type { ChildSettings, SleepRow } from './model.ts'

export type DayPlanChoice =
  | { readonly kind: 'compensation'; readonly reason: 'sooner-nap' | 'earlier-bedtime'; readonly shortNapIndex: number; readonly label: string }
  | { readonly kind: 'travel'; readonly from: number; readonly minutes: number; readonly label: string }
  | { readonly kind: 'skip-nap'; readonly at: number; readonly label: string }

export type DayPlan = {
  blocks: Block[]
  wakeWindow: WakeWindow
  /** Базовый план без решения — для выбора компенсации и «не спал». */
  base: Block[]
  choice: DayPlanChoice | null
  day: string
}

const keyFor = (day: string) => `dayPlan:${day}`

export async function readDayPlanChoice(day: string): Promise<DayPlanChoice | null> {
  try {
    const row = await db.settings.get(keyFor(day))
    if (!row) return null
    const parsed = JSON.parse(row.value) as unknown
    return isChoice(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function writeDayPlanChoice(day: string, choice: DayPlanChoice | null): Promise<void> {
  if (choice === null) {
    await db.settings.delete(keyFor(day))
    return
  }
  await db.settings.put({ key: keyFor(day), value: JSON.stringify(choice) })
}

const isChoice = (v: unknown): v is DayPlanChoice => {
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

// Перестраивать остаток можно только от последнего записанного сна.
// Иначе старая поправка затрёт новый факт прогнозом, а короткий блок
// прогноза сам по себе ошибочно предложит компенсацию.
export function shortNapIndex(base: readonly Block[], anchors: Anchors | null): number {
  const last = anchors?.blocks.filter((a) => a.kind === 'nap' && a.minutes > 0).at(-1)
  if (!last || last.minutes >= SHORT_NAP_MIN) return -1
  return base.filter((b) => b.kind === 'nap' && b.minutes > 0)
    .findIndex((b) => b.start === last.start && b.minutes === last.minutes)
}

export type ResolveResult =
  | { readonly ok: true; readonly plan: DayPlan }
  | { readonly ok: false; readonly reason: string }

/** Собрать план: базовый по фактам + решение родителя. Любая невозможность —
 *  `{ ok: false, reason }` с русским текстом, никогда не битый план. */
export function resolveDayPlan(input: PlanInput, choice: DayPlanChoice | null, nowMs: number): ResolveResult {
  const reason = planInputError(input)
  if (reason) return { ok: false, reason }
  let built: ReturnType<typeof buildPlanWithBasis>
  try {
    built = buildPlanWithBasis(input)
  } catch (e) {
    return { ok: false, reason: e instanceof PlanInputError ? e.reason : 'не удалось построить план' }
  }
  const { blocks: base, wakeWindow } = built
  const day = localDayKey(nowMs)
  const fallback: ResolveResult = { ok: true, plan: { blocks: base, base, wakeWindow, choice: null, day } }
  if (choice === null) return fallback

  switch (choice.kind) {
    case 'compensation': {
      const anchors = input.anchors === undefined ? dayAnchors(input.history, input.at) : input.anchors
      if (shortNapIndex(base, anchors) !== choice.shortNapIndex) return fallback
      const options = compensate(input, base, choice.shortNapIndex)
      const picked = options.find((o) => o.reason === choice.reason)
      // Вариант исчез (сон уже не короткий / отбой раньше стал невозможен):
      // решение больше не применимо, показываем базовый план без него.
      if (!picked) return fallback
      return { ok: true, plan: { blocks: picked.plan, base, wakeWindow, choice, day } }
    }
    case 'travel': {
      // После изменения подъёма/отбоя сохранённый выезд может оказаться
      // за пределами дня. Это не повод терять весь план и будильники.
      let blocks: Block[]
      try {
        blocks = travelShift(base, choice.from, choice.minutes)
      } catch (error) {
        if (error instanceof PlanInputError) return fallback
        throw error
      }
      // После последнего дневного сна travelShift возвращает копию базы.
      if (blocks.length === base.length && blocks.every((b, i) =>
        b.start === base[i]!.start && b.kind === base[i]!.kind && b.minutes === base[i]!.minutes
      )) return fallback
      return { ok: true, plan: { blocks, base, wakeWindow, choice, day } }
    }
    case 'skip-nap': {
      // «Не спал» (ТЗ §3): помечаем только ещё НЕ случившийся плановый сон.
      // Уже записанный факт пропустить нельзя — это часть истории.
      const nap = base.find((b) => b.kind === 'nap' && b.minutes > 0 && b.start === choice.at)
      const nowMin = minutesOfDay(nowMs)
      if (!nap || nap.start <= nowMin) return fallback
      // Хвост пересобирается движком с числом снов на один меньше: пропущенный
      // сон не возвращается, окно перед следующим сном не растягивается
      // искусственно, фантомного сна нет. Если после точки ничего не влезает —
      // решение больше не применимо, показываем базовый план.
      const after = base.filter((b) => b.kind === 'nap' && b.minutes > 0 && b.start >= choice.at).length
      const tail = rebuildDayTail(base, choice.at, after - 1)
      if (!tail) return fallback
      return { ok: true, plan: { blocks: tail, base, wakeWindow, choice, day } }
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
