import type { DayPhase } from './types.ts'

export const MINUTES_IN_DAY = 1440
export const TRANSITION_HALF_WINDOW_MIN = 20

interface PhaseSegment {
  phase: DayPhase
  start: number
  end: number
}

export const PHASE_SEGMENTS: readonly PhaseSegment[] = [
  { phase: 'deep-night', start: 0, end: 300 },
  { phase: 'dawn', start: 300, end: 420 },
  { phase: 'morning', start: 420, end: 600 },
  { phase: 'day', start: 600, end: 1020 },
  { phase: 'sunset', start: 1020, end: 1200 },
  { phase: 'evening', start: 1200, end: 1440 },
]

export function normalizeMinutes(minutesSinceMidnight: number): number {
  if (!Number.isFinite(minutesSinceMidnight)) return 0
  return ((minutesSinceMidnight % MINUTES_IN_DAY) + MINUTES_IN_DAY) % MINUTES_IN_DAY
}

export function getDayPhase(minutesSinceMidnight: number): DayPhase {
  const m = normalizeMinutes(minutesSinceMidnight)
  for (const seg of PHASE_SEGMENTS) {
    if (m >= seg.start && m < seg.end) return seg.phase
  }
  return 'deep-night'
}

export function getNextPhase(phase: DayPhase): DayPhase {
  const index = PHASE_SEGMENTS.findIndex((s) => s.phase === phase)
  return PHASE_SEGMENTS[(index + 1) % PHASE_SEGMENTS.length]!.phase
}

export interface PhaseTransition {
  currentPhase: DayPhase
  nextPhase: DayPhase
  fromPhase: DayPhase
  toPhase: DayPhase
  /** 0..1 across the active boundary transition window (0 when stable inside a phase). */
  transitionProgress: number
}

const BOUNDARIES: ReadonlyArray<{ at: number; from: DayPhase; to: DayPhase }> = [
  { at: 0, from: 'evening', to: 'deep-night' },
  { at: 300, from: 'deep-night', to: 'dawn' },
  { at: 420, from: 'dawn', to: 'morning' },
  { at: 600, from: 'morning', to: 'day' },
  { at: 1020, from: 'day', to: 'sunset' },
  { at: 1200, from: 'sunset', to: 'evening' },
]

function signedCircularDistance(minute: number, boundary: number): number {
  let diff = minute - boundary
  if (diff > MINUTES_IN_DAY / 2) diff -= MINUTES_IN_DAY
  if (diff < -MINUTES_IN_DAY / 2) diff += MINUTES_IN_DAY
  return diff
}

export function getPhaseTransition(minutesSinceMidnight: number): PhaseTransition {
  const m = normalizeMinutes(minutesSinceMidnight)
  const currentPhase = getDayPhase(m)
  const nextPhase = getNextPhase(currentPhase)

  for (const b of BOUNDARIES) {
    const dist = signedCircularDistance(m, b.at)
    if (dist >= -TRANSITION_HALF_WINDOW_MIN && dist < TRANSITION_HALF_WINDOW_MIN) {
      const progress = (dist + TRANSITION_HALF_WINDOW_MIN) / (TRANSITION_HALF_WINDOW_MIN * 2)
      return {
        currentPhase,
        nextPhase,
        fromPhase: b.from,
        toPhase: b.to,
        transitionProgress: progress,
      }
    }
  }

  return {
    currentPhase,
    nextPhase,
    fromPhase: currentPhase,
    toPhase: nextPhase,
    transitionProgress: 0,
  }
}

export function getTransitionProgress(minutesSinceMidnight: number): number {
  return getPhaseTransition(minutesSinceMidnight).transitionProgress
}

export function getGreeting(minutesSinceMidnight: number): string {
  const m = normalizeMinutes(minutesSinceMidnight)
  if (m >= 300 && m < 720) return 'Доброе утро'
  if (m >= 720 && m < 1080) return 'Добрый день'
  if (m >= 1080 && m < 1380) return 'Добрый вечер'
  return 'Доброй ночи'
}
