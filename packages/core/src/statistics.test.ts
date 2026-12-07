import { describe, expect, it } from 'vitest'
import {
  clipMinutes,
  compareWithNorms,
  dayWindows,
  minutesOfDayLocal,
  rangeStat,
  statisticsFor,
  type RangeStat,
} from './statistics.ts'
import { bandFor } from './bands.ts'
import { DEFAULT_CHILD, type DiaperRow, type FeedRow, type Metadata, type SleepRow } from './model.ts'

const MS_MIN = 60_000

const meta = (over: Partial<Metadata> = {}): Metadata => ({
  id: '00000000-0000-4000-8000-000000000001',
  byMember: '00000000-0000-4000-8000-000000000002',
  rev: 1,
  updatedAt: '2026-12-05T00:00:00.000Z',
  deletedAt: null,
  tz: 'UTC',
  ...over,
})

const sleep = (startAt: string, endAt: string | null, kind: 'nap' | 'night', over: Partial<Metadata> = {}): SleepRow => ({
  ...meta(over),
  startAt,
  endAt,
  kind,
})

const feed = (at: string, over: Partial<Metadata> = {}): FeedRow => ({
  ...meta(over),
  at,
  kind: 'bottle',
  amountMl: 100,
  durationSec: null,
  note: '',
})

const diaper = (at: string, over: Partial<Metadata> = {}): DiaperRow => ({
  ...meta(over),
  at,
  kind: 'wet',
})

/** Локальные времена: статистика считается по локальным суткам, поэтому
 *  тесты не должны зависеть от часового пояса машины. */
const local = (day: number, hour: number, minute = 0): number => new Date(2026, 11, day, hour, minute).getTime()
const iso = (day: number, hour: number, minute = 0): string => new Date(2026, 11, day, hour, minute).toISOString()

describe('окна суток', () => {
  it('сколько суток запрошено, столько окон, идут по порядку', () => {
    const now = local(5, 13)
    for (const days of [1, 7, 30]) {
      const w = dayWindows(now, days)
      expect(w).toHaveLength(days)
      expect(w[w.length - 1]!.end).toBe(local(6, 0))
      for (let i = 1; i < w.length; i++) expect(w[i]!.start).toBe(w[i - 1]!.end)
    }
  })

  it('границы суток локальные, а не UTC', () => {
    const w = dayWindows(local(5, 0, 30), 1)
    expect(w[0]!.start).toBe(local(5, 0))
    expect(minutesOfDayLocal(w[0]!.start)).toBe(0)
    expect(minutesOfDayLocal(local(5, 20, 30))).toBe(1230)
  })

  it('clipMinutes: пересечение интервала с сутками', () => {
    const dayStart = local(5, 0)
    const dayEnd = local(6, 0)
    expect(clipMinutes(dayStart, dayEnd, dayStart, dayEnd)).toBe(1440)
    expect(clipMinutes(dayStart - MS_MIN, dayStart + MS_MIN, dayStart, dayEnd)).toBe(1)
    expect(clipMinutes(dayEnd - MS_MIN, dayEnd + 2 * MS_MIN, dayStart, dayEnd)).toBe(1)
    expect(clipMinutes(dayStart - 120 * MS_MIN, dayStart - MS_MIN, dayStart, dayEnd)).toBe(0)
  })
})

describe('суммы по диапазону', () => {
  const windows = [
    { start: local(4, 0), end: local(5, 0) },
    { start: local(5, 0), end: local(6, 0) },
  ]
  const now = local(5, 20)

  it('ночь через полночь делится между сутками, сумма не двойная', () => {
    const stat = rangeStat([sleep(iso(4, 20, 30), iso(5, 6, 20), 'night')], [], [], windows, now)
    expect(stat.days[0]!.night).toBe(Math.round((local(5, 0) - local(4, 20, 30)) / MS_MIN))
    expect(stat.days[1]!.night).toBe(Math.round((local(5, 6, 20) - local(5, 0)) / MS_MIN))
    expect(stat.days[0]!.night + stat.days[1]!.night).toBe(
      Math.round((local(5, 6, 20) - local(4, 20, 30)) / MS_MIN),
    )
    expect(stat.days[0]!.day).toBe(0)
    expect(stat.days[0]!.sleep + stat.days[1]!.sleep).toBe(stat.days[0]!.night + stat.days[1]!.night)
  })

  it('дневной сон и число снов считаются по началу сна', () => {
    const stat = rangeStat(
      [
        sleep(iso(5, 9), iso(5, 10), 'nap'),
        sleep(iso(5, 14), iso(5, 15, 30), 'nap'),
      ],
      [],
      [],
      windows,
      now,
    )
    expect(stat.days[1]!.naps).toBe(2)
    expect(stat.days[1]!.day).toBe(150)
    expect(stat.avgNaps).toBe(1)
  })

  it('незакрытый сон обрывается моментом now', () => {
    const stat = rangeStat([sleep(iso(5, 18), null, 'nap')], [], [], windows, now)
    expect(stat.days[1]!.sleep).toBe(120)
  })

  it('мягко удалённые записи не считаются', () => {
    const gone = { deletedAt: iso(5, 11) }
    const stat = rangeStat(
      [sleep(iso(5, 9), iso(5, 10), 'nap', gone)],
      [feed(iso(5, 9), gone)],
      [diaper(iso(5, 9), gone)],
      windows,
      now,
    )
    expect(stat.days[1]!.sleep).toBe(0)
    expect(stat.days[1]!.feeds).toBe(0)
    expect(stat.days[1]!.diapers).toBe(0)
    expect(stat.daysWithData).toBe(0)
  })

  it('кормления и подгузники считаются по событию', () => {
    const stat = rangeStat(
      [],
      [feed(iso(4, 10)), feed(iso(5, 8)), feed(iso(5, 9))],
      [diaper(iso(5, 12))],
      windows,
      now,
    )
    expect(stat.days[0]!.feeds).toBe(1)
    expect(stat.days[1]!.feeds).toBe(2)
    expect(stat.days[1]!.diapers).toBe(1)
    expect(stat.avgFeeds).toBe(1.5)
    expect(stat.daysWithData).toBe(2)
  })

  it('битое время не портит сумму', () => {
    const stat = rangeStat(
      [
        sleep('не дата', iso(5, 10), 'nap'),
        sleep(iso(5, 9), 'тоже не дата', 'nap'),
        sleep(iso(5, 10), iso(5, 9), 'nap'),
        sleep(iso(5, 11), iso(5, 12), 'nap'),
      ],
      [],
      [],
      windows,
      now,
    )
    expect(stat.days[1]!.sleep).toBe(60)
  })

  it('отбой: локальное время ночи, после полуночи не ломает среднее', () => {
    // «сейчас» позже второго отбоя, иначе сон из будущего честно отбрасывается
    const late = local(5, 23)
    const stat = rangeStat(
      [
        sleep(iso(4, 20), iso(5, 6), 'night'),
        sleep(iso(5, 21), null, 'night'),
      ],
      [],
      [],
      windows,
      late,
    )
    expect(stat.days[0]!.bedtime).toBe(1200) // 20:00 локальное
    expect(stat.days[1]!.bedtime).toBe(1260) // 21:00
    // среднее по оси «вечер того же дня», затем оборот в 0..1439
    expect(stat.avgBedtime).toBe(1230)
  })

  it('сон, начатый в будущем, не участвует в статистике', () => {
    const stat = rangeStat([sleep(iso(5, 21), null, 'night')], [], [], windows, now)
    expect(stat.days[1]!.sleep).toBe(0)
    expect(stat.days[1]!.bedtime).toBeNull()
  })

  it('отбой после полуночи кладётся на ту же ось', () => {
    const stat = rangeStat(
      [sleep(iso(5, 0, 30), iso(5, 6), 'night')],
      [],
      [],
      windows,
      now,
    )
    expect(stat.days[1]!.bedtime).toBe(30) // 00:30
    expect(stat.avgBedtime).toBe(30) // (1470 % 1440)
  })

  it('самое длинное бодрствование и его медиана', () => {
    const stat = rangeStat(
      [
        sleep(iso(5, 7), iso(5, 7, 40), 'night'),
        sleep(iso(5, 10), iso(5, 11), 'nap'),
      ],
      [],
      [],
      windows,
      now,
    )
    // 07:40 → 10:00 = 140, но бодрствование после последнего сна тянется до
    // «сейчас»: 11:00 → 20:00 = 540, и оно самое длинное.
    expect(stat.days[1]!.longestWake).toBe(540)
    expect(stat.medianLongestWake).toBe(540)
  })

  it('бодрствование между двумя снами считается, если оно длиннее хвоста', () => {
    const stat = rangeStat(
      [
        sleep(iso(5, 7), iso(5, 7, 40), 'nap'),
        sleep(iso(5, 15), iso(5, 15, 30), 'nap'),
        sleep(iso(5, 16), null, 'night'),
      ],
      [],
      [],
      windows,
      now,
    )
    // 07:40 → 15:00 = 440 (между снами), 15:30 → 16:00 = 30, хвост 16:00→20:00
    // не бодрствование, а сон. Значит самое длинное — 440.
    expect(stat.days[1]!.longestWake).toBe(440)
  })

  it('пустой диапазон даёт нули, а не NaN', () => {
    const stat = rangeStat([], [], [], windows, now)
    expect(stat.avgSleep).toBe(0)
    expect(stat.avgBedtime).toBeNull()
    expect(stat.medianLongestWake).toBe(0)
    expect(stat.daysWithData).toBe(0)
  })
})

describe('сравнение с нормой', () => {
  const band = bandFor(120)
  const base: RangeStat = {
    days: [],
    avgSleep: 0,
    avgDay: 0,
    avgNight: 0,
    avgNaps: 0,
    avgFeeds: 0,
    avgDiapers: 0,
    medianLongestWake: 0,
    avgBedtime: null,
    daysWithData: 0,
  }

  it('ниже / в коридоре / выше полосы', () => {
    expect(compareWithNorms({ ...base, avgSleep: band.totalMin - 60 }, band).total).toBe('below')
    expect(compareWithNorms({ ...base, avgSleep: (band.totalMin + band.totalMax) / 2 }, band).total).toBe('in')
    expect(compareWithNorms({ ...base, avgSleep: band.totalMax + 60 }, band).total).toBe('above')
  })

  it('границы коридора включительно', () => {
    expect(compareWithNorms({ ...base, avgSleep: band.totalMin }, band).total).toBe('in')
    expect(compareWithNorms({ ...base, avgSleep: band.totalMax }, band).total).toBe('in')
  })

  it('окно бодрствования сравнивается с полосой', () => {
    const low = compareWithNorms({ ...base, medianLongestWake: band.wwMin - 30 }, band)
    const high = compareWithNorms({ ...base, medianLongestWake: band.wwMax + 30 }, band)
    expect(low.longestWake).toBe('below')
    expect(high.longestWake).toBe('above')
  })
})

describe('statisticsFor', () => {
  it('готовый срез по снимку: окно, средние и полоса возраста', () => {
    const now = local(5, 13)
    const snapshot = {
      child: { ...DEFAULT_CHILD, birthAt: new Date(2026, 7, 1).toISOString() },
      sleeps: [sleep(iso(5, 9), iso(5, 10), 'nap')],
      feeds: [feed(iso(5, 9, 30))],
      diapers: [],
    }
    const out = statisticsFor(snapshot, now, 7)
    expect(out.stat.days).toHaveLength(7)
    expect(out.stat.days[6]!.sleep).toBe(60)
    expect(out.band.fromDays).toBeLessThanOrEqual(126)
    expect(out.band.toDays).toBeGreaterThan(126)
    expect(out.norms.total).toBe('below')
  })

  it('недоношенному норму берут по скорректированному возрасту', () => {
    const now = local(5, 12)
    // родился 1 октября, ПДР 5 ноября → поправочный возраст 30 суток
    const snapshot = {
      child: {
        ...DEFAULT_CHILD,
        birthAt: new Date(2026, 9, 1).toISOString(),
        edd: new Date(2026, 10, 5).toISOString(),
        gestationWeeks: 35,
      },
      sleeps: [],
      feeds: [],
      diapers: [],
    }
    const out = statisticsFor(snapshot, now, 1)
    expect(out.band.fromDays).toBeLessThanOrEqual(30)
    expect(out.band.toDays).toBeGreaterThan(30)
  })
})
