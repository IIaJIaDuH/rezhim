import { describe, expect, it } from 'vitest'
import {
  BANDS,
  CLAMP_HI,
  CLAMP_LO,
  GRID,
  MINUTES_PER_DAY,
  NORMS,
  bandFor,
  median,
  windowCorridor,
} from './bands.ts'

describe('нормы из norms.json', () => {
  it('полос загружено ровно 14, как в ТЗ §5.2', () => {
    expect(BANDS.length).toBe(14)
    expect(NORMS.bands.length).toBe(14)
  })

  it('полосы покрывают возраст без разрывов от 0', () => {
    expect(BANDS[0]!.fromDays).toBe(0)
    for (let i = 1; i < BANDS.length; i++) {
      expect(BANDS[i]!.fromDays).toBe(BANDS[i - 1]!.toDays)
    }
  })

  it('у каждой полосы верхняя граница не ниже нижней', () => {
    for (const b of BANDS) {
      expect(b.wwMax).toBeGreaterThanOrEqual(b.wwMin)
      expect(b.dayMax).toBeGreaterThanOrEqual(b.dayMin)
      expect(b.nightMax).toBeGreaterThanOrEqual(b.nightMin)
      expect(b.totalMax).toBeGreaterThanOrEqual(b.totalMin)
      expect(b.napsMax).toBeGreaterThanOrEqual(b.napsMin)
    }
  })

  it('мета-константы согласованы с экспортом модуля', () => {
    expect(NORMS.meta.minutesPerDay).toBe(MINUTES_PER_DAY)
    expect(NORMS.meta.gridMin).toBe(GRID)
    expect(NORMS.meta.clampLo).toBe(CLAMP_LO)
    expect(NORMS.meta.clampHi).toBe(CLAMP_HI)
  })
})

describe('bandFor', () => {
  it('попадает в нужную полосу', () => {
    expect(bandFor(0).fromDays).toBe(0)
    expect(bandFor(200)).toBe(BANDS.find((b) => 200 >= b.fromDays && 200 < b.toDays))
  })

  it('за таблицей — крайняя полоса', () => {
    expect(bandFor(5000)).toBe(BANDS[BANDS.length - 1])
  })

  it('отрицательный и NaN возраст — первая полоса', () => {
    expect(bandFor(-10)).toBe(BANDS[0])
    expect(bandFor(Number.NaN)).toBe(BANDS[0])
  })
})

describe('коридор окна', () => {
  it('70–130 % середины, но внутри полосы', () => {
    for (const b of BANDS) {
      const mid = median(b.wwMin, b.wwMax)
      const { lo, hi } = windowCorridor(b)
      expect(lo).toBeGreaterThanOrEqual(b.wwMin)
      expect(hi).toBeLessThanOrEqual(b.wwMax)
      expect(lo).toBeGreaterThanOrEqual(mid * CLAMP_LO - GRID)
      expect(hi).toBeLessThanOrEqual(mid * CLAMP_HI + GRID)
      expect(hi).toBeGreaterThanOrEqual(lo)
    }
  })
})
