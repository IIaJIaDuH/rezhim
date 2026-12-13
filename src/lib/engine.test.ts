import { describe, expect, it } from 'vitest'
import { CLAMP_HI, CLAMP_LO, MINUTES_PER_DAY, bandFor, median } from './bands.ts'
import { childAgeError, correctedAgeDays, type Child } from './age.ts'
import {
  bedtimeBounds,
  buildPlan,
  compensate,
  cycleMode,
  dayAnchors,
  inRegression,
  learningWeight,
  nextSleep,
  PlanInputError,
  planInputError,
  planWarnings,
  rebuildDayTail,
  travelShift,
  windowFor,
  type Block,
  type Entry,
  type PlanInput,
} from './engine.ts'

const MS_DAY = 86_400_000
const MS_MIN = 60_000
// «Сейчас» — местная полночь; birthAt и edd — календарные даты, не
// мгновения. В Америке полночь UTC была ещё вчера, ломая случай age=0.
const START = new Date(2026, 0, 1).getTime()
const fixtureDate = (offsetDays: number) => new Date(Date.UTC(2026, 0, 1) + offsetDays * MS_DAY).toISOString()

const child = (age: number, pre = false): Child => ({
  birthAt: fixtureDate(pre ? 0 : -age),
  edd: pre ? fixtureDate(42) : null,
  sex: 'm',
  softMode: false,
})


const input = (age: number, riseAt = 400, bedtime = 1260): PlanInput => ({
  riseAt,
  bedtime,
  child: child(age),
  history: [],
  softMode: false,
  at: START,
})

const sum = (blocks: readonly { minutes: number }[]) => blocks.reduce((acc, b) => acc + b.minutes, 0)

const rnd = (seed: number) => {
  let s = seed
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648
    return s / 2_147_483_648
  }
}

describe('план суток', () => {
  it('сумма блоков ровно 1440 на 200 случайных сутках', () => {
    const r = rnd(42)
    for (let i = 0; i < 200; i++) {
      const age = Math.floor(r() * 1000)
      const rise = 300 + Math.floor(r() * 180)
      const bed = 1140 + Math.floor(r() * 180)
      const plan = buildPlan(input(age, rise, bed))
      expect(sum(plan)).toBe(MINUTES_PER_DAY)
    }
  })

  it('все времена кратны 5 минутам', () => {
    for (const age of [3, 60, 200, 400, 900]) {
      for (const b of buildPlan(input(age))) {
        expect(b.start % 5).toBe(0)
        expect(b.minutes % 5).toBe(0)
      }
    }
  })

  it('окна держатся в коридоре ±30 % от середины полосы', () => {
    for (const age of [2, 45, 150, 300, 640, 1000]) {
      const band = bandFor(age)
      const mid = median(band.wwMin, band.wwMax)
      const lo = Math.max(band.wwMin, mid * CLAMP_LO) - 5
      const hi = Math.min(band.wwMax, mid * CLAMP_HI) + 5
      const wakes = buildPlan(input(age)).filter((b) => b.kind === 'wake')
      expect(wakes.length).toBeGreaterThan(0)
      for (const w of wakes) {
        expect(w.minutes).toBeGreaterThanOrEqual(lo)
        expect(w.minutes).toBeLessThanOrEqual(hi)
      }
    }
  })

  it('число снов внутри полосы возраста', () => {
    for (const age of [5, 70, 190, 320, 700, 1000]) {
      const band = bandFor(age)
      const naps = buildPlan(input(age)).filter((b) => b.kind === 'nap').length
      expect(naps).toBeGreaterThanOrEqual(band.napsMin)
      expect(naps).toBeLessThanOrEqual(band.napsMax)
    }
  })

  it('ночь начинается в заданный отбой', () => {
    const plan = buildPlan(input(200, 400, 1260))
    const night = plan.find((b) => b.kind === 'night')
    expect(night?.start).toBe(1260)
  })
})

describe('короткий сон', () => {
  it('даёт два варианта и меняет отбой', () => {
    const plan = buildPlan(input(200))
    const nap = plan.find((b) => b.kind === 'nap')!
    nap.minutes = 30
    const options = compensate(input(200), plan, 0)
    expect(options.map((o) => o.reason)).toEqual(['sooner-nap', 'earlier-bedtime'])
    for (const o of options) expect(sum(o.plan)).toBe(MINUTES_PER_DAY)
  })

  it('на нормальном сне вариантов нет', () => {
    const plan = buildPlan(input(200))
    expect(compensate(input(200), plan, 0)).toEqual([])
  })
})

describe('выезд', () => {
  it('ставит сон на выезд и сохраняет сумму', () => {
    const from = 800
    const plan = travelShift(buildPlan(input(200, 400, 1260)), from, 120)
    expect(sum(plan)).toBe(MINUTES_PER_DAY)
    const walk = plan.filter((b) => b.kind === 'nap').some((b) => b.start >= from && b.minutes >= 120)
    expect(walk).toBe(true)
  })
})

describe('обучение', () => {
  const log = (days: number): Entry[] =>
    Array.from({ length: days }, (_, i) => {
      const base = START - (i + 1) * MS_DAY
      return [400, 600, 800].map((start) => ({
        startAt: new Date(base + start * MS_MIN).toISOString(),
        endAt: new Date(base + (start + 50) * MS_MIN).toISOString(),
        kind: 'nap' as const,
      }))
    }).flat()

  it('вес растёт 0 → 0.5 → 0.7', () => {
    expect(learningWeight([])).toBe(0)
    expect(learningWeight(log(1))).toBe(0)
    expect(learningWeight(log(3))).toBe(0.5)
    expect(learningWeight(log(14))).toBe(0.7)
  })

  it('окно остаётся в коридоре при своей истории', () => {
    const c = child(200)
    const w = nextSleep(1000, 900, c, log(20), START).windowMin
    const band = bandFor(200)
    const mid = median(band.wwMin, band.wwMax)
    expect(w).toBeGreaterThanOrEqual(Math.max(band.wwMin, mid * CLAMP_LO) - 5)
    expect(w).toBeLessThanOrEqual(Math.min(band.wwMax, mid * CLAMP_HI) + 5)
  })

  it('пустая и одиночная история не ломают план', () => {
    expect(sum(buildPlan({ ...input(30), history: [] }))).toBe(MINUTES_PER_DAY)
    expect(sum(buildPlan({ ...input(30), history: log(1) }))).toBe(MINUTES_PER_DAY)
  })
})

describe('недоношенность', () => {
  it('в 6 недель возраст считается от ПДР', () => {
    const c = child(42, true)
    expect(correctedAgeDays(c, START + 42 * MS_DAY)).toBeLessThan(10)
  })
})

describe('укладывание', () => {
  it('окно укладывания вокруг идеала', () => {
    const w = nextSleep(600, 500, child(150), [], START)
    expect(w.ideal).toBeGreaterThan(500)
    expect(w.earliest).toBeLessThan(w.ideal)
    expect(w.latest).toBeGreaterThan(w.ideal)
  })
})

describe('скорость', () => {
  it('1000 суток пересобираются быстрее 200 мс', () => {
    const started = performance.now()
    for (let i = 0; i < 1000; i++) buildPlan(input(30 + (i % 900), 400, 1260))
    expect(performance.now() - started).toBeLessThan(200)
  })
})

/* ---------------------------------------------------------------------------
 * Новые контракты фазы 1. Тесты не зависят от часового пояса прогона: времена
 * истории строятся от локальной полуночи через `local`.
 * ------------------------------------------------------------------------- */

/** Мс момента `ms` в локальные часы hh:mm этих суток. */
const local = (ms: number, hh: number, mm: number): number => {
  const d = new Date(ms)
  d.setHours(hh, mm, 0, 0)
  return d.getTime()
}

/** Ребёнок с точечной правкой полей (не через `pre`). */
const kid = (age: number, over: Partial<Child> = {}): Child => ({ ...child(age), ...over })

/** Вход плана с точечной правкой ребёнка. */
const pin = (age: number, riseAt = 400, bedtime = 1260, over: Partial<Child> = {}): PlanInput => ({
  ...input(age, riseAt, bedtime),
  child: kid(age, over),
})

/** Полный инвариант суток: положительные блоки отсортированы, непрерывны,
 *  не пересекаются, кратны 5, сумма ровно 1440. */
const assertDayInvariant = (plan: readonly Block[]) => {
  const pos = plan.filter((b) => b.minutes > 0).sort((a, b) => a.start - b.start)
  expect(pos.length).toBeGreaterThan(0)
  let total = 0
  for (let i = 0; i < pos.length; i++) {
    const b = pos[i]!
    expect(b.minutes % 5).toBe(0)
    expect(b.start % 5).toBe(0)
    if (i > 0) {
      const prev = pos[i - 1]!
      expect(b.start).toBe(prev.start + prev.minutes)
    }
    total += b.minutes
  }
  expect(total).toBe(MINUTES_PER_DAY)
}

describe('инвариант непрерывности на всех полосах', () => {
  it('блоки непрерывны, не пересекаются, сумма 1440 на 300 случайных сутках', () => {
    const r = rnd(7)
    for (let i = 0; i < 300; i++) {
      const age = Math.floor(r() * 1100)
      const rise = 300 + Math.floor(r() * 180)
      const bed = 1140 + Math.floor(r() * 180)
      assertDayInvariant(buildPlan(input(age, rise, bed)))
    }
  })

  it('невозможный вход всё равно держит сумму и непрерывность', () => {
    // Отбой сразу после подъёма: снов не помещается, но сутки не рвутся.
    assertDayInvariant(buildPlan(input(200, 420, 430)))
    assertDayInvariant(buildPlan(input(10, 300, 305)))
  })
})

describe('якоря из истории локальных суток', () => {
  const at = local(START, 12, 0)
  const hist: Entry[] = [
    { startAt: new Date(local(START, 2, 0)).toISOString(), endAt: new Date(local(START, 7, 0)).toISOString(), kind: 'night' },
    { startAt: new Date(local(START, 9, 0)).toISOString(), endAt: new Date(local(START, 10, 0)).toISOString(), kind: 'nap' },
  ]

  it('dayAnchors берёт подъём и сон этих суток', () => {
    const a = dayAnchors(hist, at)
    expect(a.riseAt).toBe(7 * 60)
    expect(a.blocks).toEqual([{ start: 9 * 60, minutes: 60, kind: 'nap' }])
  })

  it('фактический сон становится якорем плана', () => {
    const plan = buildPlan({ ...input(200), history: hist, at })
    assertDayInvariant(plan)
    const nap = plan.find((b) => b.kind === 'nap' && b.start === 9 * 60)
    expect(nap?.minutes).toBe(60)
  })

  it('правка конца сна на 20 минут меняет остаток дня', () => {
    const shift = (extra: number): Entry[] => [
      hist[0]!,
      {
        startAt: new Date(local(START, 9, 0)).toISOString(),
        endAt: new Date(local(START, 10, 0) + extra * MS_MIN).toISOString(),
        kind: 'nap',
      },
    ]
    const p1 = buildPlan({ ...input(200), history: shift(0), at })
    const p2 = buildPlan({ ...input(200), history: shift(20), at })
    assertDayInvariant(p1)
    assertDayInvariant(p2)
    const sig = (p: readonly Block[]) => p.filter((b) => b.minutes > 0).map((b) => `${b.kind}@${b.start}+${b.minutes}`).join(' ')
    expect(sig(p1)).not.toBe(sig(p2))
  })
})

describe('корректность входа', () => {
  it('противоречивые и невозможные дни дают явную причину', () => {
    expect(planInputError(input(200, 1260, 400))).toContain('отбой должен быть позже подъёма')
    expect(planInputError(input(200, 420, 900))).toContain('не помещается ни один сон')
    expect(planInputError({ ...input(200), child: { birthAt: 'не дата', edd: null, sex: null, softMode: false } })).toContain('дата родов')
    expect(planInputError({ ...input(200), child: { birthAt: fixtureDate(1), edd: null, sex: null, softMode: false } })).toContain('в будущем')
    expect(planInputError(pin(200, 400, 1260, { manualWindowMin: 3 }))).toContain('ручное окно')
  })

  it('корректный вход не даёт ошибки', () => {
    expect(planInputError(input(200, 420, 1230))).toBeNull()
  })

  it('отклонение от нормы — предупреждение, а не ошибка', () => {
    // Ночь 580 мин вне нормы 600–660 для 6 мес, но построимо.
    expect(planInputError(input(200, 400, 1260))).toBeNull()
    expect(planWarnings(input(200, 400, 1260)).some((w) => w.includes('ночь'))).toBe(true)
    // Полностью нормальные сутки — без предупреждений.
    expect(planWarnings(input(200, 420, 1230))).toEqual([])
  })
})

describe('ручная правка окна', () => {
  it('перебивает сетку и обучение', () => {
    expect(windowFor(kid(200, { manualWindowMin: 135 }), START, [])).toBe(135)
  })

  it('некорректная правка игнорируется', () => {
    const normal = windowFor(child(200), START, [])
    expect(windowFor(kid(200, { manualWindowMin: 3 }), START, [])).toBe(normal)
  })
})

describe('регресс выключается независимо от мягкого режима', () => {
  const age = 122 // старт полосы «4 месяца»
  it('в окне регресса окно короче, чем без него', () => {
    const on = windowFor(child(age), START, [])
    const off = windowFor(kid(age, { regressionEnabled: false }), START, [])
    expect(on).toBeLessThan(off)
  })

  it('мягкий режим не выключает регресс', () => {
    const on = windowFor(child(age), START, [])
    const soft = windowFor(kid(age, { softMode: true }), START, [])
    expect(soft).toBe(on)
  })

  it('inRegression уважает переключатель', () => {
    expect(inRegression(age)).toBe(true)
    expect(inRegression(age, { regressionEnabled: false })).toBe(false)
  })
})

describe('новорождённый режим', () => {
  it('до 8 недель расписания нет, дальше есть', () => {
    expect(cycleMode(child(30), START)).toBe(true)
    expect(cycleMode(child(60), START)).toBe(false)
  })
})

describe('короткий сон меняет отбой', () => {
  it('вариант «отбой раньше» действительно сдвигает отбой', () => {
    const plan = buildPlan(input(200))
    const nap = plan.find((b) => b.kind === 'nap')!
    nap.minutes = 30
    const options = compensate(input(200), plan, 0)
    const originalBed = plan.find((b) => b.kind === 'night')!.start
    const earlier = options.find((o) => o.reason === 'earlier-bedtime')!
    expect(earlier.plan.find((b) => b.kind === 'night')!.start).toBeLessThan(originalBed)
    for (const o of options) assertDayInvariant(o.plan)
  })
})

describe('выезд сохраняет факты', () => {
  it('сон до выезда не трогается, сон на выезде появляется', () => {
    const at = local(START, 12, 0)
    const hist: Entry[] = [
      { startAt: new Date(local(START, 2, 0)).toISOString(), endAt: new Date(local(START, 7, 0)).toISOString(), kind: 'night' },
      { startAt: new Date(local(START, 9, 0)).toISOString(), endAt: new Date(local(START, 10, 0)).toISOString(), kind: 'nap' },
    ]
    const plan = buildPlan({ ...input(200), history: hist, at })
    const shifted = travelShift(plan, 13 * 60, 120)
    assertDayInvariant(shifted)
    expect(shifted.some((b) => b.kind === 'nap' && b.start === 9 * 60 && b.minutes === 60)).toBe(true)
    expect(shifted.some((b) => b.kind === 'nap' && b.start === 13 * 60 && b.minutes >= 120)).toBe(true)
  })
})

describe('коридор отбоя', () => {
  it('до 9 мес 19:00–21:00, позже — до 21:30', () => {
    expect(bedtimeBounds(150)).toEqual({ earliest: 1140, latest: 1260 })
    expect(bedtimeBounds(400)).toEqual({ earliest: 1140, latest: 1290 })
  })
})

/* ===========================================================================
 * Регрессии по независимому ревью (E1–E7). Каждая закрепляет либо
 * воспроизведённый и исправленный дефект, либо уже верное поведение.
 * =========================================================================== */

const nightStart = (plan: readonly Block[]) => plan.find((b) => b.kind === 'night')!.start

describe('E1: ночь = 1440 − (отбой − подъём)', () => {
  it('корректные 07:00–20:00 принимаются, ночь 660, предупреждений нет', () => {
    const i = input(200, 7 * 60, 20 * 60)
    expect(planInputError(i)).toBeNull()
    expect(planWarnings(i)).toEqual([])
    const plan = buildPlan(i)
    assertDayInvariant(plan)
    const night = plan.find((b) => b.kind === 'night')!
    expect(night.start).toBe(20 * 60)
    expect(night.minutes).toBe(660)
  })

  it('warning называет настоящую ночь, а не перепутанный день', () => {
    // 400→1260: ночь 580, на 20 мин меньше нормы 600–660 для 200 дней.
    const w = planWarnings(input(200, 400, 1260)).find((s) => s.includes('ночь'))!
    expect(w).toContain('580')
  })
})

describe('E2: «отбой раньше» никогда не позже исходного', () => {
  /** План с коротким сном, заканчивающимся в `napEnd` при отбое 1200. */
  const planWithShortNapEnding = (napEnd: number): Block[] => {
    const bed = 1200
    const napStart = napEnd - 30
    const all: Block[] = [
      { start: 420, minutes: 150, kind: 'wake', advisory: false, regression: false },
      { start: 570, minutes: 60, kind: 'nap', advisory: false, regression: false },
      { start: 630, minutes: 150, kind: 'wake', advisory: false, regression: false },
      { start: 780, minutes: 60, kind: 'nap', advisory: false, regression: false },
      { start: 840, minutes: 150, kind: 'wake', advisory: false, regression: false },
      { start: 990, minutes: 60, kind: 'nap', advisory: false, regression: false },
      { start: 1050, minutes: Math.max(0, napStart - 1050), kind: 'wake', advisory: false, regression: false },
      { start: napStart, minutes: 30, kind: 'nap', advisory: false, regression: false },
    ]
    const blocks: Block[] = all.filter((b) => b.minutes > 0)
    const last = blocks[blocks.length - 1]!
    const end = last.start + last.minutes
    if (end < bed) blocks.push({ start: end, minutes: bed - end, kind: 'wake', advisory: false, regression: false })
    blocks.push({ start: bed, minutes: 1440 - bed, kind: 'night', advisory: false, regression: false })
    return blocks
  }
  const atE2 = local(START, 18, 0)
  const inpE2: PlanInput = { riseAt: 420, bedtime: 1200, child: child(200), history: [], softMode: false, at: atE2 }

  it.each([
    ['сон кончился за 20 мин до отбоя', 1180],
    ['сон кончился за 5 мин до отбоя', 1195],
    ['сон кончился ровно в отбой', 1200],
  ])('%s: каждый вариант держит инвариант и не отодвигает отбой', (_label, napEnd) => {
    const plan = planWithShortNapEnding(napEnd)
    const options = compensate(inpE2, plan, plan.filter((b) => b.kind === 'nap').length - 1)
    expect(options.length).toBeGreaterThan(0)
    for (const o of options) {
      assertDayInvariant(o.plan)
      expect(nightStart(o.plan)).toBeLessThanOrEqual(1200)
    }
    const earlier = options.find((o) => o.reason === 'earlier-bedtime')
    if (earlier) expect(nightStart(earlier.plan)).toBeLessThan(1200)
  })

  it('факт перешёл отбой: «отбой раньше» недоступен, а не отодвинут', () => {
    // Сон кончился в 1210 > bedtime 1200: ни один вариант не может начать ночь
    // раньше конца факта. «Раньше» тогда невозможно и не предлагается; «следующий
    // сон раньше» строится от факта и не начинается ночью раньше конца короткого сна.
    const plan = planWithShortNapEnding(1210)
    const options = compensate(inpE2, plan, plan.filter((b) => b.kind === 'nap').length - 1)
    expect(options.map((o) => o.reason)).toEqual(['sooner-nap'])
    assertDayInvariant(options[0]!.plan)
    expect(nightStart(options[0]!.plan)).toBeGreaterThanOrEqual(1210)
  })

  it('обычный случай по-прежнему даёт оба варианта, и отбой реально раньше', () => {
    const plan = buildPlan(input(200))
    const originalBed = nightStart(plan)
    plan.find((b) => b.kind === 'nap')!.minutes = 30
    const options = compensate(input(200), plan, 0)
    expect(options.map((o) => o.reason)).toEqual(['sooner-nap', 'earlier-bedtime'])
    const earlier = options.find((o) => o.reason === 'earlier-bedtime')!
    expect(nightStart(earlier.plan)).toBeLessThan(originalBed)
    expect(nightStart(options.find((o) => o.reason === 'sooner-nap')!.plan)).toBe(originalBed)
  })
})

describe('E3: сон на выезд начинается в from', () => {
  const at = local(START, 18, 0)
  const hist: Entry[] = [
    { startAt: new Date(local(START, 2, 0)).toISOString(), endAt: new Date(local(START, 7, 0)).toISOString(), kind: 'night' },
    { startAt: new Date(local(START, 9, 30)).toISOString(), endAt: new Date(local(START, 10, 0)).toISOString(), kind: 'nap' },
  ]

  it('travelShift(plan, 660, 120) ставит сон ровно на 660 длительностью 120, префикс сохранён', () => {
    const plan = buildPlan({ ...input(200, 420, 1200), history: hist, at })
    const prefix = plan.filter((b) => b.minutes > 0 && b.start + b.minutes <= 660)
    const shifted = travelShift(plan, 660, 120)
    assertDayInvariant(shifted)
    const nap = shifted.find((b) => b.kind === 'nap' && b.start === 660)
    expect(nap?.minutes).toBeGreaterThanOrEqual(120)
    for (const b of prefix) {
      expect(shifted.some((x) => x.kind === b.kind && x.start === b.start && x.minutes === b.minutes)).toBe(true)
    }
  })

  it('длительность на сетке 5 округляется к ближайшему, не в ноль', () => {
    const plan = buildPlan({ ...input(200, 420, 1200), history: hist, at })
    expect(travelShift(plan, 660, 123).find((b) => b.kind === 'nap' && b.start === 660)?.minutes).toBe(125)
  })
})

describe('E4: ручное окно перебивает сетку во всём плане', () => {
  it.each([[300], [60], [100], [135]])('manualWindowMin=%i: каждое окно плана равно ручному', (manual) => {
    const c = kid(200, { manualWindowMin: manual })
    expect(windowFor(c, START, [])).toBe(manual)
    expect(planInputError({ ...input(200, 420, 1200), child: c })).toBeNull()
    const plan = buildPlan({ ...input(200, 420, 1200), child: c })
    assertDayInvariant(plan)
    const wakes = plan.filter((b) => b.kind === 'wake' && b.minutes > 0)
    expect(wakes.length).toBeGreaterThan(0)
    for (const w of wakes) expect(w.minutes).toBe(manual)
  })

  it('ручное окно перебивает и якоря, и обучение', () => {
    const c = kid(200, { manualWindowMin: 100 })
    const at = local(START, 18, 0)
    const hist: Entry[] = [
      { startAt: new Date(local(START, 2, 0)).toISOString(), endAt: new Date(local(START, 7, 0)).toISOString(), kind: 'night' },
      { startAt: new Date(local(START, 9, 30)).toISOString(), endAt: new Date(local(START, 10, 0)).toISOString(), kind: 'nap' },
    ]
    const plan = buildPlan({ ...input(200, 420, 1200), child: c, history: hist, at })
    assertDayInvariant(plan)
    for (const w of plan.filter((b) => b.kind === 'wake' && b.minutes > 0 && b.start >= 10 * 60)) expect(w.minutes).toBe(100)
  })

  it('невозможное ручное окно — явная ошибка, а не тихая замена', () => {
    const c = kid(200, { manualWindowMin: 600 })
    expect(planInputError({ ...input(200, 420, 1200), child: c })).toContain('ручное окно 600 мин не помещается')
  })
})

describe('E5: недоношенный без ПДР — явная ошибка', () => {
  it('gestationWeeks 32 + edd null отклоняется', () => {
    expect(childAgeError(kid(10, { gestationWeeks: 32, edd: null }), START)).toContain('ПДР')
    expect(planInputError(pin(10, 400, 1200, { gestationWeeks: 32, edd: null }))).toContain('ПДР')
  })

  it('с ПДР — в порядке; доношенный без ПДР — в порядке', () => {
    expect(childAgeError(kid(10, { gestationWeeks: 32, edd: fixtureDate(42) }), START)).toBeNull()
    expect(childAgeError(kid(10, { gestationWeeks: 38, edd: null }), START)).toBeNull()
    expect(childAgeError(kid(10), START)).toBeNull()
  })
})

describe('E6: будущее истории не влияет ни на вес, ни на окна', () => {
  const at = local(START, 12, 0)
  const real: Entry[] = [
    { startAt: new Date(local(START, 9, 30)).toISOString(), endAt: new Date(local(START, 10, 0)).toISOString(), kind: 'nap' },
    { startAt: new Date(local(START, 12, 0)).toISOString(), endAt: new Date(local(START, 12, 30)).toISOString(), kind: 'nap' },
  ]
  const future: Entry[] = Array.from({ length: 13 }, (_, i) => ({
    startAt: new Date(local(START, 9, 30) + (i + 1) * MS_DAY).toISOString(),
    endAt: new Date(local(START, 10, 0) + (i + 1) * MS_DAY).toISOString(),
    kind: 'nap' as const,
  }))

  it('13 будущих дат не поднимают вес и не меняют окно', () => {
    const c = child(200)
    expect(learningWeight(real, at)).toBe(0)
    expect(learningWeight([...real, ...future], at)).toBe(0)
    expect(windowFor(c, at, [...real, ...future])).toBe(windowFor(c, at, real))
  })

  it('вес 0.7 достижим по ≥14 прошедшим суткам с записями', () => {
    const past: Entry[] = Array.from({ length: 14 }, (_, i) => ({
      startAt: new Date(local(START, 9, 30) - (i + 1) * MS_DAY).toISOString(),
      endAt: new Date(local(START, 10, 0) - (i + 1) * MS_DAY).toISOString(),
      kind: 'nap' as const,
    }))
    expect(learningWeight(past, at)).toBe(0.7)
    expect(learningWeight(past.slice(0, 13), at)).toBe(0.5)
    expect(learningWeight(past.slice(0, 3), at)).toBe(0.5)
    expect(learningWeight(past.slice(0, 2), at)).toBe(0)
  })

  it('окна считаются за последние 7 суток, стаж — по всем прошедшим', () => {
    const c = child(200)
    // 14 суток записей, но все старше 7 дней: стаж полный, свежих окон нет.
    const old = Array.from({ length: 14 }, (_, i) => ({
      startAt: new Date(local(START, 9, 30) - (i + 8) * MS_DAY).toISOString(),
      endAt: new Date(local(START, 10, 30) - (i + 8) * MS_DAY).toISOString(),
      kind: 'nap' as const,
    }))
    expect(learningWeight(old, at)).toBe(0.7)
    expect(windowFor(c, at, old)).toBe(windowFor(c, at, []))
  })
})

describe('E7: невалидный вход — явная ошибка', () => {
  it.each([
    ['отбой 2500', 420, 2500],
    ['NaN подъём', Number.NaN, 1200],
    ['NaN отбой', 420, Number.NaN],
    ['отрицательный подъём', -10, 1200],
    ['подъём 1440', 1440, 1200],
    ['отбой не позже подъёма', 900, 420],
    ['бесконечный отбой', 420, Number.POSITIVE_INFINITY],
  ])('%s: buildPlan бросает PlanInputError, а не битый план', (_label, rise, bed) => {
    expect(() => buildPlan(input(200, rise, bed))).toThrow(PlanInputError)
    expect(planInputError(input(200, rise, bed))).not.toBeNull()
  })

  it('невозможный, но осмысленный день всё ещё держит инвариант и озвучивает причину', () => {
    // Отбой сразу после подъёма: снов не помещается, но сутки не рвутся.
    const i = input(200, 420, 430)
    expect(planInputError(i)).toContain('не помещается ни один сон')
    assertDayInvariant(buildPlan(i))
  })
})

/* ===========================================================================
 * Второй независимый срез ревью: E8 / E9 / E10 + rebuildDayTail («не спал»).
 * =========================================================================== */

const MS_MIN_ = 60_000
const kidR = (over: Partial<Child> = {}): Child => ({ ...child(200), regressionEnabled: false, ...over })
const histR = (...naps: Array<[number, number]>): Entry[] => [
  { startAt: new Date(local(START, 2, 0)).toISOString(), endAt: new Date(local(START, 7, 0)).toISOString(), kind: 'night' },
  ...naps.map(([a, b]) => ({ startAt: new Date(local(START, 0, 0) + a * MS_MIN_).toISOString(), endAt: new Date(local(START, 0, 0) + b * MS_MIN_).toISOString(), kind: 'nap' as const })),
]
const inpR = (history: Entry[], over: Partial<Child> = {}): PlanInput => ({ ...input(200, 420, 1200), child: kidR(over), history, at: local(START, 18, 0) })

describe('E8: travelShift — только внутри суток, префикс сохраняет kind', () => {
  it('выезд до подъёма и после отбоя — PlanInputError, а не план на 1500 мин', () => {
    const base = buildPlan(inpR(histR([570, 600])))
    expect(() => travelShift(base, 360, 120)).toThrow(PlanInputError)
    expect(() => travelShift(base, 360, 120)).toThrow(/между подъёмом и отбоем/)
    expect(() => travelShift(base, 1200, 120)).toThrow(PlanInputError)
    expect(() => travelShift(base, 1300, 120)).toThrow(PlanInputError)
    expect(() => travelShift(base, 660, Number.NaN)).toThrow(PlanInputError)
    expect(() => travelShift(base, 660, 0)).toThrow(PlanInputError)
  })

  it('выезд внутри фактического сна: обрезанный префикс остаётся сном', () => {
    const base = buildPlan(inpR(histR([570, 600])))
    for (const raw of [585, 590, 599]) {
      const from = Math.round(raw / 5) * 5
      const shifted = travelShift(base, raw, 120)
      assertDayInvariant(shifted)
      const clipped = shifted.find((b) => b.start === 570)!
      expect(clipped.kind).toBe('nap')
      expect(clipped.minutes).toBe(from - 570)
      expect(shifted.some((b) => b.kind === 'nap' && b.start === from && b.minutes >= 120)).toBe(true)
      // Сон до выезда (570–600) не превратился в бодрствование нигде в плане.
      expect(shifted.filter((b) => b.kind === 'wake' && b.start < from && b.start + b.minutes > 570)).toEqual([])
    }
  })

  it('прошедший 660/120 остаётся верным', () => {
    const base = buildPlan(inpR(histR([570, 600])))
    const shifted = travelShift(base, 660, 120)
    assertDayInvariant(shifted)
    expect(shifted.find((b) => b.kind === 'nap' && b.start === 660)?.minutes).toBe(120)
  })
})

describe('E9: ручное окно.authoritative в хвосте после якорей', () => {
  const hist = histR([570, 600], [750, 780], [1020, 1080])

  it('факты 570–600, 750–780, 1020–1080 + manual 100: хвост 100, а не 120', () => {
    const inp = inpR(hist, { manualWindowMin: 100 })
    expect(planInputError(inp)).toBeNull()
    const plan = buildPlan(inp)
    assertDayInvariant(plan)
    // Все запланированные (не фактические) окна после последнего якоря = 100.
    const tail = plan.filter((b) => b.kind === 'wake' && b.minutes > 0 && b.start >= 1080)
    expect(tail.length).toBeGreaterThan(0)
    for (const w of tail) expect(w.minutes).toBe(100)
    // Отбой подстроился под ручное окно: 1080 + 100 = 1180, а не 1200.
    expect(nightStart(plan)).toBe(1180)
    expect(plan.find((b) => b.kind === 'night')!.minutes).toBe(1440 - 1180 + 420)
  })

  it('между якорями плановые окна — ручные; промежуток без планового сна не растягивается искусственно', () => {
    const plan = buildPlan(inpR(hist, { manualWindowMin: 100 }))
    const naps = plan.filter((b) => b.kind === 'nap' && b.minutes > 0)
    // Перед каждым плановым (не фактическим) сном окно = 100.
    const facts = new Set([570, 750, 1020])
    for (const n of naps.filter((b) => !facts.has(b.start))) {
      const before = plan.find((b) => b.kind === 'wake' && b.minutes > 0 && b.start + b.minutes === n.start)
      if (before) expect(before.minutes).toBe(100)
    }
    // Промежуток 780→1020 между двумя фактами, когда дневная квота снов уже
    // выбрана, — это не «окно перед сном», а фактическая пустота: движок не
    // вставляет туда фантомный сон и не режет её под ручное окно.
    const gap = plan.find((b) => b.kind === 'wake' && b.start === 780)!
    expect(gap.minutes).toBe(1020 - 780)
  })

  it('без ручного окна отбой на месте', () => {
    const plan = buildPlan(inpR(hist))
    expect(nightStart(plan)).toBe(1200)
  })
})

describe('E10: незаконченный сон не считается историей', () => {
  const at = local(START, 12, 0)

  it('два сна, кончающихся завтра, не поднимают вес и не двигают окно', () => {
    const real = histR([570, 600], [720, 750]).filter((e) => e.kind !== 'night')
    const long = (d: number): Entry => ({ startAt: new Date(local(START, 0, 0) - d * MS_DAY + 600 * MS_MIN_).toISOString(), endAt: new Date(local(START, 0, 0) + MS_DAY + 60 * MS_MIN_).toISOString(), kind: 'nap' })
    const withLong = [...real, long(1), long(2)]
    expect(learningWeight(withLong, at)).toBe(0)
    expect(windowFor(kidR(), at, withLong)).toBe(windowFor(kidR(), at, real))
  })

  it('когда эти сны закончились (at позже конца) — считаются', () => {
    const real = histR([570, 600], [720, 750]).filter((e) => e.kind !== 'night')
    const long = (d: number): Entry => ({ startAt: new Date(local(START, 0, 0) - d * MS_DAY + 600 * MS_MIN_).toISOString(), endAt: new Date(local(START, 0, 0) - d * MS_DAY + 650 * MS_MIN_).toISOString(), kind: 'nap' })
    const all = [...real, long(1), long(2)]
    expect(learningWeight(all, at)).toBe(0.5)
  })
})

describe('rebuildDayTail: «не спал» без фантомного сна', () => {
  const base = () => buildPlan(inpR(histR([570, 600])))
  const napsAfter = (p: readonly Block[], from: number) => p.filter((b) => b.kind === 'nap' && b.minutes > 0 && b.start >= from).length

  it('пропущенный сон не возвращается, снов после точки стало меньше', () => {
    const plan = base()
    const naps = plan.filter((b) => b.kind === 'nap' && b.minutes > 0)
    const victim = naps.find((b) => b.start > 600)!
    const before = napsAfter(plan, victim.start)
    const rebuilt = rebuildDayTail(plan, victim.start, before - 1)!
    assertDayInvariant(rebuilt)
    expect(rebuilt).not.toBeNull()
    expect(napsAfter(rebuilt, victim.start)).toBe(before - 1)
    // В точке пропуска нового сна нет — там бодрствование.
    expect(rebuilt.find((b) => b.kind === 'nap' && b.minutes > 0 && b.start === victim.start)).toBeUndefined()
    expect(rebuilt.find((b) => b.minutes > 0 && b.start <= victim.start && b.start + b.minutes > victim.start)!.kind).toBe('wake')
  })

  it('префикс до точки пропуска сохранён, отбой и ночь на месте', () => {
    const plan = base()
    const victim = plan.filter((b) => b.kind === 'nap' && b.minutes > 0).find((b) => b.start > 600)!
    const rebuilt = rebuildDayTail(plan, victim.start, 0)!
    assertDayInvariant(rebuilt)
    for (const b of plan.filter((x) => x.minutes > 0 && x.start + x.minutes <= victim.start)) {
      expect(rebuilt.some((x) => x.kind === b.kind && x.start === b.start && x.minutes === b.minutes)).toBe(true)
    }
    expect(nightStart(rebuilt)).toBe(nightStart(plan))
  })

  it('ноль снов после точки: день идёт до отбоя без фантома', () => {
    const plan = base()
    const rebuilt = rebuildDayTail(plan, 800, 0)!
    assertDayInvariant(rebuilt)
    expect(napsAfter(rebuilt, 800)).toBe(0)
    expect(rebuilt.filter((b) => b.kind === 'wake' && b.minutes > 0 && b.start >= 800).length).toBe(1)
  })

  it('вне суток — null; мусорное число снов — PlanInputError', () => {
    const plan = base()
    expect(rebuildDayTail(plan, 360, 1)).toBeNull()
    expect(rebuildDayTail(plan, 1300, 1)).toBeNull()
    expect(() => rebuildDayTail(plan, 700, -1)).toThrow(PlanInputError)
    expect(() => rebuildDayTail(plan, 700, 1.5)).toThrow(PlanInputError)
  })

  it('префикс, обрезанный в фактическом сне, остаётся сном', () => {
    const plan = base()
    const rebuilt = rebuildDayTail(plan, 585, 1)!
    assertDayInvariant(rebuilt)
    expect(rebuilt.find((b) => b.start === 570)!.kind).toBe('nap')
  })
})
