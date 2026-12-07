import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CHILD, type ChildSettings, type SleepRow, type Snapshot } from '@rezhim/core/model.ts'

/* Плагин подменяем целиком: тесты проверяют планировщицу и границу,
 * а не настоящий Android. */
const plugin = vi.hoisted(() => ({
  isNative: true,
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  checkExactNotificationSetting: vi.fn(),
  changeExactNotificationSetting: vi.fn(),
  createChannel: vi.fn(),
  schedule: vi.fn(),
  cancel: vi.fn(),
  removeDeliveredNotificationsById: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => plugin.isNative,
    getPlatform: () => (plugin.isNative ? 'android' : 'web'),
  },
}))

vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    checkPermissions: (...a: unknown[]) => plugin.checkPermissions(...a),
    requestPermissions: (...a: unknown[]) => plugin.requestPermissions(...a),
    checkExactNotificationSetting: (...a: unknown[]) => plugin.checkExactNotificationSetting(...a),
    changeExactNotificationSetting: (...a: unknown[]) => plugin.changeExactNotificationSetting(...a),
    createChannel: (...a: unknown[]) => plugin.createChannel(...a),
    schedule: (...a: unknown[]) => plugin.schedule(...a),
    cancel: (...a: unknown[]) => plugin.cancel(...a),
    removeDeliveredNotificationsById: (...a: unknown[]) => plugin.removeDeliveredNotificationsById(...a),
  },
}))

import {
  CHANNEL_ALERT,
  CHANNEL_QUIET,
  OWN_IDS,
  cancelNotifications,
  inQuietHours,
  isCycleMode,
  planNotifications,
  reconcileNotifications,
  requestExactAlarms,
  requestNotificationAccess,
  settleDeadlines,
  sleepConflict,
  SLEEP_CONFLICT_TEXT,
} from './notifications.ts'
import { nextSleep } from '@rezhim/core/engine.ts'

const MS_MIN = 60_000
const MS_DAY = 86_400_000

/** Локальное время: планировщица считает сутки по часам родителя,
 *  поэтому тесты не должны зависеть от того, в какой таймзоне идёт прогон. */
const local = (ms: number, hh: number, mm: number): number => {
  const d = new Date(ms)
  d.setHours(hh, mm, 0, 0)
  return d.getTime()
}

const child = (over: Partial<ChildSettings> = {}): ChildSettings => ({
  ...DEFAULT_CHILD,
  // 200 суток: полоса «6 месяцев» (183–214), медиана 150 мин, коридор 120–180.
  birthAt: new Date(Date.now() - 200 * MS_DAY).toISOString(),
  ...over,
})

const sleep = (startAt: number, endAt: number | null, kind: 'nap' | 'night' = 'nap'): SleepRow => ({
  id: `s-${startAt}-${endAt ?? 'run'}`,
  byMember: 'me',
  rev: 1,
  updatedAt: new Date(startAt).toISOString(),
  deletedAt: null,
  tz: 'UTC',
  startAt: new Date(startAt).toISOString(),
  endAt: endAt === null ? null : new Date(endAt).toISOString(),
  kind,
})

const snap = (c: ChildSettings, sleeps: SleepRow[]): Snapshot => ({
  child: c,
  sleeps,
  feeds: [],
  diapers: [],
})

const NOW = local(Date.now(), 10, 0)

beforeEach(() => {
  vi.clearAllMocks()
  plugin.isNative = true
  plugin.checkPermissions.mockResolvedValue({ display: 'granted' })
  plugin.requestPermissions.mockResolvedValue({ display: 'granted' })
  plugin.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: 'granted' })
  plugin.changeExactNotificationSetting.mockResolvedValue({ exact_alarm: 'granted' })
  plugin.createChannel.mockResolvedValue(undefined)
  plugin.schedule.mockResolvedValue({ notifications: [] })
  plugin.cancel.mockResolvedValue(undefined)
  plugin.removeDeliveredNotificationsById.mockResolvedValue(undefined)
})

describe('планировщица: эскалация окна', () => {
  // Окно 150 мин: 75 % → 115 мин, «пора» → 150, «сейчас» → 165 (nextSleep.latest
  // = ideal + 15, тот же контракт, что на экране «Сейчас»). Раньше native брал
  // максимум коридора (180) и расходился с движком — теперь один источник.
  // Горизонт — двое суток, поэтому сверяем конкретные id: день 0 = 1000/2000/3000.
  const byId = (plan: ReturnType<typeof planNotifications>, id: number) => plan.find((a) => a.id === id)
  const wakeAt = local(NOW, 9, 0)
  const base = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])

  it('ставит 75 %, минимум и максимум от конца последнего законченного сна', () => {
    const plan = planNotifications(base, NOW)
    expect(byId(plan, 1000)?.at).toBe(wakeAt + 115 * MS_MIN)
    expect(byId(plan, 2000)?.at).toBe(wakeAt + 150 * MS_MIN)
    expect(byId(plan, 3000)?.at).toBe(wakeAt + 165 * MS_MIN)
    expect(plan.filter((a) => a.kind !== 'wake').map((a) => a.id)).toEqual([1000, 2000, 3000, 1001, 2001, 3001])
    // Завтрашний день якорится на желаемый подъём из настроек (riseTime 07:00).
    const rise = local(NOW, 7, 0) + MS_DAY
    expect(byId(plan, 1001)?.at).toBe(rise + 115 * MS_MIN)
    expect(byId(plan, 2001)?.at).toBe(rise + 150 * MS_MIN)
  })

  it('в тексте цифра минут, тон нейтральный, без запугивания', () => {
    const plan = planNotifications(base, NOW)
    const early = byId(plan, 1000)!
    expect(early.title).toContain('35')
    expect(early.body).toContain('ориентир')
    const late = plan.find((a) => a.kind === 'late')!
    expect(late.body).toContain('обычно')
    for (const a of plan) {
      expect(a.body + a.title).not.toMatch(/угроз|под угрозой|критич|страшн|медицин|гарант/i)
    }
  })

  it('каждый переключатель выключает своё уведомление', () => {
    const onlySettle = snap(child({ notifications: { early: false, settle: true, late: false, wake: false } }), [
      sleep(wakeAt - 60 * MS_MIN, wakeAt),
    ])
    expect(planNotifications(onlySettle, NOW).map((a) => a.id)).toEqual([2000, 2001])

    const none = snap(child({ notifications: { early: false, settle: false, late: false, wake: false } }), [
      sleep(wakeAt - 60 * MS_MIN, wakeAt),
    ])
    expect(planNotifications(none, NOW)).toEqual([])
  })

  it('просроченные будильники не ставит: конец сна три дня назад — пусто', () => {
    const stale = snap(child(), [sleep(NOW - 3 * MS_DAY, NOW - 3 * MS_DAY + 40 * MS_MIN)])
    const plan = planNotifications(stale, NOW).filter((a) => a.kind !== 'wake')
    // Сегодня всё уже в прошлом; на следующий день якорь — желаемый подъём.
    for (const a of plan) expect(a.at).toBeGreaterThan(NOW)
    expect(plan.every((a) => a.at <= NOW + 2 * MS_DAY)).toBe(true)
  })

  it('id стабильны и не пересекаются между видами', () => {
    const a = planNotifications(base, NOW)
    const b = planNotifications(base, NOW + 1000)
    expect(a.map((x) => x.id)).toEqual(b.map((x) => x.id))
    expect(new Set(OWN_IDS).size).toBe(OWN_IDS.length)
    for (const x of a) expect(OWN_IDS).toContain(x.id)
  })

  it('учитывает ручную правку окна', () => {
    const manual = snap(child({ manualWindowMin: 100 }), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    const plan = planNotifications(manual, NOW)
    expect(plan.find((x) => x.kind === 'settle')!.at).toBe(wakeAt + 100 * MS_MIN)
  })
})

describe('планировщица: идущий сон', () => {
  it('пока сон идёт, эскалация укладывания не планируется', () => {
    const running = sleep(local(NOW, 9, 30), null, 'night')
    const plan = planNotifications(snap(child(), [running]), NOW)
    expect(plan.filter((a) => a.kind !== 'wake')).toEqual([])
  })

  it('идущий сон отменяет старые будильники укладывания: в плане их нет', async () => {
    const wakeAt = local(NOW, 9, 0)
    const finished = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    expect(planNotifications(finished, NOW).map((a) => a.kind)).toContain('settle')
    const nowRunning = snap(child(), [sleep(wakeAt, wakeAt), sleep(local(NOW, 9, 30), null, 'nap')])
    expect(planNotifications(nowRunning, NOW).map((a) => a.kind)).not.toContain('settle')
    await reconcileNotifications(nowRunning, NOW)
    const ids = plugin.cancel.mock.calls[0]![0].notifications.map((n: { id: number }) => n.id)
    expect(ids).toEqual(expect.arrayContaining(OWN_IDS.filter((id) => id < 4000)))
  })

  it('пробуждение планируется только при включённом флаге', () => {
    const start = local(NOW, 9, 30)
    const running = snap(child({ notifications: { early: true, settle: true, late: true, wake: true } }), [
      sleep(start, null, 'night'),
    ])
    const on = planNotifications(running, NOW)
    expect(on.map((a) => a.kind)).toEqual(['wake'])
    expect(on[0]!.at).toBeGreaterThan(start)

    const off = snap(child({ notifications: { early: true, settle: true, late: true, wake: false } }), [
      sleep(start, null, 'night'),
    ])
    expect(planNotifications(off, NOW)).toEqual([])
  })

  it('мягкое удаление не участвует в расчёте', () => {
    const wakeAt = local(NOW, 9, 0)
    const row = { ...sleep(wakeAt - 60 * MS_MIN, wakeAt), deletedAt: new Date().toISOString() }
    const plan = planNotifications(snap(child(), [row]), NOW)
    // Мягко удалённый сон не даёт якоря на сегодня; завтрашний день живёт от
    // желаемого подъёма, поэтому сегодняшних id в плане быть не должно.
    expect(plan.filter((a) => a.id === 1000 || a.id === 2000 || a.id === 3000)).toEqual([])
  })
})

describe('планировщица: тихие часы', () => {
  it('переход через полночь: 22:00–07:00', () => {
    const c = child()
    expect(inQuietHours(c, local(NOW, 23, 0))).toBe(true)
    expect(inQuietHours(c, local(NOW, 6, 59))).toBe(true)
    expect(inQuietHours(c, local(NOW, 7, 0))).toBe(false)
    expect(inQuietHours(c, local(NOW, 21, 59))).toBe(false)
  })

  it('короткие тихие часы внутри дня', () => {
    const c = child({ quietStart: '13:00', quietEnd: '15:00' })
    expect(inQuietHours(c, local(NOW, 14, 0))).toBe(true)
    expect(inQuietHours(c, local(NOW, 12, 0))).toBe(false)
  })

  it('уведомление в тихие часы помечено quiet, вне их — нет', () => {
    const wakeAt = local(NOW, 20, 0)
    const plan = planNotifications(snap(child(), [sleep(wakeAt - 30 * MS_MIN, wakeAt)]), local(NOW, 20, 30))
    const early = plan.find((a) => a.id === 1000)!
    const settle = plan.find((a) => a.id === 2000)!
    const late = plan.find((a) => a.id === 3000)!
    // 21:55 ещё не тихие часы, 22:30 и 23:00 уже.
    expect(early.at).toBe(local(NOW, 21, 55))
    expect(early.quiet).toBe(false)
    expect(settle.at).toBe(local(NOW, 22, 30))
    expect(settle.quiet).toBe(true)
    expect(late.quiet).toBe(true)
  })
})

describe('планировщица: новорождённый и некорректный ребёнок', () => {
  it('до 8 недель расписания нет, но окна считаются и уведомления на выбор родителя', () => {
    const newborn = child({ birthAt: new Date(NOW - 20 * MS_DAY).toISOString() })
    const wakeAt = local(NOW, 9, 0)
    const s = snap(newborn, [sleep(wakeAt - 30 * MS_MIN, wakeAt)])
    expect(isCycleMode(s, NOW)).toBe(true)
    expect(planNotifications(s, NOW).length).toBeGreaterThan(0)
  })

  it('без даты родов план пустой', () => {
    const s = snap(child({ birthAt: '' }), [])
    expect(planNotifications(s, NOW)).toEqual([])
  })
})

describe('граница с плагином: разрешения', () => {
  it('на вебе недоступно и ничего не вызывается', async () => {
    plugin.isNative = false
    const st = await reconcileNotifications(snap(child(), []), NOW)
    expect(st).toMatchObject({ available: false, permission: 'unsupported' })
    expect(plugin.schedule).not.toHaveBeenCalled()
    expect(plugin.cancel).not.toHaveBeenCalled()
    expect((await requestNotificationAccess()).permission).toBe('unsupported')
  })

  it('авто-перестановка никогда не запрашивает разрешения', async () => {
    plugin.checkPermissions.mockResolvedValue({ display: 'prompt' })
    const wakeAt = local(NOW, 9, 0)
    const st = await reconcileNotifications(snap(child(), [sleep(wakeAt - 30 * MS_MIN, wakeAt)]), NOW)
    expect(plugin.requestPermissions).not.toHaveBeenCalled()
    expect(plugin.changeExactNotificationSetting).not.toHaveBeenCalled()
    expect(plugin.schedule).not.toHaveBeenCalled()
    expect(st.permission).toBe('prompt')
    expect(st.message).toMatch(/не выдано/)
  })

  it('запрещённое разрешение: старые будильники сняты, новых нет', async () => {
    plugin.checkPermissions.mockResolvedValue({ display: 'denied' })
    const wakeAt = local(NOW, 9, 0)
    const st = await reconcileNotifications(snap(child(), [sleep(wakeAt - 30 * MS_MIN, wakeAt)]), NOW)
    expect(plugin.cancel).toHaveBeenCalledTimes(1)
    expect(plugin.schedule).not.toHaveBeenCalled()
    expect(st.permission).toBe('denied')
    expect(st.message).toMatch(/запрещено/)
  })

  it('явное действие родителя запрашивает POST_NOTIFICATIONS', async () => {
    plugin.checkPermissions.mockResolvedValue({ display: 'prompt' })
    const st = await requestNotificationAccess()
    expect(plugin.requestPermissions).toHaveBeenCalledTimes(1)
    expect(st).toMatchObject({ available: true, permission: 'granted', exact: true })
  })

  it('явное действие открывает экран точных будильников', async () => {
    plugin.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: 'denied' })
    plugin.changeExactNotificationSetting.mockResolvedValue({ exact_alarm: 'granted' })
    const st = await requestExactAlarms()
    expect(plugin.changeExactNotificationSetting).toHaveBeenCalledTimes(1)
    expect(st.exact).toBe(true)
  })
})

describe('граница с плагином: постановка', () => {
  const wakeAt = local(Date.now(), 9, 0)
  const snapshot = () => snap(child(), [sleep(wakeAt - 30 * MS_MIN, wakeAt)])

  it('точные будильники только когда право выдано', async () => {
    await reconcileNotifications(snapshot(), NOW)
    const first = plugin.schedule.mock.calls[0]![0].notifications[0]
    expect(first.isExactNotification).toBe(true)
    expect(first.schedule.allowWhileIdle).toBe(true)

    vi.clearAllMocks()
    plugin.checkPermissions.mockResolvedValue({ display: 'granted' })
    plugin.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: 'denied' })
    plugin.schedule.mockResolvedValue({ notifications: [] })
    const st = await reconcileNotifications(snapshot(), NOW)
    const again = plugin.schedule.mock.calls[0]![0].notifications[0]
    expect(again.isExactNotification).toBe(false)
    expect(st.exact).toBe(false)
    expect(st.message).toMatch(/точные будильники не разрешены|может сдвинуться/i)
  })

  it('тихие часы уходят в беззвучный канал', async () => {
    const late = snap(child(), [sleep(local(NOW, 20, 0) - 30 * MS_MIN, local(NOW, 20, 0))])
    await reconcileNotifications(late, local(NOW, 20, 30))
    const sent = plugin.schedule.mock.calls[0]![0].notifications
    const byId = new Map(sent.map((n: { id: number; channelId: string }) => [n.id, n.channelId]))
    expect(byId.get(1000)).toBe(CHANNEL_ALERT)
    expect(byId.get(2000)).toBe(CHANNEL_QUIET)
    expect(byId.get(3000)).toBe(CHANNEL_QUIET)

    vi.clearAllMocks()
    plugin.checkPermissions.mockResolvedValue({ display: 'granted' })
    plugin.checkExactNotificationSetting.mockResolvedValue({ exact_alarm: 'granted' })
    plugin.schedule.mockResolvedValue({ notifications: [] })
    await reconcileNotifications(snapshot(), NOW)
    for (const n of plugin.schedule.mock.calls[0]![0].notifications) expect(n.channelId).toBe(CHANNEL_ALERT)
  })

  it('перестановка идемпотентна: сначала снимает свои id', async () => {
    await reconcileNotifications(snapshot(), NOW)
    const cancelled = plugin.cancel.mock.calls[0]![0].notifications.map((n: { id: number }) => n.id)
    expect(cancelled).toEqual([...OWN_IDS])
    const scheduled = plugin.schedule.mock.calls[0]![0].notifications.map((n: { id: number }) => n.id)
    expect(new Set(scheduled).size).toBe(scheduled.length)
    for (const id of scheduled) expect(OWN_IDS).toContain(id)
  })

  it('предупреждение плагина о неточной доставке честно попадает в статус', async () => {
    plugin.schedule.mockResolvedValue({ notifications: [], warning: { code: 'OS-PLUG-LNOT-0001', message: 'inexact' } })
    const st = await reconcileNotifications(snapshot(), NOW)
    expect(st.exact).toBe(false)
    expect(st.message).toMatch(/точные будильники не разрешены/i)
  })

  it('ошибка плагина не бросается, а объясняется по-русски', async () => {
    plugin.schedule.mockRejectedValue(new Error('notifications disabled'))
    const st = await reconcileNotifications(snapshot(), NOW)
    expect(st.message).toMatch(/Не удалось поставить уведомления/)
    expect(st.message).toContain('notifications disabled')
  })

  it('каналы создаются на Android и не создаются на вебе', async () => {
    await reconcileNotifications(snapshot(), NOW)
    const created = plugin.createChannel.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id)
    expect(created).toEqual([CHANNEL_ALERT, CHANNEL_QUIET])

    vi.clearAllMocks()
    plugin.isNative = false
    plugin.checkPermissions.mockResolvedValue({ display: 'granted' })
    await reconcileNotifications(snapshot(), NOW)
    expect(plugin.createChannel).not.toHaveBeenCalled()
  })

  it('сбой createChannel не ломает постановку', async () => {
    plugin.createChannel.mockRejectedValue(new Error('unimplemented'))
    const st = await reconcileNotifications(snapshot(), NOW)
    expect(plugin.schedule).toHaveBeenCalledTimes(1)
    expect(st.message).toMatch(/Поставлено/)
  })

  it('cancelNotifications снимает всё и говорит об этом', async () => {
    const st = await cancelNotifications()
    expect(plugin.cancel).toHaveBeenCalledTimes(1)
    expect(st.message).toMatch(/сняты/)
  })
})

/* ===========================================================================
 * Регрессии по независимому ревью (N1–N5).
 * =========================================================================== */

/** Смена TZ процесса с восстановлением: планировщица считает по настенным
 *  часам, поэтому DST проверяем честно, через process.env.TZ. */
const withTZ = <T>(tz: string, fn: () => T): T => {
  const prev = process.env.TZ
  process.env.TZ = tz
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.TZ
    else process.env.TZ = prev
  }
}

const hhmm = (ms: number) => {
  const d = new Date(ms)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

describe('N2: тихие часы и завтрашний подъём по настенным часам (DST)', () => {
  it('America/New_York 2026-03-08 07:30 (spring forward) — не тихие часы', () => {
    withTZ('America/New_York', () => {
      // Сутки длятся 23 ч: elapsed-минуты от полуночи дают 06:30, настенные — 07:30.
      expect(new Date(2026, 2, 8, 7, 30).getTimezoneOffset()).toBe(240)
      expect(inQuietHours(child(), new Date(2026, 2, 8, 7, 30).getTime())).toBe(false)
      expect(inQuietHours(child(), new Date(2026, 2, 8, 6, 59).getTime())).toBe(true)
    })
  })

  it('America/New_York 2026-11-01 06:30 (fall back) — тихие часы', () => {
    withTZ('America/New_York', () => {
      // Сутки длятся 25 ч: elapsed-минуты дают 07:30, настенные — 06:30.
      expect(new Date(2026, 10, 1, 6, 30).getTimezoneOffset()).toBe(300)
      expect(inQuietHours(child(), new Date(2026, 10, 1, 6, 30).getTime())).toBe(true)
      expect(inQuietHours(child(), new Date(2026, 10, 1, 7, 0).getTime())).toBe(false)
    })
  })

  it('завтрашний подъём 07:00 остаётся 07:00 через DST, settle = 09:30', () => {
    withTZ('America/New_York', () => {
      // Ребёнок 200 дней на 2026-03-07, окно полосы 150 мин.
      const c = child({ birthAt: new Date(new Date(2026, 2, 7, 12, 0).getTime() - 200 * MS_DAY).toISOString(), riseTime: '07:00' })
      const now = new Date(2026, 2, 7, 12, 0).getTime()
      const wakeAt = new Date(2026, 2, 7, 7, 0).getTime()
      const plan = planNotifications(snap(c, [sleep(wakeAt - 60 * MS_MIN, wakeAt)]), now)
      // Переход в 02:00: полночь ещё EST (−300), 07:00 уже EDT (−240).
      expect(new Date(2026, 2, 8, 0, 0).getTimezoneOffset()).toBe(300)
      expect(new Date(2026, 2, 8, 7, 0).getTimezoneOffset()).toBe(240)
      expect(hhmm(plan.find((a) => a.id === 2001)!.at)).toBe('9:30')
      expect(new Date(plan.find((a) => a.id === 2001)!.at).getDate()).toBe(8)
      // Сегодняшние 09:30 уже прошли — их в плане нет, это не DST-баг.
      expect(plan.some((a) => a.id === 2000)).toBe(false)
    })
  })

  it('европейский переход тоже не сдвигает подъём', () => {
    withTZ('Europe/Berlin', () => {
      const c = child({ birthAt: new Date(new Date(2026, 2, 28, 12, 0).getTime() - 200 * MS_DAY).toISOString(), riseTime: '07:00' })
      const now = new Date(2026, 2, 28, 12, 0).getTime()
      const wakeAt = new Date(2026, 2, 28, 7, 0).getTime()
      const plan = planNotifications(snap(c, [sleep(wakeAt - 60 * MS_MIN, wakeAt)]), now)
      // 2026-03-29 в 02:00 Берлин уходит на лето: полночь +0100, 07:00 +0200.
      expect(new Date(2026, 2, 29, 0, 0).getTimezoneOffset()).toBe(-60)
      expect(new Date(2026, 2, 29, 7, 0).getTimezoneOffset()).toBe(-120)
      expect(hhmm(plan.find((a) => a.id === 2001)!.at)).toBe('9:30')
    })
  })
})

describe('N3: будущие записи — не якорь и не гасят эскалацию', () => {
  const now = local(NOW, 10, 0)

  it('будущий законченный сон не двигает сегодняшнее укладывание', () => {
    const past = sleep(now - 60 * MS_MIN, now - 15 * MS_MIN) // подъём 09:45 → 12:15
    const futureDone = sleep(now + 60 * MS_MIN, now + 120 * MS_MIN)
    const s0 = planNotifications(snap(child(), [past]), now).find((a) => a.id === 2000)!.at
    const s1 = planNotifications(snap(child(), [past, futureDone]), now).find((a) => a.id === 2000)!.at
    expect(hhmm(s1)).toBe('12:15')
    expect(s1).toBe(s0)
  })

  it('будущий открытый сон не убирает эскалацию', () => {
    const past = sleep(now - 60 * MS_MIN, now - 15 * MS_MIN)
    const futureOpen = sleep(now + 60 * MS_MIN, null)
    const kinds = planNotifications(snap(child(), [past, futureOpen]), now).map((a) => a.kind)
    expect(kinds).toContain('settle')
    expect(kinds).not.toContain('wake')
  })

  it('запись с концом в будущем не считается историей для окна', () => {
    const c = child()
    // Подъём 08:00 → settle 10:30, ещё впереди.
    const wakeAt = now - 120 * MS_MIN
    const real = sleep(wakeAt - 60 * MS_MIN, wakeAt)
    const future = sleep(now + 60 * MS_MIN, now + 120 * MS_MIN)
    const wReal = planNotifications(snap(c, [real]), now).find((a) => a.id === 2000)!.at
    const wBoth = planNotifications(snap(c, [real, future]), now).find((a) => a.id === 2000)!.at
    expect(wReal).toBeDefined()
    expect(wBoth).toBe(wReal)
    expect(hhmm(wBoth!)).toBe('10:30')
  })
})

describe('N4: пробуждение по концу текущего планового сна', () => {
  it('план говорит 100 мин — будильник через 100, а не по средней полосы 60', () => {
    const start = local(NOW, 9, 0)
    const c = child({ manualWindowMin: 100, notifications: { early: true, settle: true, late: true, wake: true } })
    const plan = [{ start: 9 * 60, minutes: 100, kind: 'nap' as const }]
    const got = planNotifications(snap(c, [sleep(start, null, 'nap')]), local(NOW, 9, 5), plan)
    const w = got.find((a) => a.kind === 'wake')!
    expect(hhmm(w.at)).toBe('10:40')
    expect(w.body).toContain('100')
  })

  it('без плана — прежняя оценка по полосе', () => {
    const start = local(NOW, 9, 0)
    const c = child({ notifications: { early: true, settle: true, late: true, wake: true } })
    const w = planNotifications(snap(c, [sleep(start, null, 'night')]), local(NOW, 9, 5)).find((a) => a.kind === 'wake')!
    expect(w).toBeDefined()
    expect(w.at).toBe(start + 630 * MS_MIN) // ночь 200 дней: медиана 600–660
  })

  it('после travelShift: сон на выезд 120 мин с 11:00 — пробуждение в 13:00', () => {
    const start = local(NOW, 11, 0)
    const c = child({ notifications: { early: true, settle: true, late: true, wake: true } })
    const plan = [
      { start: 9 * 60, minutes: 60, kind: 'nap' as const },
      { start: 11 * 60, minutes: 120, kind: 'nap' as const },
    ]
    const w = planNotifications(snap(c, [sleep(start, null, 'nap')]), local(NOW, 11, 2), plan).find((a) => a.kind === 'wake')!
    expect(hhmm(w.at)).toBe('13:00')
  })
})

describe('N5: имминентный сигнал не теряется при повторной перестановке', () => {
  it('settle через 15 с: планировщица его не отдаёт (grace), но reconcile переносит', async () => {
    const base = local(NOW, 10, 0)
    const wakeAt = base - 150 * MS_MIN // settle ровно на 10:00
    const s = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    // Первая перестановка за минуту — сигнал ставится.
    await reconcileNotifications(s, base - 60 * 1000)
    const first = plugin.schedule.mock.calls[0]![0].notifications.map((n: { id: number }) => n.id)
    expect(first).toContain(2000)

    // Планировщица за 15 с уже не отдаёт 2000 — это её контракт.
    expect(planNotifications(s, base - 15 * 1000).some((a) => a.id === 2000)).toBe(false)

    // Повторная перестановка за 15 с: 2000 обязан остаться в поставленном наборе.
    plugin.schedule.mockClear()
    const st = await reconcileNotifications(s, base - 15 * 1000)
    const second = plugin.schedule.mock.calls[0]![0].notifications.map((n: { id: number }) => n.id)
    expect(second).toContain(2000)
    expect(st.message).toMatch(/Поставлено/)
  })

  it('как только сигнал в прошлом — он больше не переносится', async () => {
    const base = local(NOW, 10, 0)
    const wakeAt = base - 150 * MS_MIN
    const s = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    await reconcileNotifications(s, base - 60 * 1000)
    plugin.schedule.mockClear()
    await reconcileNotifications(s, base + 1000)
    const ids = plugin.schedule.mock.calls[0]![0].notifications.map((n: { id: number }) => n.id)
    expect(ids).not.toContain(2000)
  })
})

describe('N1: отменённое не воскресает — сериализация и поколение', () => {
  /** Отложенный createChannel: первый reconcile замирает внутри плагина. */
  const deferred = () => {
    let release!: () => void
    const promise = new Promise<void>((r) => {
      release = r
    })
    return { promise, release }
  }

  it('cancel, поставленный в очередь, снимает всё после зависшего reconcile', async () => {
    const gate = deferred()
    plugin.createChannel.mockImplementation(async () => {
      await gate.promise
    })
    const wakeAt = local(NOW, 9, 0)
    const finished = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])

    const inflight = reconcileNotifications(finished, NOW)
    await vi.waitFor(() => expect(plugin.createChannel).toHaveBeenCalled())
    const cancel = cancelNotifications()
    gate.release()
    await Promise.all([inflight, cancel])

    // Итог: последний вызов плагина по нашим id — отмена, ничего не висит.
    const calls = plugin.cancel.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(2)
    const st = await cancel
    expect(st.message).toMatch(/сняты/)
    // После cancel повторная сверка с пустым снапшотом не resurrectает
    // сегодняшние будильники; завтрашний день от riseTime — законен.
    plugin.schedule.mockClear()
    await reconcileNotifications(snap(child(), []), NOW)
    const ids = plugin.schedule.mock.calls.flatMap((c: unknown[]) => (c[0] as { notifications: { id: number }[] }).notifications.map((n) => n.id))
    // Сегодняшние слоты 1000/2000/3000 пусты; завтрашние (…01) от riseTime законны.
    expect(ids.filter((id) => [1000, 2000, 3000].includes(id))).toEqual([])
    expect(ids.every((id) => id >= 4000 || [1001, 2001, 3001].includes(id))).toBe(true)
  })

  it('зависший reconcile, обогнанный свежим снапшотом, не ставит будильники', async () => {
    const gate = deferred()
    plugin.createChannel.mockImplementationOnce(async () => {
      await gate.promise
    })
    const wakeAt = local(NOW, 9, 0)
    const running = snap(child(), [sleep(local(NOW, 9, 30), null, 'nap')])
    const finished = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])

    const old = reconcileNotifications(finished, NOW)
    await vi.waitFor(() => expect(plugin.createChannel).toHaveBeenCalled())
    // Родитель нажал «спит» — свежий снапшот должен победить.
    const fresh = reconcileNotifications(running, NOW)
    gate.release()
    await Promise.all([old, fresh])

    const scheduled = plugin.schedule.mock.calls.flatMap((c: unknown[]) => (c[0] as { notifications: { id: number }[] }).notifications.map((n) => n.id))
    // Ставились только wake, ничего из early/settle/late старого снапшота.
    expect(scheduled.filter((id) => id < 4000)).toEqual([])
    expect(scheduled.every((id) => id >= 4000)).toBe(true)
  })

  it('два reconcile подряд выполняются строго по очереди', async () => {
    const order: string[] = []
    plugin.checkPermissions.mockImplementation(async () => {
      order.push('read')
      await new Promise((r) => setTimeout(r, 5))
      return { display: 'granted' }
    })
    plugin.cancel.mockImplementation(async () => {
      order.push('cancel')
    })
    const wakeAt = local(NOW, 9, 0)
    const s = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    await Promise.all([reconcileNotifications(s, NOW), reconcileNotifications(s, NOW)])
    // Оба вызова идут подряд; к моменту, когда первый доходит до плагина, его
    // уже обогнал второй — он выходит, не тронув плагин. Читает и отменяет ровно
    // один раз: никакой interleaving, последний вызов выигрывает.
    expect(order).toEqual(['read', 'cancel'])
    expect(plugin.cancel).toHaveBeenCalledTimes(1)
    expect(plugin.schedule).toHaveBeenCalledTimes(1)
  })
})

const byIdAny = (plan: ReturnType<typeof planNotifications>, id: number) => plan.find((a) => a.id === id)

describe('единый контракт порогов: settleDeadlines = nextSleep движка', () => {
  it('ideal/latest совпадают с nextSleep, early = 75 % окна', () => {
    const c = child()
    const anchor = local(NOW, 9, 0)
    const history = [{ startAt: new Date(anchor - 60 * MS_MIN).toISOString(), endAt: new Date(anchor).toISOString(), kind: 'nap' as const }]
    const d = settleDeadlines(c, history, anchor)
    const engine = nextSleep(9 * 60, 9 * 60, c, history, anchor)
    expect(d.windowMin).toBe(engine.windowMin)
    expect(d.ideal).toBe(engine.ideal - 9 * 60)
    expect(d.latest).toBe(engine.latest - 9 * 60)
    expect(d.early).toBe(Math.round(engine.windowMin * 0.75 / 5) * 5)
    expect(d).toMatchObject({ windowMin: 150, early: 115, ideal: 150, latest: 165 })
  })

  it('ручное окно двигает все три порога вместе', () => {
    const c = child({ manualWindowMin: 100 })
    const anchor = local(NOW, 9, 0)
    expect(settleDeadlines(c, [], anchor)).toMatchObject({ windowMin: 100, early: 75, ideal: 100, latest: 115 })
  })

  it('планировщик ставит ровно эти три момента, без максимума коридора', () => {
    const wakeAt = local(NOW, 9, 0)
    const plan = planNotifications(snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)]), NOW)
    const d = settleDeadlines(child(), [{ startAt: new Date(wakeAt - 60 * MS_MIN).toISOString(), endAt: new Date(wakeAt).toISOString(), kind: 'nap' }], wakeAt)
    expect(byIdAny(plan, 1000)?.at).toBe(wakeAt + d.early * MS_MIN)
    expect(byIdAny(plan, 2000)?.at).toBe(wakeAt + d.ideal * MS_MIN)
    expect(byIdAny(plan, 3000)?.at).toBe(wakeAt + d.latest * MS_MIN)
    expect(plan.find((a) => a.kind === 'late')!.body).toContain('165')
  })
})

describe('N6: имминентный сигнал переносится только если он тот же самый', () => {
  /** Сцена ревьюера: пробуждение 09:00, окно 150 → early 10:55, settle 11:00. */
  const scene = () => {
    const wakeAt = local(NOW, 9, 0)
    const s = snap(child(), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    return { wakeAt, s, almost: local(NOW, 10, 54) + 45_000 }
  }
  const scheduledIds = () => plugin.schedule.mock.calls.flatMap((c: unknown[]) => (c[0] as { notifications: { id: number }[] }).notifications.map((n) => n.id))

  it('тот же снапшот за 15 с: early переносится (N5 держится)', async () => {
    const { s, almost } = scene()
    await reconcileNotifications(s, NOW)
    plugin.schedule.mockClear()
    await reconcileNotifications(s, almost)
    expect(scheduledIds()).toContain(1000)
  })

  it('родитель выключил все флаги: early НЕ переносится', async () => {
    const { s, wakeAt, almost } = scene()
    await reconcileNotifications(s, NOW)
    const off = snap(child({ notifications: { early: false, settle: false, late: false, wake: false } }), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    plugin.schedule.mockClear()
    await reconcileNotifications(off, almost)
    expect(scheduledIds()).not.toContain(1000)
  })

  it('сон начался: старый early не звучит внутри сна', async () => {
    const { s, wakeAt, almost } = scene()
    await reconcileNotifications(s, NOW)
    const running = snap(child({ notifications: { early: true, settle: true, late: true, wake: false } }), [
      sleep(wakeAt - 60 * MS_MIN, wakeAt),
      sleep(local(NOW, 10, 54) + 30_000, null, 'nap'),
    ])
    plugin.schedule.mockClear()
    await reconcileNotifications(running, almost)
    expect(scheduledIds()).not.toContain(1000)
  })

  it('окно сдвинулось (ручная правка): старый early уже не тот — не переносится', async () => {
    const { s, wakeAt, almost } = scene()
    await reconcileNotifications(s, NOW)
    const moved = snap(child({ manualWindowMin: 100 }), [sleep(wakeAt - 60 * MS_MIN, wakeAt)])
    plugin.schedule.mockClear()
    await reconcileNotifications(moved, almost)
    // Новый early = 09:00 + 75 = 10:15 уже в прошлом; старый 10:55 не переносится.
    expect(scheduledIds()).not.toContain(1000)
  })

  it('два незакрытых сна — конфликт: будильников нет, текст для UI есть', async () => {
    const now = local(NOW, 9, 30)
    const two = snap(child({ notifications: { early: true, settle: true, late: true, wake: true } }), [
      sleep(local(NOW, 8, 0), local(NOW, 9, 0)),
      sleep(local(NOW, 9, 10), null, 'nap'),
      sleep(local(NOW, 9, 20), null, 'nap'),
    ])
    expect(sleepConflict(two, now)).toBe(true)
    expect(SLEEP_CONFLICT_TEXT).toMatch(/два незакрытых сна/)
    expect(planNotifications(two, now)).toEqual([])
    await reconcileNotifications(two, now)
    expect(plugin.schedule).not.toHaveBeenCalled()
    // Один открытый — конфликта нет, wake планируется по плану.
    const one = snap(child({ notifications: { early: true, settle: true, late: true, wake: true } }), [sleep(local(NOW, 9, 20), null, 'nap')])
    expect(sleepConflict(one, now)).toBe(false)
    expect(planNotifications(one, now).map((a) => a.kind)).toEqual(['wake'])
  })
})
