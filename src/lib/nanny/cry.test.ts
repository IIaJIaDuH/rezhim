import { describe, expect, it } from 'vitest'
import { CryDetector } from './cry.ts'

/** Прогнать детектор по кадрам 100 мс. */
function run(det: CryDetector, frames: { db: number; voice: number }[], start = 0) {
  const events: number[] = []
  frames.forEach((f, i) => {
    if (det.update(f, start + i * 100)) events.push(start + i * 100)
  })
  return events
}

const quiet = (n: number) => Array.from({ length: n }, () => ({ db: 40 + Math.random(), voice: 0.3 }))
const cry = (n: number) => Array.from({ length: n }, () => ({ db: 62, voice: 0.7 }))

describe('детектор плача', () => {
  it('тишина и короткий хлопок — не плач', () => {
    const det = new CryDetector('medium')
    expect(run(det, [...quiet(50), ...cry(5), ...quiet(50)])).toEqual([])
  })

  it('пара секунд громкого голоса — плач, затем пауза в минуту', () => {
    const det = new CryDetector('medium')
    const events = run(det, [...quiet(50), ...cry(40), ...quiet(10), ...cry(40)])
    expect(events).toHaveLength(1)
  })

  it('громкий, но не голосовой шум (гул) не срабатывает', () => {
    const det = new CryDetector('high')
    const hum = Array.from({ length: 60 }, () => ({ db: 65, voice: 0.1 }))
    expect(run(det, [...quiet(50), ...hum])).toEqual([])
  })

  it('чувствительность: тихое хныканье слышит только «высокая»', () => {
    const whimper = Array.from({ length: 40 }, () => ({ db: 52, voice: 0.6 }))
    expect(run(new CryDetector('low'), [...quiet(50), ...whimper])).toEqual([])
    expect(run(new CryDetector('high'), [...quiet(50), ...whimper])).toHaveLength(1)
  })

  it('фон подстраивается: постоянный белый шум не считается плачем', () => {
    const det = new CryDetector('medium')
    const noise = Array.from({ length: 600 }, () => ({ db: 58, voice: 0.5 }))
    const events = run(det, [...quiet(20), ...noise])
    // Начало шума может сработать один раз, дальше фон его «съедает».
    expect(events.length).toBeLessThanOrEqual(1)
    expect(det.floorDb!).toBeGreaterThan(50)
  })
})
