/**
 * Время для ИИ-агента. Сервер работает в часовом поясе семьи (process.env.TZ
 * выставляется из REZHIM_TZ при старте), поэтому «локальное» здесь = время семьи.
 */

const pad = (n: number) => String(n).padStart(2, '0');

/** ISO-метка с локальным смещением: 2026-12-07T14:30:00+03:00. */
export function localIso(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** «14:30». */
export const clockOf = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** Минуты на оси «сегодня» (могут быть > 1440 — это завтра) → «14:30» / «завтра 06:10». */
export function axisClock(minutes: number): string {
  const m = Math.round(minutes);
  const day = Math.floor(m / 1440);
  const inDay = ((m % 1440) + 1440) % 1440;
  const hhmm = `${pad(Math.floor(inDay / 60))}:${pad(inDay % 60)}`;
  return day >= 1 ? `завтра ${hhmm}` : day < 0 ? `вчера ${hhmm}` : hhmm;
}

/** «1 ч 20 мин», «45 мин». */
export function duration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h === 0) return `${rest} мин`;
  return rest === 0 ? `${h} ч` : `${h} ч ${rest} мин`;
}

const HHMM = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/;
const LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ZONED_DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Допуск «в будущем» — как у клиента (FUTURE_TOLERANCE_MS). */
const FUTURE_SLACK_MS = 5 * 60_000;

/**
 * Момент события из того, что сказал родитель агенту:
 *  • ничего — «сейчас»;
 *  • minutesAgo — «20 минут назад»;
 *  • «14:30» — сегодня в 14:30, а если это ещё не наступило — вчера (ночные записи);
 *  • ISO с зоной или без (без зоны — время семьи).
 * Возвращает миллисекунды или текст ошибки.
 */
export function parseWhen(at: string | undefined, minutesAgo: number | undefined, now: number): number | string {
  if (at !== undefined && minutesAgo !== undefined) return 'Укажите либо at, либо minutesAgo, не оба';
  if (minutesAgo !== undefined) return now - minutesAgo * 60_000;
  if (at === undefined || at.trim() === '') return now;
  const s = at.trim();

  const hm = HHMM.exec(s);
  if (hm) {
    const d = new Date(now);
    d.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
    let ms = d.getTime();
    if (ms > now + FUTURE_SLACK_MS) {
      const y = new Date(ms);
      y.setDate(y.getDate() - 1);
      ms = y.getTime();
    }
    return ms;
  }
  const local = LOCAL_DT.exec(s);
  if (local) {
    const [, y, mo, d, h, mi, sec] = local;
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec ?? 0)).getTime();
  }
  if (ZONED_DT.test(s)) {
    const ms = Date.parse(s);
    if (Number.isFinite(ms)) return ms;
  }
  return `Не понимаю время «${s}»: нужно ЧЧ:ММ (например 14:30) или ISO-дата со временем`;
}
