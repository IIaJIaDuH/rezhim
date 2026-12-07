import { useMemo, useState } from 'react'
import type { DiaperRow, EntryType, FeedRow, SleepRow } from '@rezhim/core/model.ts'
import { deleteEntry, restoreEntry, saveDiaper, saveFeed, saveSleep } from '../lib/repository.ts'
import { Empty, ErrorView, Loading, ScreenHeader } from '../components/States.tsx'
import { BlobIcon, BottleIcon, BreastIcon, ChevronIcon, DiaperIcon, DropIcon, JournalIcon, MixedIcon, MoonIcon, SpoonIcon, SunIcon } from '../components/Icons.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import {
  DIAPER_KIND_LABEL,
  FEED_KIND_LABEL,
  SLEEP_KIND_LABEL,
  dayLabel,
  durationText,
  errorMessage,
  fromLocalInput,
  hhmm,
  plural,
  toLocalInput,
} from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'

type Row =
  | { type: 'sleep'; at: number; entry: SleepRow }
  | { type: 'feed'; at: number; entry: FeedRow }
  | { type: 'diaper'; at: number; entry: DiaperRow }

const FILTERS = [
  { id: 'all', label: 'все', Icon: JournalIcon },
  { id: 'sleep', label: 'сон', Icon: MoonIcon },
  { id: 'feed', label: 'кормление', Icon: BottleIcon },
  { id: 'diaper', label: 'подгузник', Icon: DiaperIcon },
] as const

const TONE = { sleep: 't-sleep', feed: 't-feed', diaper: 't-diaper' } as const

/** Иконка строки по типу и виду записи. */
function RowIcon({ row }: { row: Row }) {
  if (row.type === 'sleep') return row.entry.kind === 'night' ? <MoonIcon size={20} /> : <SunIcon size={20} />
  if (row.type === 'feed') {
    const k = row.entry.kind
    if (k === 'bottle') return <BottleIcon size={20} />
    if (k === 'solid') return <SpoonIcon size={20} />
    return <BreastIcon size={20} className={k === 'breast_r' ? '-scale-x-100' : ''} />
  }
  const k = row.entry.kind
  return k === 'wet' ? <DropIcon size={20} /> : k === 'dirty' ? <BlobIcon size={20} /> : <MixedIcon size={20} />
}

type FilterId = (typeof FILTERS)[number]['id']

const atOf = (r: Row): number => (r.type === 'sleep' ? Date.parse(r.entry.startAt) : Date.parse(r.entry.at))

function summary(row: Row): string {
  if (row.type === 'sleep') {
    const kind = SLEEP_KIND_LABEL[row.entry.kind]
    if (row.entry.endAt === null) return `${kind} — идёт`
    const minutes = (Date.parse(row.entry.endAt) - Date.parse(row.entry.startAt)) / 60_000
    return `${kind} · ${durationText(minutes)}`
  }
  if (row.type === 'feed') {
    const parts: string[] = [FEED_KIND_LABEL[row.entry.kind]]
    if (row.entry.durationSec) parts.push(durationText(Math.round(row.entry.durationSec / 60)))
    if (row.entry.amountMl) parts.push(`${row.entry.amountMl} мл`)
    if (row.entry.note) parts.push(row.entry.note)
    return parts.join(' · ')
  }
  return DIAPER_KIND_LABEL[row.entry.kind]
}

export default function Journal({ data, now, undo }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const [filter, setFilter] = useState<FilterId>('all')
  const [editing, setEditing] = useState<Row | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)

  const rows = useMemo<Row[]>(() => {
    if (!snapshot) return []
    const out: Row[] = []
    for (const s of snapshot.sleeps) if (s.deletedAt === null) out.push({ type: 'sleep', at: Date.parse(s.startAt), entry: s })
    for (const f of snapshot.feeds) if (f.deletedAt === null) out.push({ type: 'feed', at: Date.parse(f.at), entry: f })
    for (const d of snapshot.diapers) if (d.deletedAt === null) out.push({ type: 'diaper', at: Date.parse(d.at), entry: d })
    return out
      .filter((r) => filter === 'all' || r.type === filter)
      .filter((r) => Number.isFinite(atOf(r)))
      .sort((a, b) => atOf(b) - atOf(a))
  }, [snapshot, filter])

  const groups = useMemo(() => {
    const byDay = new Map<number, Row[]>()
    for (const r of rows) {
      const day = new Date(atOf(r)).setHours(0, 0, 0, 0)
      const list = byDay.get(day)
      if (list) list.push(r)
      else byDay.set(day, [r])
    }
    return [...byDay.entries()].sort((a, b) => b[0] - a[0])
  }, [rows])

  if (loading && !snapshot) return <Loading rows={6} />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenHeader title="Журнал" />
        <Empty title="Записей ещё нет" hint="Первый сон записывается кнопкой внизу «Сейчас», там же кормление и подгузник." />
      </div>
    )
  }

  async function remove(row: Row) {
    setNote(null)
    try {
      await deleteEntry(row.type, row.entry.id)
      setEditing(null)
      undo.push('запись удалена', 'Вернуть', () => restoreEntry(row.type, row.entry.id))
    } catch (e) {
      // Ошибка удаления остаётся в открытом диалоге, а не в инертном фоне.
      setSaveError(errorMessage(e))
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <ScreenHeader
        title="Журнал"
        kicker="Всё, что записано"
        aside={
          <p className="pill text-[14px]">
            {rows.length} {plural(rows.length, ['запись', 'записи', 'записей'])}
          </p>
        }
      />

      <div className="flex flex-wrap gap-2" role="group" aria-label="Фильтр записей">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" onClick={() => setFilter(f.id)} aria-pressed={filter === f.id} className="tap chip">
            <f.Icon size={17} />
            {f.label}
          </button>
        ))}
      </div>

      {rows.length === 0 ? (
        <Empty title="Под фильтр ничего не попало" hint="Смените фильтр или запишите новую запись на экране «Сейчас»." />
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-2">
          {groups.map(([day, list]) => (
            <section key={day} className="flex flex-col gap-2">
              <h2 className="flex items-baseline justify-between px-1">
                <span className="text-[17px] font-semibold tracking-tight first-letter:uppercase">{dayLabel(day, now)}</span>
                <span className="eyebrow">
                  {' · '}
                  {list.length} {plural(list.length, ['запись', 'записи', 'записей'])}
                </span>
              </h2>
              <ul className="card divide-y divide-[var(--card-line)] overflow-hidden">
                {list.map((row) => (
                  <li key={`${row.type}-${row.entry.id}`}>
                    <button
                      type="button"
                      onClick={() => setEditing(row)}
                      className="tap group flex w-full items-center gap-3 px-3 py-2.5 text-left text-[16px] transition-colors hover:bg-[var(--track)] active:bg-[var(--track)]"
                    >
                      <span className={`bubble ${TONE[row.type]}`} aria-hidden="true">
                        <RowIcon row={row} />
                      </span>
                      {/* В DOM время первым (как раньше), на экране — под описанием. */}
                      <span className="flex min-w-0 flex-1 flex-col-reverse">
                        <span className="tabular-nums text-[13px] text-[var(--muted)]">
                          {hhmm(row.type === 'sleep' ? row.entry.startAt : row.entry.at)}
                          {row.type === 'sleep' && row.entry.endAt ? `–${hhmm(row.entry.endAt)}` : ''}
                        </span>{' '}
                        <span className="break-words font-medium leading-snug">{summary(row)}</span>
                      </span>
                      <ChevronIcon size={18} className="shrink-0 text-[var(--muted)] opacity-50 transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {note ? (
        <p className="pill self-start text-[var(--warn)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="text-center text-[13px] text-[var(--muted)]">
        Правка — тап по строке. Удаление мягкое: запись видно в базе, вернуть можно 10 секунд.
      </p>

      {editing ? (
        <EditDialog
          row={editing}
          onClose={() => setEditing(null)}
          onRemove={() => void remove(editing)}
          saveError={saveError}
          onSave={async (changes) => {
            setNote(null)
            setSaveError(null)
            try {
              if (editing.type === 'sleep') {
                await saveSleep({
                  id: editing.entry.id,
                  startAt: changes.startAt ?? editing.entry.startAt,
                  endAt: changes.endAt === undefined ? editing.entry.endAt : changes.endAt,
                  kind: changes.kind === 'nap' || changes.kind === 'night' ? changes.kind : editing.entry.kind,
                })
              } else if (editing.type === 'feed') {
                await saveFeed({
                  id: editing.entry.id,
                  at: changes.startAt ?? editing.entry.at,
                  kind: changes.kind === undefined ? editing.entry.kind : (changes.kind as FeedRow['kind']),
                  amountMl: changes.amountMl === undefined ? editing.entry.amountMl : changes.amountMl,
                  durationSec: changes.durationSec === undefined ? editing.entry.durationSec : changes.durationSec,
                  note: changes.note === undefined ? editing.entry.note : changes.note,
                })
              } else {
                await saveDiaper({
                  id: editing.entry.id,
                  at: changes.startAt ?? editing.entry.at,
                  kind: changes.kind === undefined ? editing.entry.kind : (changes.kind as DiaperRow['kind']),
                })
              }
              // Успех закрывает диалог; ошибку оставляем внутри (см. catch).
              setEditing(null)
            } catch (e) {
              setSaveError(errorMessage(e))
              throw e
            }
          }}
        />
      ) : null}
    </div>
  )
}

type Changes = {
  startAt?: string
  endAt?: string | null
  kind?: EntryType | FeedRow['kind'] | DiaperRow['kind'] | SleepRow['kind']
  amountMl?: number | null
  durationSec?: number | null
  note?: string
}

function EditDialog({
  row,
  onClose,
  onSave,
  onRemove,
  saveError,
}: {
  row: Row
  saveError: string | null
  onClose: () => void
  onSave: (changes: Changes) => Promise<void>
  onRemove: () => void
}) {
  const atIso = row.type === 'sleep' ? row.entry.startAt : row.entry.at
  const [at, setAt] = useState(() => toLocalInput(atIso))
  const [end, setEnd] = useState(() => (row.type === 'sleep' && row.entry.endAt ? toLocalInput(row.entry.endAt) : ''))
  const [kind, setKind] = useState<string>(() => (row.type === 'sleep' ? row.entry.kind : row.entry.kind))
  const [amount, setAmount] = useState(() => (row.type === 'feed' && row.entry.amountMl !== null ? String(row.entry.amountMl) : ''))
  const [noteText, setNoteText] = useState(() => (row.type === 'feed' ? row.entry.note : ''))
  const [saving, setSaving] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)

  const startIso = fromLocalInput(at)
  const endIso = row.type === 'sleep' ? (end ? fromLocalInput(end) : null) : null
  const parsedAmount = amount.trim() === '' ? null : Number(amount.replace(',', '.'))
  const notWhole = parsedAmount !== null && Number.isFinite(parsedAmount) && !Number.isInteger(parsedAmount)
  const badAmount = notWhole || (parsedAmount !== null && (!Number.isFinite(parsedAmount) || parsedAmount < 0 || parsedAmount > 5000))

  const kindOptions: { value: string; label: string }[] =
    row.type === 'sleep'
      ? [
          { value: 'nap', label: SLEEP_KIND_LABEL.nap },
          { value: 'night', label: SLEEP_KIND_LABEL.night },
        ]
      : row.type === 'feed'
        ? (['breast_l', 'breast_r', 'bottle', 'solid'] as const).map((k) => ({ value: k, label: FEED_KIND_LABEL[k] }))
        : (['wet', 'dirty', 'mixed'] as const).map((k) => ({ value: k, label: DIAPER_KIND_LABEL[k] }))

  const title = row.type === 'sleep' ? 'Правка сна' : row.type === 'feed' ? 'Правка кормления' : 'Правка подгузника'

  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (!startIso) {
            setLocalError('время начала некорректно')
            return
          }
          if (endIso && Date.parse(endIso) < Date.parse(startIso)) {
            setLocalError('конец раньше начала')
            return
          }
          if (notWhole) {
            setLocalError('объём — целое число миллилитров')
            return
          }
          if (badAmount) {
            setLocalError('объём должен быть от 0 до 5000 мл')
            return
          }
          setLocalError(null)
          setSaving(true)
          void onSave({
            startAt: startIso,
            ...(row.type === 'sleep' ? { endAt: endIso } : {}),
            kind: kind as Changes['kind'],
            ...(row.type === 'feed'
              ? {
                  amountMl: parsedAmount === null ? null : Math.round(parsedAmount),
                  durationSec: row.entry.durationSec,
                  note: noteText,
                }
              : {}),
          })
            // ошибку уже показал родитель: гасим, иначе всплывает unhandled rejection
            .catch(() => undefined)
            .finally(() => setSaving(false))
        }}
      >
        <Field label={row.type === 'sleep' ? 'Начало' : 'Время'} htmlFor="edit-at">
          <input id="edit-at" type="datetime-local" className={inputClass} value={at} onChange={(e) => setAt(e.target.value)} />
        </Field>

        {row.type === 'sleep' ? (
          <Field label="Конец" htmlFor="edit-end" hint="Пусто — сон ещё идёт">
            <input id="edit-end" type="datetime-local" className={inputClass} value={end} onChange={(e) => setEnd(e.target.value)} />
          </Field>
        ) : null}

        <Field label="Тип" htmlFor="edit-kind">
          <select id="edit-kind" className={inputClass} value={kind} onChange={(e) => setKind(e.target.value)}>
            {kindOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>

        {row.type === 'feed' ? (
          <>
            <Field label="Объём, мл" htmlFor="edit-amount" hint="Пусто — не указано">
              <input id="edit-amount" className={inputClass} inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
            <Field label="Заметка" htmlFor="edit-note">
              <input id="edit-note" className={inputClass} value={noteText} onChange={(e) => setNoteText(e.target.value)} />
            </Field>
            {row.entry.durationSec ? (
              <p className="text-[14px] text-[var(--muted)]">длительность {durationText(Math.round(row.entry.durationSec / 60))}</p>
            ) : null}
          </>
        ) : null}

        {saveError ? (
          <p className="text-[14px] text-[var(--warn)]" role="alert">
            {saveError}
          </p>
        ) : null}
        {localError ? (
          <p className="text-[14px] text-[var(--warn)]" role="alert">
            {localError}
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={saving}
            className="tap primary flex-1 rounded-2xl text-[17px] disabled:opacity-60"
          >
            {saving ? 'сохраняем…' : 'Сохранить'}
          </button>
          <button
            type="button"
            onClick={onRemove}
            className="tap btn rounded-2xl text-[16px] text-[var(--warn)]"
          >
            Удалить
          </button>
        </div>
      </form>
    </Modal>
  )
}
