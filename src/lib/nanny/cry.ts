/** Детектор плача для телефона-камеры. Чистая логика без WebAudio — тестируется
 *  на синтетических уровнях; `measure()` снимает признаки с AnalyserNode.
 *
 *  Плач — это громко (заметно выше фона комнаты), долго (секунды, а не хлопок
 *  двери) и в голосовой полосе частот (≈250–4000 Гц). Фон подстраивается сам:
 *  телевизор за стеной или белый шум не считаются плачем. */

export type Sensitivity = 'low' | 'medium' | 'high'

export const SENSITIVITY: Record<Sensitivity, { riseDb: number; minMs: number; label: string }> = {
  low: { riseDb: 22, minMs: 3_000, label: 'Только громкий плач' },
  medium: { riseDb: 15, minMs: 2_000, label: 'Обычная' },
  high: { riseDb: 10, minMs: 1_200, label: 'Любое хныканье' },
}

export type Sample = {
  /** Громкость, дБ (условная шкала 0…100, где 0 — тишина). */
  db: number
  /** Доля энергии в голосовой полосе, 0…1. */
  voice: number
}

export type CryEvent = { kind: 'cry'; levelDb: number }

const COOLDOWN_MS = 60_000
const VOICE_MIN = 0.35

export class CryDetector {
  private floor: number | null = null
  private history: { t: number; loud: boolean }[] = []
  private cooldownUntil = 0
  /** Последний уровень над фоном — для индикатора на экране. */
  level = 0

  constructor(private sensitivity: Sensitivity = 'medium') {}

  setSensitivity(s: Sensitivity): void {
    this.sensitivity = s
    this.history = []
  }

  get floorDb(): number | null {
    return this.floor
  }

  update(sample: Sample, t: number): CryEvent | null {
    const { riseDb, minMs } = SENSITIVITY[this.sensitivity]
    if (this.floor === null) this.floor = sample.db
    const over = sample.db - this.floor
    this.level = Math.max(0, over)

    // Фон: быстро вниз (стало тише), медленно вверх (не «привыкаем» к плачу).
    if (over < 3) this.floor += (sample.db - this.floor) * 0.05
    else this.floor += (sample.db - this.floor) * 0.002

    const loud = over >= riseDb && sample.voice >= VOICE_MIN
    this.history.push({ t, loud })
    const windowMs = minMs * 1.6
    while (this.history.length && t - this.history[0]!.t > windowMs) this.history.shift()

    if (t < this.cooldownUntil) return null
    let loudMs = 0
    for (let i = 1; i < this.history.length; i++) {
      if (this.history[i]!.loud) loudMs += this.history[i]!.t - this.history[i - 1]!.t
    }
    if (loudMs >= minMs) {
      this.cooldownUntil = t + COOLDOWN_MS
      this.history = []
      return { kind: 'cry', levelDb: Math.round(over) }
    }
    return null
  }
}

/** Признаки звука с анализатора: громкость и доля голосовой полосы. */
export function measure(analyser: AnalyserNode, time: Float32Array<ArrayBuffer>, freq: Float32Array<ArrayBuffer>): Sample {
  analyser.getFloatTimeDomainData(time)
  let sum = 0
  for (let i = 0; i < time.length; i++) sum += time[i]! * time[i]!
  const rms = Math.sqrt(sum / time.length)
  const db = Math.max(0, 20 * Math.log10(rms + 1e-9) + 100)

  analyser.getFloatFrequencyData(freq)
  const binHz = analyser.context.sampleRate / analyser.fftSize
  let total = 0
  let voice = 0
  for (let i = 1; i < freq.length; i++) {
    const hz = i * binHz
    if (hz < 50 || hz > 8_000) continue
    const p = 10 ** (freq[i]! / 10)
    total += p
    if (hz >= 250 && hz <= 4_000) voice += p
  }
  return { db, voice: total > 0 ? voice / total : 0 }
}
