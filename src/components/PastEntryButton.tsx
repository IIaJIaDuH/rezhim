import { useRef, useState, type FormEvent } from 'react'
import { calendarDay } from '../lib/age.ts'
import { triggerHaptic } from '../lib/appearance/haptics.ts'
import { AMOUNT_ML_MAX, DURATION_SEC_MAX, NOTE_MAX_LENGTH, type DiaperRow, type EntryType, type FeedRow, type SleepRow } from '../lib/model.ts'
import { deleteEntry, saveDiaper, saveFeed, saveSleep } from '../lib/repository.ts'
import { useAtmosphere } from '../hooks/useAtmosphere.ts'
import { DIAPER_KIND_LABEL, FEED_KIND_LABEL, SLEEP_KIND_LABEL, errorMessage, fromLocalInput, MS_MIN, toLocalInput } from '../ui/format.ts'
import type { UndoPush } from '../ui/types.ts'
import { Field, Modal, inputClass } from './Modal.tsx'
import { AppIcon } from './ui/AppIcon.tsx'

const buttons = [
  ['feed', 'Кормление'], ['sleep', 'Сон'], ['diaper', 'Подгузник'],
] as const
const localMinute = (ms: number) => toLocalInput(new Date(ms).toISOString())

type Props = {
  now: number
  birthAt: string
  undo: UndoPush
  initialType?: EntryType
  onSaved?: (type: EntryType) => void
}

export function PastEntryButton(props: Props) {
  const [open, setOpen] = useState(false)
  const birth = calendarDay(props.birthAt)
  if (!Number.isFinite(birth) || birth > props.now) return null
  return (
    <>
      <button type="button" className="tap tile inline-flex w-full items-center justify-center gap-2 rounded-2xl px-2 text-[15px] font-medium"
        onClick={() => setOpen(true)} aria-haspopup="dialog">
        <AppIcon name="rotateCcw" className="h-4 w-4 shrink-0 text-[var(--accent)]" />
        Записать задним числом
      </button>
      {open && <PastEntryDialog {...props} birth={birth} close={() => setOpen(false)} />}
    </>
  )
}

function PastEntryDialog({ now, birth, initialType = 'feed', undo, onSaved, close }: Props & { birth: number; close: () => void }) {
  const { preferences } = useAtmosphere()
  const [type, setType] = useState<EntryType>(initialType)
  const [feed, setFeed] = useState<FeedRow['kind']>('bottle')
  const [diaper, setDiaper] = useState<DiaperRow['kind']>('wet')
  const [sleep, setSleep] = useState<SleepRow['kind']>('nap')
  const [at, setAt] = useState(() => localMinute(Math.max(birth, now - 10 * MS_MIN)))
  const [end, setEnd] = useState(() => localMinute(now))
  const [amount, setAmount] = useState('')
  const [minutes, setMinutes] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const labels = type === 'sleep' ? SLEEP_KIND_LABEL : type === 'diaper' ? DIAPER_KIND_LABEL : FEED_KIND_LABEL
  const kind = type === 'sleep' ? sleep : type === 'diaper' ? diaper : feed
  const breast = feed === 'breast_l' || feed === 'breast_r'

  async function save(event: FormEvent) {
    event.preventDefault()
    if (lock.current) return
    const startAt = fromLocalInput(at)
    const endAt = fromLocalInput(end)
    if (!startAt || toLocalInput(startAt) !== at) return setError('Укажите местную дату и время.')
    if (Date.parse(startAt) < birth) return setError('Дата раньше дня рождения.')
    if (Date.parse(startAt) > now) return setError('Время события ещё не наступило.')
    if (type === 'sleep') {
      if (!endAt || toLocalInput(endAt) !== end) return setError('Укажите, когда малыш проснулся.')
      if (Date.parse(endAt) <= Date.parse(startAt)) return setError('Конец сна должен быть позже начала. Проверьте обе даты.')
      if (Date.parse(endAt) > now) return setError('Конец сна ещё не наступил.')
    }
    const volume = type === 'feed' && !breast && amount.trim() ? Number(amount) : null
    const duration = type === 'feed' && breast && minutes.trim() ? Number(minutes) : null
    if (volume !== null && (!/^\d+$/.test(amount.trim()) || volume > AMOUNT_ML_MAX)) {
      return setError(`Объём — целое число от 0 до ${AMOUNT_ML_MAX} мл.`)
    }
    if (duration !== null && (!/^\d+$/.test(minutes.trim()) || duration <= 0 || duration * 60 > DURATION_SEC_MAX)) {
      return setError(`Длительность — целое число от 1 до ${DURATION_SEC_MAX / 60} минут.`)
    }
    if (duration !== null && Date.parse(startAt) + duration * MS_MIN > now) return setError('Конец кормления ещё не наступил.')
    lock.current = true
    setBusy(true)
    setError('')
    try {
      // Создаём ровно одну запись в общей транзакции репозитория, без запуска таймера.
      const id = type === 'sleep'
        ? await saveSleep({ startAt, endAt, kind: sleep })
        : type === 'diaper'
          ? await saveDiaper({ at: startAt, kind: diaper })
          : await saveFeed({ at: startAt, kind: feed, amountMl: volume, durationSec: duration === null ? null : duration * 60, note })
      triggerHaptic('light', preferences.haptics)
      undo('Запись добавлена в журнал', 'Отменить', () => deleteEntry(type, id))
      onSaved?.(type)
      close()
    } catch (cause) {
      triggerHaptic('warn', preferences.haptics)
      const message = errorMessage(cause)
      setError(message.startsWith('Сон пересекается') ? 'Сон пересекается с другим сном. Проверьте время в журнале.' : message)
      lock.current = false
      setBusy(false)
    }
  }

  return (
    <Modal title="Записать задним числом" onClose={close}>
      <form onSubmit={save} noValidate>
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3.5">
          <div className="grid grid-cols-[1.35fr_0.7fr_1.25fr] gap-1.5" role="group" aria-label="Событие">
            {buttons.map(([key, label]) => (
              <button key={key} type="button" className="tap tile rounded-xl px-1 text-[13px] font-medium"
                aria-pressed={type === key} onClick={() => { setType(key); setError('') }}>{label}</button>
            ))}
          </div>
          <Field label="Тип" htmlFor="past-kind">
            <select id="past-kind" className={inputClass} value={kind} onChange={(e) => {
              const value = e.target.value
              if (type === 'sleep') setSleep(value as SleepRow['kind'])
              else if (type === 'diaper') setDiaper(value as DiaperRow['kind'])
              else setFeed(value as FeedRow['kind'])
              setError('')
            }}>
              {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </Field>
          <Field label={type === 'sleep' ? 'Начало сна' : type === 'feed' && breast ? 'Начало кормления' : 'Время'} htmlFor="past-at">
            <input id="past-at" type="datetime-local" value={at} className={inputClass + ' min-w-0'}
              required min={localMinute(birth)} max={localMinute(now)} onChange={(e) => setAt(e.target.value)} />
          </Field>
          <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Быстрый выбор времени">
            {[10, 30, 60].map((minutes) => {
              const instant = now - minutes * MS_MIN
              return (
                <button key={minutes} type="button" disabled={instant < birth} aria-pressed={at === localMinute(instant)}
                  className="tap tile rounded-xl px-1 text-[13px] font-medium disabled:opacity-40"
                  onClick={() => { setAt(localMinute(instant)); setError('') }}>
                  {minutes === 60 ? 'Час назад' : `${minutes} мин назад`}
                </button>
              )
            })}
          </div>
          {type === 'sleep' && (
            <Field label="Конец сна" htmlFor="past-end" hint="Запишем завершённый сон, не меняя текущий таймер.">
              <input id="past-end" type="datetime-local" value={end} required min={at} max={localMinute(now)}
                className={inputClass + ' min-w-0'} onChange={(e) => setEnd(e.target.value)} />
            </Field>
          )}
          {type === 'feed' && (
            <>
              {breast ? (
                <Field label="Длительность, мин (необязательно)" htmlFor="past-minutes">
                  <input id="past-minutes" inputMode="numeric" className={inputClass} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
                </Field>
              ) : (
                <Field label="Объём, мл (необязательно)" htmlFor="past-amount">
                  <input id="past-amount" inputMode="numeric" className={inputClass} value={amount} onChange={(e) => setAmount(e.target.value)} />
                </Field>
              )}
              <Field label="Заметка (необязательно)" htmlFor="past-note">
                <input id="past-note" maxLength={NOTE_MAX_LENGTH} className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
              </Field>
            </>
          )}
          {error && <p role="alert" className="rounded-xl bg-[var(--tint-feed)] p-3 text-sm text-[var(--warn)]">{error}</p>}
          <button type="submit" className="tap primary w-full rounded-2xl disabled:opacity-60">{busy ? 'Сохраняем…' : 'Сохранить'}</button>
        </fieldset>
      </form>
    </Modal>
  )
}
