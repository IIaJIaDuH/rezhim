/** Общий план суток: одно состояние для экрана «План» и для уведомлений.
 *
 *  Раньше выбор родителя («следующий сон раньше», «выезд») жил в `useState`
 *  экрана «План»: уход с вкладки его терял, а глобальный рантайм уведомлений
 *  его не видел и ставил будильники по другому плану. Теперь выбор —
 *  **сохраняемое решение**, а сам план всегда пересобирается из фактов
 *  (`@rezhim/core/plan.ts`, общий с сервером):
 *
 *  - храним не блоки, а решение `{ kind, label, … }` на локальную дату;
 *  - решение прошлой даты игнорируется и не показывается.
 *
 *  Хранилище — та же таблица `settings` (ключ/значение) с ключом
 *  `dayPlan:<YYYY-MM-DD>`; схему базы не трогаем. Секретов здесь нет. */
import { db } from './db.ts'
import { isDayPlanChoice, type DayPlanChoice } from '@rezhim/core/plan.ts'

export {
  PlanInputError,
  dayAnchorsOf,
  historyOf,
  planInputOf,
  resolveDayPlan,
  type DayPlan,
  type DayPlanChoice,
  type ResolveResult,
} from '@rezhim/core/plan.ts'

const keyFor = (day: string) => `dayPlan:${day}`

export async function readDayPlanChoice(day: string): Promise<DayPlanChoice | null> {
  try {
    const row = await db.settings.get(keyFor(day))
    if (!row) return null
    const parsed = JSON.parse(row.value) as unknown
    return isDayPlanChoice(parsed) ? parsed : null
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
