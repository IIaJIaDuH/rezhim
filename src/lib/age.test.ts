import { describe, expect, it } from 'vitest'
import {
  calendarDay,
  childAgeError,
  correctedAgeDays,
  gestationalWeeks,
  isPremature,
  manualWindowError,
  ageDays,
  type Child,
} from './age.ts'

const MS_DAY = 86_400_000
const START = Date.parse('2026-03-01T00:00:00.000Z')

const kid = (over: Partial<Child> = {}): Child => ({
  birthAt: new Date(START - 100 * MS_DAY).toISOString(),
  edd: null,
  sex: 'm',
  softMode: false,
  ...over,
})

describe('срок родов', () => {
  it('без ПДР и без ввода — 40 недель', () => {
    expect(gestationalWeeks(new Date(START).toISOString(), null)).toBe(40)
  })

  it('ПДР на 6 недель позже родов — 34 недели', () => {
    const birth = new Date(START).toISOString()
    const edd = new Date(START + 42 * MS_DAY).toISOString()
    expect(gestationalWeeks(birth, edd)).toBeCloseTo(34, 5)
  })

  it('явный ввод родителя важнее расчёта от ПДР', () => {
    expect(gestationalWeeks(new Date(START).toISOString(), null, 32)).toBe(32)
  })

  it('неправдоподобный ввод игнорируется, считаем от ПДР', () => {
    const edd = new Date(START + 42 * MS_DAY).toISOString()
    expect(gestationalWeeks(new Date(START).toISOString(), edd, 99)).toBeCloseTo(34, 5)
  })
})

describe('недоношенность', () => {
  it('срок < 37 недель — недоношенный', () => {
    expect(isPremature(kid({ edd: new Date(START + 42 * MS_DAY).toISOString() }))).toBe(true)
  })

  it('срок >= 37 недель — нет', () => {
    expect(isPremature(kid())).toBe(false)
  })

  it('до 3 мес возраст от ПДР, дальше фактический', () => {
    // Reproduce local calendar dates, independently of UTC offset and DST.
    const pre = kid({ birthAt: '2026-03-01', edd: '2026-04-12' })
    expect(correctedAgeDays(pre, new Date(2026, 3, 12, 12).getTime())).toBe(0)
    expect(correctedAgeDays(pre, new Date(2026, 5, 29, 12).getTime())).toBe(120)
  })
})

describe('ошибки возраста', () => {
  it('корректный ребёнок — без ошибки', () => {
    expect(childAgeError(kid(), START)).toBeNull()
  })

  it('кривая или будущая дата родов — явная причина', () => {
    expect(childAgeError(kid({ birthAt: 'мусор' }), START)).toContain('дата родов')
    expect(childAgeError(kid({ birthAt: new Date(START + MS_DAY).toISOString() }), START)).toContain('в будущем')
  })

  it('кривая ПДР — явная причина', () => {
    expect(childAgeError(kid({ edd: 'мусор' }), START)).toContain('ПДР')
  })
})

describe('ручное окно', () => {
  it('пустое — не ошибка', () => {
    expect(manualWindowError(kid())).toBeNull()
    expect(manualWindowError(kid({ manualWindowMin: null }))).toBeNull()
  })

  it('слишком маленькое или большое — явная причина', () => {
    expect(manualWindowError(kid({ manualWindowMin: 3 }))).toContain('меньше 5')
    expect(manualWindowError(kid({ manualWindowMin: 900 }))).toContain('10 часов')
  })

  it('в диапазоне — не ошибка', () => {
    expect(manualWindowError(kid({ manualWindowMin: 135 }))).toBeNull()
  })
})

describe('U1: дата родов — календарный день, а не мгновение', () => {
  const noon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0).getTime()

  it('родившийся сегодня виден до полудня: полдень сегодняшней даты — не будущее', () => {
    const bornToday = kid({ birthAt: new Date(noon(2026, 3, 1)).toISOString() })
    const atTen = new Date(2026, 2, 1, 10, 0).getTime()
    expect(childAgeError(bornToday, atTen)).toBeNull()
    expect(ageDays(bornToday.birthAt, atTen)).toBe(0)
  })

  it('завтрашняя дата по-прежнему отвергается', () => {
    const tomorrow = kid({ birthAt: new Date(noon(2026, 3, 2)).toISOString() })
    expect(childAgeError(tomorrow, new Date(2026, 2, 1, 10, 0).getTime())).toContain('в будущем')
    expect(childAgeError(tomorrow, new Date(2026, 2, 1, 23, 59).getTime())).toContain('в будущем')
  })

  it('возраст не отстаёт на сутки между 00:00 и 12:00', () => {
    const bornYesterday = kid({ birthAt: new Date(noon(2026, 2, 28)).toISOString() })
    // Раньше floor((at - полдень)/сутки) давал 0 до 12:00; календарно — уже 1 сутки.
    expect(ageDays(bornYesterday.birthAt, new Date(2026, 2, 1, 10, 0).getTime())).toBe(1)
    expect(ageDays(bornYesterday.birthAt, new Date(2026, 2, 1, 14, 0).getTime())).toBe(1)
  })

  it('календарная дата: bare YYYY-MM-DD — сам день; невозможные даты отвергаются', () => {
    expect(calendarDay('2026-03-01')).toBe(new Date(2026, 2, 1).getTime())
    expect(calendarDay('2026-02-31')).toBeNaN()
    expect(calendarDay('2026-13-01')).toBeNaN()
    expect(calendarDay('мусор')).toBeNaN()
    expect(calendarDay('')).toBeNaN()
    expect(calendarDay(null)).toBeNaN()
    // ISO со смещением: берём день, записанный в строке, а не локальный после перевода.
    expect(calendarDay('2026-03-01T23:30:00+05:00')).toBe(new Date(2026, 2, 1).getTime())
  })

  it('полоска возраста утром та же, что вечером (нет скачка в полдень)', () => {
    const born60dAgo = kid({ birthAt: new Date(noon(2026, 0, 1)).toISOString() })
    const morning = new Date(2026, 2, 1, 7, 0).getTime()
    const evening = new Date(2026, 2, 1, 20, 0).getTime()
    expect(correctedAgeDays(born60dAgo, morning)).toBe(correctedAgeDays(born60dAgo, evening))
  })
})
