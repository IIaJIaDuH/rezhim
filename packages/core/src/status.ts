/** Состояние дня «сейчас»: спит или бодрствует, сколько, окно бодрствования,
 *  когда укладывать. Один расчёт для экрана «Сейчас» и для ассистента (MCP):
 *  раньше эта логика жила прямо в компоненте и не могла быть переиспользована.
 *
 *  Все «часы суток» — локальные (часы устройства или часовой пояс семьи на
 *  сервере). Окна считает только движок: `windowFor` / `nextSleep` / `cycleMode`. */
import { correctedAgeDays } from './age.ts'
import { bandFor, type Band } from './bands.ts'
import { cycleMode, nextSleep, windowFor, type Entry, type SettleWindow } from './engine.ts'
import type { ChildSettings, DiaperRow, FeedRow, SleepRow, Snapshot } from './model.ts'
import { historyOf } from './plan.ts'
import { isFutureDay, minutesOfDayLocal, minutesOnTodayAxis, parseHHMM } from './time.ts'

/** Почему состояние ещё не считается — экраны показывают пустое состояние. */
export type StatusBlocker = 'no-profile' | 'no-birth-date' | 'not-born-yet'

export type DayStatus = {
  readonly child: ChildSettings
  readonly band: Band
  /** Скорректированный возраст в днях (для недоношенных — от ПДР). */
  readonly ageDays: number
  /** До 8 недель расписания нет — только цикл «поел → бодрствует → засыпает». */
  readonly newborn: boolean
  /** Незакрытый сон — ребёнок спит. */
  readonly running: SleepRow | null
  /** Законченные сны — вход движка. */
  readonly history: readonly Entry[]
  /** Начало текущего состояния: засыпание (если спит) или последнее пробуждение. */
  readonly sinceMs: number
  /** Сколько минут длится текущее состояние. */
  readonly elapsedMin: number
  /** Окно бодрствования по возрасту и истории, мин. */
  readonly windowMin: number
  /** Доля окна, прошедшая с пробуждения (0…1+). Во сне — 0. */
  readonly windowProgress: number
  /** Когда укладывать: минуты на оси «сегодня» (за 1440 — завтра). */
  readonly settle: SettleWindow
  /** Тип сна по умолчанию для кнопки «Заснул»: ночь между отбоем и подъёмом. */
  readonly suggestedKind: 'nap' | 'night'
  readonly lastFeed: FeedRow | null
  readonly lastDiaper: DiaperRow | null
}

const latest = <T extends { at: string; deletedAt: string | null }>(rows: readonly T[]): T | null =>
  rows.reduce<T | null>((acc, r) => (r.deletedAt === null && (!acc || Date.parse(r.at) > Date.parse(acc.at)) ? r : acc), null)

/** Последнее пробуждение не позже «сейчас»; нет — null. */
export function lastWakeMs(sleeps: readonly SleepRow[], now: number): number | null {
  let best = Number.NaN
  for (const s of sleeps) {
    if (s.deletedAt !== null || s.endAt === null) continue
    const ms = Date.parse(s.endAt)
    if (Number.isFinite(ms) && ms <= now && (!Number.isFinite(best) || ms > best)) best = ms
  }
  return Number.isFinite(best) ? best : null
}

/** Ночь ли сейчас по подъёму/отбою ребёнка. */
export function isNightNow(child: Pick<ChildSettings, 'bedtime' | 'riseTime'>, now: number): boolean {
  const minutes = minutesOfDayLocal(now)
  const bed = parseHHMM(child.bedtime)
  const rise = parseHHMM(child.riseTime)
  return Number.isFinite(bed) && Number.isFinite(rise) ? minutes >= bed || minutes < rise : false
}

export function statusBlocker(snapshot: Snapshot | null, now: number): StatusBlocker | null {
  if (!snapshot || !snapshot.child) return 'no-profile'
  if (!snapshot.child.birthAt) return 'no-birth-date'
  if (isFutureDay(snapshot.child.birthAt, now)) return 'not-born-yet'
  return null
}

/** Состояние дня; `null`, если профиль не позволяет считать (см. `statusBlocker`). */
export function dayStatus(snapshot: Snapshot | null, now: number): DayStatus | null {
  if (statusBlocker(snapshot, now) !== null || !snapshot) return null
  const child = snapshot.child
  const sleeps = snapshot.sleeps.filter((s) => s.deletedAt === null)
  const running = sleeps.find((s) => s.endAt === null) ?? null
  const history = historyOf(sleeps)
  const ageDays = correctedAgeDays(child, now)
  // Нет ни одного пробуждения — считаем от «сейчас», как раньше на экране.
  const sinceMs = running ? Date.parse(running.startAt) : (lastWakeMs(sleeps, now) ?? now)
  const elapsedMin = Math.max(0, (now - sinceMs) / 60_000)
  const windowMin = windowFor(child, now, history)
  const settle = nextSleep(minutesOfDayLocal(now), minutesOnTodayAxis(now, sinceMs), child, history, now)
  return {
    child,
    band: bandFor(ageDays),
    ageDays,
    newborn: cycleMode(child, now),
    running,
    history,
    sinceMs,
    elapsedMin,
    windowMin,
    windowProgress: running || windowMin <= 0 ? 0 : elapsedMin / windowMin,
    settle,
    suggestedKind: isNightNow(child, now) ? 'night' : 'nap',
    lastFeed: latest(snapshot.feeds),
    lastDiaper: latest(snapshot.diapers),
  }
}
