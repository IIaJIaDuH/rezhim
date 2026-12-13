import { useMemo, useState } from 'react'
import type { DiaperRow, EntryType, FeedRow, SleepRow } from '../lib/model.ts'
import { deleteEntry, restoreEntry, saveDiaper, saveFeed, saveSleep } from '../lib/repository.ts'
import { triggerHaptic } from '../lib/appearance/haptics.ts'
import { useAtmosphere } from '../hooks/useAtmosphere.ts'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
import { useFamily, authorLabel } from '../components/FamilyContext.tsx'
import { PastEntryButton } from '../components/PastEntryButton.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { AppIcon, type AppIconName } from '../components/ui/AppIcon.tsx'
import { AppCard } from '../components/ui/Surface.tsx'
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
  { id: 'all', label: 'все', icon: 'journal' },
  { id: 'sleep', label: 'сон', icon: 'moon' },
  { id: 'feed', label: 'кормление', icon: 'bottle' },
  { id: 'diaper', label: 'подгузник', icon: 'diaper' },
] as const satisfies ReadonlyArray<{ id: string; label: string; icon: AppIconName }>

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

function rowIcon(row: Row): AppIconName {
  if (row.type === 'sleep') return row.entry.kind === 'night' ? 'stars' : 'moon'
  if (row.type === 'feed') {
    if (row.entry.kind === 'solid') return 'bowl'
    if (row.entry.kind === 'breast_l' || row.entry.kind === 'breast_r') return 'breast'
    return 'bottle'
  }
  return 'diaper'
}

function rowBadgeClass(type: Row['type']): string {
  if (type === 'sleep') return 'bg-[var(--tint-sleep)] text-[var(--color-sleep)]'
  if (type === 'feed') return 'bg-[var(--tint-feed)] text-[var(--color-feed)]'
  return 'bg-[var(--tint-diaper)] text-[var(--color-diaper)]'
}

export default function Journal({ data, now, undo }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const family = useFamily()
  const { preferences } = useAtmosphere()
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
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">Журнал</h1>
        <Empty title="Записей ещё нет" hint="Первый сон записывается кнопкой внизу «Сейчас», там же кормление и подгузник." />
      </div>
    )
  }

  async function remove(row: Row) {
    setNote(null)
    try {
      await deleteEntry(row.type, row.entry.id)
      triggerHaptic('medium', preferences.haptics)
      setEditing(null)
      undo.push('запись удалена', 'Вернуть', () => restoreEntry(row.type, row.entry.id))
    } catch (e) {
      triggerHaptic('warn', preferences.haptics)
      setSaveError(errorMessage(e))
    }
  }

  return (
    <div className="flex flex-col gap-4 sm:gap-5">
      <header className="flex flex-wrap items-center justify-between gap-2.5 px-0.5 pr-16 sm:pr-24">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight text-[var(--ink)]">Журнал</h1>
        <span className="glass-surface rounded-full px-3 py-1 text-[12.5px] font-medium tabular-nums text-[var(--muted)]">
          {rows.length} {plural(rows.length, ['запись', 'записи', 'записей'])}
        </span>
      </header>

      <PastEntryButton
        now={now} birthAt={snapshot.child.birthAt} undo={undo.push}
        initialType={filter === 'all' ? 'feed' : filter}
        onSaved={(type) => { if (filter !== 'all') setFilter(type) }}
      />

      <div className="flex flex-wrap gap-2" role="group" aria-label="Фильтр записей">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilter(f.id)}
            aria-pressed={filter === f.id}
            className="tap tile inline-flex items-center gap-1.5 rounded-2xl px-3.5 text-[14px] font-medium text-[var(--muted)] aria-pressed:font-semibold aria-pressed:text-[var(--ink)]"
          >
            <AppIcon name={f.icon} className="h-3.5 w-3.5 shrink-0" />
            <span>{f.label}</span>
          </button>
        ))}
      </div>

      {rows.length === 0 ? (
        <Empty title="Под фильтр ничего не попало" hint="Смените фильтр или запишите новую запись на экране «Сейчас»." />
      ) : (
        <div className="flex flex-col gap-4">
          {groups.map(([day, list]) => (
            <AppCard key={day} className="flex flex-col gap-2 !p-4">
              <div className="flex items-center justify-between gap-2 px-1">
                <h2 className="eyebrow capitalize">{dayLabel(day, now)}</h2>
                <span className="text-[12px] tabular-nums text-[var(--muted)]">
                  {list.length} {plural(list.length, ['запись', 'записи', 'записей'])}
                </span>
              </div>

              <ul className="divide-y divide-[var(--line)]">
                {list.map((row) => {
                  const author = authorLabel(row.entry.byMember, family)
                  const startClock = hhmm(row.type === 'sleep' ? row.entry.startAt : row.entry.at)
                  const endClock = row.type === 'sleep' && row.entry.endAt ? hhmm(row.entry.endAt) : null
                  return (
                    <li key={`${row.type}-${row.entry.id}`}>
                      <button
                        type="button"
                        onClick={() => {
                          setSaveError(null)
                          setEditing(row)
                        }}
                        className="tap flex w-full items-center gap-3 rounded-xl px-1 py-2.5 text-left text-[15px] transition-colors hover:bg-[var(--surface-muted)]/60"
                      >
                        <span
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${rowBadgeClass(row.type)}`}
                          aria-hidden="true"
                        >
                          <AppIcon name={rowIcon(row)} className="h-4 w-4" />
                        </span>

                        <span className="w-[4.25rem] shrink-0 tabular-nums text-[13.5px] font-semibold text-[var(--muted)]">
                          <span>{startClock}</span>
                          {endClock ? <span className="block text-[11.5px] font-normal">→ {endClock}</span> : null}
                        </span>

                        <span className="min-w-0 flex-1 break-words font-medium text-[var(--ink)]">
                          {summary(row)}
                          {author && <span className="block text-[13px] font-normal text-[var(--muted)]">Запись: <bdi>{author}</bdi></span>}
                        </span>

                        <AppIcon name="chevronRight" className="h-4 w-4 shrink-0 text-[var(--muted)] opacity-65" />
                      </button>
                    </li>
                  )
                })}
              </ul>
            </AppCard>
          ))}
        </div>
      )}

      {note ? (
        <p className="glass-surface rounded-2xl px-4 py-3 text-[14px] text-[var(--warn)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="px-1 text-center text-[13px] text-[var(--muted)]">
        Правка — тап по строке. Удаление мягкое: вернуть можно 10 секунд.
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
              triggerHaptic('light', preferences.haptics)
              setEditing(null)
            } catch (e) {
              triggerHaptic('warn', preferences.haptics)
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
          <p className="rounded-xl bg-[var(--tint-feed)] px-3 py-2 text-[14px] text-[var(--warn)]" role="alert">
            {saveError}
          </p>
        ) : null}
        {localError ? (
          <p className="rounded-xl bg-[var(--tint-feed)] px-3 py-2 text-[14px] text-[var(--warn)]" role="alert">
            {localError}
          </p>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={saving}
            className="tap flex-1 rounded-2xl primary text-[16px] disabled:opacity-60"
          >
            {saving ? 'сохраняем…' : 'Сохранить'}
          </button>
          <button
            type="button"
            onClick={onRemove}
            className="tap tile rounded-2xl px-4 text-[15px] font-medium text-[var(--color-danger)]"
          >
            Удалить
          </button>
        </div>
      </form>
    </Modal>
  )
}
