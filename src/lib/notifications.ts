/** Нативные будильники режима (фаза 3, Android).
 *
 *  Разделено на два слоя:
 *  - чистая планировщица `planNotifications(snapshot, nowMs)` — считает, какие
 *    уведомления должны висеть прямо сейчас, без единого вызова плагина;
 *  - граница с плагином (`requestNotificationAccess`, `reconcileNotifications`,
 *    `cancelNotifications`) — только применяет этот список.
 *
 *  Правила из ТЗ §8: 75 % окна — предупреждение, минимум окна — «пора
 *  укладывать», выше максимума — «укладывайте сейчас», пробуждение — только
 *  если включено. Каждое выключается отдельно. Тихие часы гасят звук и
 *  вибрацию. Тон нейтральный, в тексте цифра; никаких обещаний и диагнозов.
 *
 *  Про разрешение: плагин сам умеет спрашивать POST_NOTIFICATIONS и открывать
 *  экран «Будильники и напоминания» при `schedule()`. Поэтому авто-перестановка
 *  никогда не зовёт `schedule()` с точными будильниками, пока прав не выдано:
 *  сначала читаем состояние (`checkPermissions`,
 *  `checkExactNotificationSetting`), и только явное действие родителя зовёт
 *  `requestPermissions` / `changeExactNotificationSetting`.
 */
import { Capacitor } from '@capacitor/core'
import { LocalNotifications, type Channel } from '@capacitor/local-notifications'
import { childAgeError, correctedAgeDays } from '@rezhim/core/age.ts'
import { GRID, bandFor, median } from '@rezhim/core/bands.ts'
import { cycleMode, localDayFloor, minutesSinceLocalMidnight, nextSleep, type Entry } from '@rezhim/core/engine.ts'
import type { ChildSettings, SleepRow, Snapshot } from '@rezhim/core/model.ts'

const MS_MIN = 60_000
const MS_DAY = 86_400_000
/** Доля окна, на которой звучит первое предупреждение (ТЗ §8). */
const EARLY_RATIO = 0.75
/** Сколько суток планируем вперёд; дальше план всё равно пересобирается. */
export const HORIZON_DAYS = 2
/** Столько запаса просим у момента: ставить будильник в прошлое бессмысленно. */
const MIN_LEAD_MS = 30_000

/** Единый именованный контракт порогов укладывания для native, UI и сервера.
 *  Раньше native считал «минимум окна = windowMin, максимум = corridor.hi»
 *  (150/180), а движок и экран «Сейчас» — `nextSleep` (ideal 150, latest 165):
 *  одинаковые подписи, разные числа. Теперь все берут отсюда.
 *
 *  - `early`  — 75 % окна (ТЗ §8), отдельное правило, в `nextSleep` его нет;
 *  - `ideal` / `earliest` / `latest` — ровно то, что даёт движок (`nextSleep`):
 *    ideal = якорь + окно, earliest/latest = ideal ∓ 15 мин. */
export type SettleDeadlines = {
  /** Окно бодрствования, мин. */
  windowMin: number
  /** Предупреждение «через N мин», мин от якоря. */
  early: number
  /** «Пора укладывать», мин от якоря. */
  ideal: number
  /** «Укладывайте сейчас», мин от якоря. */
  latest: number
  regression: boolean
}

export function settleDeadlines(child: ChildSettings, history: readonly Entry[], anchorMs: number): SettleDeadlines {
  // Возраст и историю движок смотрит в точке якоря — как и раньше делал планировщик.
  const anchorMin = minutesSinceLocalMidnight(anchorMs, localDayFloor(anchorMs))
  const settle = nextSleep(anchorMin, anchorMin, child, history, anchorMs)
  return {
    windowMin: settle.windowMin,
    early: snap(settle.windowMin * EARLY_RATIO),
    ideal: settle.ideal - anchorMin,
    latest: settle.latest - anchorMin,
    regression: settle.regression,
  }
}

export type NotificationStatus = {
  /** Плагин и платформа вообще способны планировать локальные будильники. */
  available: boolean
  /** POST_NOTIFICATIONS: `prompt` — ещё не спрашивали, спросить можно. */
  permission: 'granted' | 'denied' | 'prompt' | 'unsupported'
  /** Разрешены ли точные будильники («Будильники и напоминания»). */
  exact: boolean
  /** Человекочитаемое состояние по-русски; говорит правду о деградации. */
  message: string
}

export type AlertKind = 'early' | 'settle' | 'late' | 'wake'

export type PlannedAlert = {
  id: number
  kind: AlertKind
  /** Абсолютный момент срабатывания, мс эпохи. */
  at: number
  /** Попадает в тихие часы → без звука и вибрации. */
  quiet: boolean
  title: string
  body: string
}

/** Каналы создаём заранее: на Android звук и вибрация принадлежат каналу,
 *  а их настройки после создания не меняются. */
export const CHANNEL_ALERT = 'rezhim-alert'
export const CHANNEL_QUIET = 'rezhim-quiet'

/** Стабильные id: один слот на (вид уведомления, сутки горизонта).
 *  Перестановка плана всегда отменяет свои id и ставит заново — идемпотентно. */
const ID_BASE: Record<AlertKind, number> = { early: 1000, settle: 2000, late: 3000, wake: 4000 }
const ALERT_KINDS: readonly AlertKind[] = ['early', 'settle', 'late', 'wake']

/** Все id, которыми владеет этот модуль. Чужие уведомления не трогаем. */
export const OWN_IDS: readonly number[] = ALERT_KINDS.flatMap((kind) =>
  Array.from({ length: HORIZON_DAYS }, (_, day) => ID_BASE[kind] + day),
)

const idFor = (kind: AlertKind, day: number): number => ID_BASE[kind] + day
const snap = (minutes: number): number => Math.round(minutes / GRID) * GRID
const toMinutes = (hhmm: string): number => {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm)
  return m ? Number(m[1]) * 60 + Number(m[2]) : Number.NaN
}

/** Тихие часы, включая переход через полночь (22:00–07:00).
 *  Сравниваем часы настенных часов (`getHours`/`getMinutes`), а не минуты от
 *  полуночи: на переходе DST сутки длиннее или короче 24 ч, и «elapsed minutes»
 *  съезжает на час. */
export function inQuietHours(child: ChildSettings, atMs: number): boolean {
  const start = toMinutes(child.quietStart)
  const end = toMinutes(child.quietEnd)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false
  const d = new Date(atMs)
  const now = d.getHours() * 60 + d.getMinutes()
  return start < end ? now >= start && now < end : now >= start || now < end
}

/** Начало локальных суток `d` дней спустя с учётом перехода через DST. */
function dayFloorPlus(dayFloor: number, days: number): number {
  if (days === 0) return dayFloor
  const d = new Date(dayFloor)
  d.setDate(d.getDate() + days)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Момент «hh:mm следующих календарных суток» от `dayFloor` через
 *  `Date.setHours`: на переходе DST 07:00 остаётся 07:00 настенных часов,
 *  а не 07:00 ± час. */
function wallClockAt(dayFloor: number, minutes: number): number {
  const d = new Date(dayFloor)
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0)
  return d.getTime()
}

/** Считает возраст и историю так, как их видит движок: только законченный сон,
 *  и только уже случившийся — записи из будущего якорем не становятся. */
function historyOf(sleeps: readonly SleepRow[], nowMs: number): Entry[] {
  const out: Entry[] = []
  for (const s of sleeps) {
    if (s.deletedAt !== null || s.endAt === null) continue
    const start = Date.parse(s.startAt)
    const end = Date.parse(s.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    if (start > nowMs || end > nowMs) continue
    out.push({ startAt: s.startAt, endAt: s.endAt, kind: s.kind })
  }
  return out
}

/** Конец последнего законченного сна, который уже случился (`end <= now`).
 *  Будущие записи — не якорь: они не двигают окно и не гасят эскалацию. */
const lastCompletedEnd = (sleeps: readonly SleepRow[], nowMs: number): number | null => {
  let best: number | null = null
  for (const s of sleeps) {
    if (s.deletedAt !== null || s.endAt === null) continue
    const start = Date.parse(s.startAt)
    const end = Date.parse(s.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    if (start > nowMs || end > nowMs) continue
    if (best === null || end > best) best = end
  }
  return best
}

/** Идущий сон: конец не поставлен, старт уже случился. Берём самый свежий старт.
 *
 *  Два открытых сна — это конфликт двух родителей (оба нажали «спит» до синка).
 *  Произвольный «самый свежий» выбирать нельзя: будильник «пора будить» по
 *  чужому сону — ложный. В этом случае возвращаем null, а `sleepConflict`
 *  даёт текст для UI; эскалация укладывания тоже молчит, пока не разрешили. */
export function openSleeps(sleeps: readonly SleepRow[], nowMs: number): SleepRow[] {
  const out: SleepRow[] = []
  for (const s of sleeps) {
    if (s.deletedAt !== null || s.endAt !== null) continue
    const start = Date.parse(s.startAt)
    if (!Number.isFinite(start) || start > nowMs) continue
    out.push(s)
  }
  return out.sort((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt))
}

export const SLEEP_CONFLICT_TEXT = 'два незакрытых сна — так бывает, когда оба родителя нажали «спит». Закройте лишний в журнале, и будильники вернутся.'

export function sleepConflict(snapshot: Snapshot, nowMs: number = Date.now()): boolean {
  return openSleeps(snapshot.sleeps, nowMs).length > 1
}

const runningSleep = (sleeps: readonly SleepRow[], nowMs: number): SleepRow | null => {
  const open = openSleeps(sleeps, nowMs)
  return open.length === 1 ? open[0]! : null
}

/** Сколько этот сон обычно длится: ночь — середина возрастной нормы,
 *  дневной — суточная норма дневного сна, поделённая на число снов. */
function expectedSleepMin(kind: SleepRow['kind'], atMs: number, child: ChildSettings): number {
  const band = bandFor(correctedAgeDays(child, atMs))
  if (kind === 'night') return median(band.nightMin, band.nightMax)
  const naps = Math.max(1, Math.round((band.napsMin + band.napsMax) / 2))
  return Math.max(GRID, Math.round(median(band.dayMin, band.dayMax) / naps / GRID) * GRID)
}

/** План суток движка — чтобы пробуждение считалось по концу текущего
 *  планового сна, а не по среднему по полосе (ТЗ §8: «пробуждение по плану»). */
export type PlannedNap = { readonly start: number; readonly minutes: number; readonly kind: 'wake' | 'nap' | 'feed' | 'night' }

/**
 * Какие будильники должны висеть в момент `nowMs`. Чистая функция: плагина не
 * видит, потому именно она покрывается тестами на дедлайны, таймзоны, wrap
 * тихих часов и флаги.
 *
 * Якорь — конец последнего законченного сна, который уже случился. Пока сон
 * идёт, эскалацию укладывания не планируем (будильник «пора укладывать» внутри
 * идущего сна — мусор), зато планируем пробуждение: по концу текущего
 * планового сна, если план передан, иначе — по ожидаемой длительности.
 * Записи из будущего якорем не являются и эскалацию не подавляют.
 */
export function planNotifications(snapshot: Snapshot, nowMs: number = Date.now(), plan: readonly PlannedNap[] = []): PlannedAlert[] {
  return planWith(snapshot, nowMs, plan, true)
}

/** Та же картина (тот же `nowMs`: тот же якорь, тот же идущий сон, те же флаги),
 *  но без grace-фильтра «не ближе 30 с». Нужна только чтобы отличить «сигнал
 *  исчез, потому что вот-вот прозвучит» от «сигнал исчез, потому что мир
 *  изменился» (N6). Сдвигать `nowMs` назад нельзя: только что начавшийся сон
 *  оказался бы «ещё не начавшимся». */
function planWithoutGrace(snapshot: Snapshot, nowMs: number, plan: readonly PlannedNap[]): PlannedAlert[] {
  return planWith(snapshot, nowMs, plan, false)
}

function planWith(snapshot: Snapshot, nowMs: number, plan: readonly PlannedNap[], applyGrace: boolean): PlannedAlert[] {
  const child = snapshot.child
  if (childAgeError(child, nowMs) !== null) return []

  const history = historyOf(snapshot.sleeps, nowMs)
  const lastWake = lastCompletedEnd(snapshot.sleeps, nowMs)
  const running = runningSleep(snapshot.sleeps, nowMs)
  const rise = toMinutes(child.riseTime)
  const today = localDayFloor(nowMs)
  const horizonEnd = nowMs + HORIZON_DAYS * MS_DAY
  const out: PlannedAlert[] = []

  // Два незакрытых сна (конфликт родителей): какие бы будильники мы ни поставили,
  // один из них будет про чужой сон. Молчим до разрешения конфликта — текст
  // для UI даёт `SLEEP_CONFLICT_TEXT`.
  if (sleepConflict(snapshot, nowMs)) return []

  for (let day = 0; day < HORIZON_DAYS; day++) {
    const dayFloor = dayFloorPlus(today, day)
    // Сегодня якорь фактический, дальше — желаемый подъём из настроек
    // (07:00 настенных часов следующих суток, без сдвига на DST).
    const anchor = day === 0 && lastWake !== null ? lastWake : Number.isFinite(rise) ? wallClockAt(dayFloor, rise) : null
    if (anchor === null) continue
    // Окно и пороги — на якорь: возраст и обучение движок смотрит в этой точке.
    // Единственный источник чисел — `settleDeadlines` (та же `nextSleep`, что и на экране «Сейчас»).
    const d = settleDeadlines(child, history, anchor)
    const { windowMin } = d

    const wanted: Array<{ kind: AlertKind; at: number; title: string; body: string }> = []
    if (!running) {
      const earlyAt = anchor + d.early * MS_MIN
      const settleAt = anchor + d.ideal * MS_MIN
      const lateAt = anchor + d.latest * MS_MIN
      if (child.notifications.early) {
        const lead = Math.max(0, d.ideal - d.early)
        wanted.push({
          kind: 'early',
          at: earlyAt,
          title: `Через ${lead} мин — укладывание`,
          body: `окно бодрствования ${windowMin} мин — это ориентир, не цель`,
        })
      }
      if (child.notifications.settle) {
        wanted.push({
          kind: 'settle',
          at: settleAt,
          title: 'Пора укладывать',
          body: `бодрствование ${windowMin} мин — обычно пора начинать укладывать`,
        })
      }
      if (child.notifications.late) {
        wanted.push({
          kind: 'late',
          at: lateAt,
          title: 'Укладывайте сейчас',
          body: `бодрствование ${d.latest} мин — обычно это уже за пределами окна`,
        })
      }
    }

    for (const w of wanted) {
      if ((applyGrace && w.at <= nowMs + MIN_LEAD_MS) || w.at > horizonEnd) continue
      out.push({ id: idFor(w.kind, day), kind: w.kind, at: w.at, quiet: inQuietHours(child, w.at), title: w.title, body: w.body })
    }
  }

  // Пробуждение: только по идущему сну и только если включено (ТЗ §8).
  if (running && child.notifications.wake) {
    const start = Date.parse(running.startAt)
    // Авторитетный конец — текущий плановый сон, в который попал старт. План
    // лежит в минутах от полуночи, поэтому переводим старт в те же координаты.
    const startMin = minutesSinceLocalMidnight(start, localDayFloor(start))
    const planned = plan.find((b) => b.kind !== 'wake' && b.kind !== 'feed' && b.minutes > 0 && startMin >= b.start - GRID && startMin < b.start + b.minutes)
    const expected = planned ? planned.start + planned.minutes - startMin : expectedSleepMin(running.kind, start, child)
    const at = start + expected * MS_MIN
    if (at > nowMs && at <= horizonEnd) {
      const day = Math.round((localDayFloor(at) - today) / MS_DAY)
      if (day >= 0 && day < HORIZON_DAYS) {
        out.push({
          id: idFor('wake', day),
          kind: 'wake',
          at,
          quiet: inQuietHours(child, at),
          title: 'Пора будить',
          body: `сон по плану около ${expected} мин — можно разбудить мягко`,
        })
      }
    }
  }

  return out.sort((a, b) => a.at - b.at)
}

/** Новорождённый: часового расписания нет, но окна считаются и уведомления
 *  остаются на усмотрение родителя (ТЗ §5.6). */
export function isCycleMode(snapshot: Snapshot, nowMs: number = Date.now()): boolean {
  return cycleMode(snapshot.child, nowMs)
}

/* ------------------------------------------------------ граница с плагином */

const isNative = (): boolean => {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
  } catch {
    return false
  }
}

/** Что реально висит в плагине прямо сейчас: id → момент. Наполняется после
 *  успешного `schedule`, чистится после `cancel`. Нужно, чтобы повторная
 *  перестановка не теряла сигнал, который вот-вот должен прозвучать (N5). */
let scheduledNow: ReadonlyMap<number, number> = new Map()
/** Последний отданный плагину набор: id → полное описание, чтобы имминентный
 *  сигнал можно было перенести с тем же текстом и каналом. */
const lastPlanned = new Map<number, PlannedAlert>()

/** Единая сериализованная очередь для всего, что трогает плагин. Без неё два
 *  конкурирующих `reconcile`/`cancel` перебивают друг друга: поздний
 *  `schedule` от старого снапшота воскрешает будильники после `cancel`.
 *  Каждый вызов получает номер поколения; задача видит, что её обогнали, и
 *  останавливается до `schedule` — последний вызов всегда побеждает. */
let generation = 0
let queue: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: (mine: number, isStale: () => boolean) => Promise<T>): Promise<T> {
  const mine = ++generation
  const run = queue.then(() => task(mine, () => mine !== generation), () => task(mine, () => mine !== generation))
  queue = run.catch(() => undefined)
  return run
}

const UNSUPPORTED: NotificationStatus = {
  available: false,
  permission: 'unsupported',
  exact: false,
  message: 'Локальные будильники доступны только в приложении на Android; в браузере расчёт идёт при открытии',
}

const stateOf = (s: string): 'granted' | 'denied' | 'prompt' =>
  s === 'granted' ? 'granted' : s === 'denied' ? 'denied' : 'prompt'

/** Читаем состояние, ничего не запрашивая. */
async function readStatus(): Promise<NotificationStatus> {
  if (!isNative()) return UNSUPPORTED
  const display = (await LocalNotifications.checkPermissions()).display
  const exactState = (await LocalNotifications.checkExactNotificationSetting()).exact_alarm
  const permission = stateOf(display)
  const exact = exactState === 'granted'
  if (permission === 'granted') {
    return {
      available: true,
      permission,
      exact,
      message: exact
        ? 'Уведомления разрешены, будильники точные'
        : 'Уведомления разрешены, но точные будильники выключены — время может сдвинуться на несколько минут',
    }
  }
  return {
    available: true,
    permission,
    exact,
    message: permission === 'denied'
      ? 'Разрешение на уведомления запрещено в настройках — будильники не работают'
      : 'Разрешение на уведомления ещё не выдано',
  }
}

const CHANNELS: readonly Channel[] = [
  {
    id: CHANNEL_ALERT,
    name: 'Режим сна',
    description: 'Окна бодрствования и время укладывания',
    importance: 4,
    vibration: true,
    visibility: 1,
  },
  {
    id: CHANNEL_QUIET,
    name: 'Режим сна — тихие часы',
    description: 'Те же события без звука и вибрации',
    importance: 2,
    vibration: false,
    visibility: 1,
  },
]

/** createChannel на вебе бросает «unimplemented» — поэтому тихо проглатываем.
 *  На Android повторный вызов с тем же id идемпотентен и не трогает настройки,
 *  которые уже поменял пользователь, так что кэшировать нечего. */
async function ensureChannels(): Promise<void> {
  if (!isNative()) return
  for (const channel of CHANNELS) {
    try {
      await LocalNotifications.createChannel(channel)
    } catch {
      /* канал уже существует или платформа не поддерживает — не критично */
    }
  }
}

/** Отменяем только свои id: чужие уведомления приложения не задеваем. */
async function cancelOwn(): Promise<void> {
  if (!isNative()) return
  try {
    await LocalNotifications.cancel({ notifications: OWN_IDS.map((id) => ({ id })) })
  } catch {
    /* нечего отменять */
  }
  try {
    await LocalNotifications.removeDeliveredNotificationsById({ ids: [...OWN_IDS] })
  } catch {
    /* показанных не было */
  }
  scheduledNow = new Map()
}

/** Явное действие родителя: спросить POST_NOTIFICATIONS. Только по жесту. */
export async function requestNotificationAccess(): Promise<NotificationStatus> {
  if (!isNative()) return UNSUPPORTED
  const asked = await LocalNotifications.requestPermissions()
  const permission = stateOf(asked.display)
  await ensureChannels()
  const exactState = (await LocalNotifications.checkExactNotificationSetting()).exact_alarm
  const exact = exactState === 'granted'
  if (permission !== 'granted') {
    return {
      available: true,
      permission,
      exact,
      message: 'Разрешение на уведомления не выдано — без него будильники не придут',
    }
  }
  return {
    available: true,
    permission,
    exact,
    message: exact
      ? 'Уведомления разрешены, будильники точные'
      : 'Уведомления разрешены. Точные будильники не включены — время может сдвинуться на несколько минут',
  }
}

/** Явное действие родителя: открыть системный экран «Будильники и напоминания».
 *  Автоматическая перестановка сюда не заходит никогда. */
export async function requestExactAlarms(): Promise<NotificationStatus> {
  if (!isNative()) return UNSUPPORTED
  const asked = await LocalNotifications.changeExactNotificationSetting()
  const exact = asked.exact_alarm === 'granted'
  const base = await readStatus()
  return {
    ...base,
    exact,
    message: exact
      ? 'Точные будильники разрешены'
      : 'Точные будильники не разрешены — уведомления могут приходить с задержкой',
  }
}

/** Привести висящие будильники в соответствие снапшоту. Разрешений не спрашивает.
 *
 *  Все вызовы сериализованы: пока один `reconcile` ждёт плагин, второй не
 *  начинает. Отмена и более свежий снапшот всегда побеждают: задача, которую
 *  обогнали, не ставит будильники. Имминентный сигнал (≤ 30 с), который уже
 *  стоит у плагина и не попал в новый план только из-за grace, переносится —
 *  иначе повторная перестановка за 15 с до «пора укладывать» его теряет. */
export function reconcileNotifications(snapshot: Snapshot, nowMs: number = Date.now(), plan: readonly PlannedNap[] = []): Promise<NotificationStatus> {
  return enqueue(async (_mine, isStale) => {
    // Пока ждали очереди — нас уже обогнал более свежий вызов: молча выходим.
    if (isStale()) {
      return { available: true, permission: 'granted', exact: false, message: 'Перестановка отменена: применён более свежий план' }
    }
    const status = await readStatus()
    if (isStale()) {
      return { ...status, message: 'Перестановка отменена: применён более свежий план' }
    }
    // Снимаем прежние будильники. Имминентный сигнал (≤ 30 с, уже стоит у
    // плагина) переносим ТОЛЬКО если он исчез из нового плана исключительно
    // из-за grace: тот же якорь, тот же момент, тот же текст, те же флаги и
    // то же состояние сна. Если родитель выключил флаг, начался сон или
    // сдвинулось окно — сигнал семантически другой, и он снимается вместе с
    // остальными (N6): «раннее укладывание» не должно звучать внутри сна.
    const imminent: PlannedAlert[] = []
    const wanted = planNotifications(snapshot, nowMs, plan)
    const withoutGrace = planWithoutGrace(snapshot, nowMs, plan)
    for (const [id, at] of scheduledNow) {
      const known = lastPlanned.get(id)
      if (!known || !(at > nowMs && at <= nowMs + MIN_LEAD_MS) || wanted.some((a) => a.id === id)) continue
      const fresh = withoutGrace.find((a) => a.id === id)
      if (!fresh || fresh.at !== known.at || fresh.title !== known.title || fresh.body !== known.body || fresh.quiet !== known.quiet) continue
      imminent.push({ ...known, at })
    }
    await cancelOwn()
    // Пока отменяли по плагину, нас мог обогнать cancel или свежий снапшот:
    // тогда после их отмены ничего не ставим — иначе воскресим снятое.
    if (isStale()) {
      return { ...status, message: 'Перестановка отменена: применён более свежий план' }
    }
    if (!status.available) return status
    if (status.permission !== 'granted') {
      return { ...status, message: `${status.message}; будильники сняты, новых нет` }
    }

    const merged = [...wanted, ...imminent].sort((a, b) => a.at - b.at)
    if (merged.length === 0) {
      return { ...status, message: 'Будильников не требуется — по текущему сну ставить нечего' }
    }

    await ensureChannels()
    if (isStale()) {
      return { ...status, message: 'Перестановка отменена: применён более свежий план' }
    }
    try {
      const result = await LocalNotifications.schedule({
        notifications: merged.map((alert) => ({
          id: alert.id,
          title: alert.title,
          body: alert.body,
          schedule: { at: new Date(alert.at), allowWhileIdle: true },
          channelId: alert.quiet ? CHANNEL_QUIET : CHANNEL_ALERT,
          // Точность просим только когда право уже выдано: иначе плагин сам
          // открывает системный экран настроек, а это не жест родителя.
          isExactNotification: status.exact,
          isExactMandatory: false,
        })),
      })
      scheduledNow = new Map(merged.map((a) => [a.id, a.at] as const))
      for (const a of merged) lastPlanned.set(a.id, a)
      // Плагин сам сообщает, что часть ушла неточной; к этому добавляется
      // уже известное нам отсутствие права — статус обязан быть честным.
      const degraded = result.warning !== undefined || !status.exact
      return {
        ...status,
        exact: status.exact && result.warning === undefined,
        message: degraded
          ? `Поставлено ${merged.length} уведомлений, но точные будильники не разрешены — время может сдвинуться`
          : `Поставлено ${merged.length} уведомлений${isCycleMode(snapshot, nowMs) ? '; до 8 недель окна — ориентир, расписания нет' : ''}`,
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      return { ...status, message: `Не удалось поставить уведомления: ${reason}` }
    }
  })
}

/** Снять всё, что поставил этот модуль. Идёт в общей очереди; выигрывает у
 *  любого `reconcile`, который начал раньше. */
export function cancelNotifications(): Promise<NotificationStatus> {
  return enqueue(async () => {
    const status = await readStatus()
    await cancelOwn()
    return { ...status, message: 'Все уведомления режима сняты' }
  })
}
