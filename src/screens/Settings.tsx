import { useMemo, useRef, useState } from 'react'
import type { ChildSettings } from '../lib/model.ts'
import { validateChild } from '../lib/model.ts'
import { saveSettings } from '../lib/repository.ts'
import { exportCsv, exportJson, importJson, ImportError } from '../lib/transfer.ts'
import { GESTATION_MAX_WEEK, GESTATION_MIN_WEEK, isPremature } from '../lib/age.ts'
import { learningWeight, type Entry } from '../lib/engine.ts'
import { NotificationControls } from '../components/NotificationRuntime.tsx'
import FamilySyncPanel from '../components/FamilySyncPanel.tsx'
import { syncClient } from '../lib/sync/instance.ts'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { downloadText, errorMessage, fromDayInput, parseHHMM, toDateInput } from '../ui/format.ts'
import type { ThemeChoice } from '../ui/theme.ts'
import type { ScreenBase } from '../ui/types.ts'

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: 'auto', label: 'авто' },
  { id: 'light', label: 'день' },
  { id: 'dark', label: 'ночь' },
]

const NOTIFICATIONS: { id: keyof ChildSettings['notifications']; label: string; hint: string }[] = [
  { id: 'early', label: '75 % окна', hint: '«через N минут пора укладывать»' },
  { id: 'settle', label: 'минимум окна', hint: '«пора укладывать»' },
  { id: 'late', label: 'перегул', hint: '«укладывайте сейчас»' },
  { id: 'wake', label: 'пробуждение по плану', hint: '«пора будить» — по умолчанию выключено' },
]

export default function Settings({ data, now }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const [draft, setDraft] = useState<ChildSettings | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [importState, setImportState] = useState<{ text: string } | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const history = useMemo<Entry[]>(
    () =>
      (snapshot?.sleeps ?? [])
        .filter((s) => s.deletedAt === null && s.endAt !== null)
        .map((s) => ({ startAt: s.startAt, endAt: s.endAt as string, kind: s.kind })),
    [snapshot],
  )
  const weight = learningWeight(history, now)

  if (loading && !snapshot) return <Loading rows={6} />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[22px] font-medium">Настройки</h1>
        <Empty title="Данных ещё нет" hint="База пуста. Заполните профиль ребёнка — окна и план появятся сразу." />
      </div>
    )
  }

  const child = draft ?? snapshot.child
  const set = (patch: Partial<ChildSettings>): void => setDraft({ ...child, ...patch })

  async function save() {
    setSaving(true)
    setErrors([])
    setNote(null)
    const problems = [...validateChild(child)]
    if (!Number.isFinite(parseHHMM(child.riseTime))) problems.push('riseTime: укажите подъём')
    if (!Number.isFinite(parseHHMM(child.bedtime))) problems.push('bedtime: укажите отбой')
    if (Number.isFinite(parseHHMM(child.riseTime)) && Number.isFinite(parseHHMM(child.bedtime)) && parseHHMM(child.bedtime) <= parseHHMM(child.riseTime))
      problems.push('отбой должен быть позже подъёма')
    if (problems.length) {
      setErrors(problems)
      setSaving(false)
      return
    }
    try {
      await saveSettings(child)
      setDraft(null)
      setNote('сохранено')
      await refresh()
    } catch (e) {
      setErrors([errorMessage(e)])
    } finally {
      setSaving(false)
    }
  }

  async function download(kind: 'json' | 'csv') {
    setNote(null)
    try {
      const stamp = toDateInput(new Date().toISOString())
      if (kind === 'json') downloadText(`rezhim-${stamp}.json`, await exportJson(), 'application/json')
      else downloadText(`rezhim-${stamp}.csv`, await exportCsv(), 'text/csv')
      setNote('файл сохранён на устройство')
    } catch (e) {
      setNote(errorMessage(e))
    }
  }

  async function runImport(text: string) {
    setImportError(null)
    try {
      await importJson(text)
      setImportState(null)
      setDraft(null)
      setNote('данные импортированы')
      await refresh()
    } catch (e) {
      setImportError(e instanceof ImportError ? e.message : errorMessage(e))
    }
  }

  const premature = isPremature(child)
  const eddRequired = child.gestationWeeks < 37

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-[22px] font-medium">Настройки</h1>
        <p className="text-[14px] text-[var(--muted)]">план опирается на историю на {Math.round(weight * 100)} %</p>
      </header>

      <section className="flex flex-col gap-3">
        <h2 className="text-[16px] font-medium">Ребёнок</h2>
        <Field label="Имя" htmlFor="child-name">
          <input id="child-name" className={inputClass} value={child.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Дата родов" htmlFor="child-birth">
          <input
            id="child-birth"
            type="date"
            className={inputClass}
            value={toDateInput(child.birthAt)}
            onChange={(e) => set({ birthAt: fromDayInput(e.target.value) ?? '' })}
          />
        </Field>
        <Field
          label="ПДР"
          htmlFor="child-edd"
          hint={eddRequired ? 'срок < 37 недель — ПДР обязательна: до 3 мес возраст считается от неё' : 'нужна только при недоношенности'}
        >
          <input
            id="child-edd"
            type="date"
            className={inputClass}
            value={toDateInput(child.edd)}
            onChange={(e) => set({ edd: fromDayInput(e.target.value) })}
          />
        </Field>
        <Field label="Пол" htmlFor="child-sex">
          <select
            id="child-sex"
            className={inputClass}
            value={child.sex ?? ''}
            onChange={(e) => {
              const value = e.target.value
              set({ sex: value === 'm' || value === 'f' ? value : null })
            }}
          >
            <option value="">не указан</option>
            <option value="m">мальчик</option>
            <option value="f">девочка</option>
          </select>
        </Field>
        <Field
          label="Срок родов, недель"
          htmlFor="child-gestation"
          hint={`от ${GESTATION_MIN_WEEK} до ${GESTATION_MAX_WEEK}; ${premature ? 'ребёнок недоношенный — возраст до 3 мес считается от ПДР' : 'срок в норме'}`}
        >
          <input
            id="child-gestation"
            className={inputClass}
            inputMode="numeric"
            value={String(child.gestationWeeks)}
            onChange={(e) => {
              const value = Number(e.target.value)
              set({ gestationWeeks: Number.isFinite(value) ? value : 40 })
            }}
          />
        </Field>
      </section>

      <section className="flex flex-col gap-3 border-t border-[var(--line)] pt-4">
        <h2 className="text-[16px] font-medium">Режим</h2>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Подъём" htmlFor="rise">
            <input id="rise" type="time" step={300} className={inputClass} value={child.riseTime} onChange={(e) => set({ riseTime: e.target.value })} />
          </Field>
          <Field label="Отбой" htmlFor="bedtime">
            <input id="bedtime" type="time" step={300} className={inputClass} value={child.bedtime} onChange={(e) => set({ bedtime: e.target.value })} />
          </Field>
        </div>
        <Field
          label="Ручное окно бодрствования, мин"
          htmlFor="manual-window"
          hint="пусто — по сетке и истории; значение перебивает обучение, кратно 5 мин"
        >
          <input
            id="manual-window"
            className={inputClass}
            inputMode="numeric"
            value={child.manualWindowMin === null ? '' : String(child.manualWindowMin)}
            onChange={(e) => {
              const raw = e.target.value.trim()
              if (raw === '') {
                set({ manualWindowMin: null })
                return
              }
              const value = Number(raw)
              set({ manualWindowMin: Number.isFinite(value) ? Math.round(value) : null })
            }}
          />
        </Field>
        <Toggle
          id="soft-mode"
          label="Мягкий режим"
          hint="план не переписывает факт, а подстраивается под него"
          checked={child.softMode}
          onChange={(value) => set({ softMode: value })}
        />
        <Toggle
          id="regression"
          label="Метка регрессов"
          hint="4/8/12/18 мес: окна короче на 15 %, в плане — пометка"
          checked={child.regressionEnabled}
          onChange={(value) => set({ regressionEnabled: value })}
        />
      </section>

      <section className="flex flex-col gap-3 border-t border-[var(--line)] pt-4">
        <h2 className="text-[16px] font-medium">Тема и тихие часы</h2>
        <div className="flex gap-2" role="group" aria-label="Тема">
          {THEMES.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => set({ theme: t.id })}
              aria-pressed={child.theme === t.id}
              className="tap flex-1 rounded-xl border border-[var(--line)] text-[14px] text-[var(--muted)] aria-pressed:border-[var(--accent)] aria-pressed:text-[var(--ink)]"
            >
              {t.label}
            </button>
          ))}
        </div>
        <p className="text-[14px] text-[var(--muted)]">«авто» — ночь с 22:00 до 07:00 по часам устройства</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Тихие часы с" htmlFor="quiet-start">
            <input id="quiet-start" type="time" step={300} className={inputClass} value={child.quietStart} onChange={(e) => set({ quietStart: e.target.value })} />
          </Field>
          <Field label="Тихие часы до" htmlFor="quiet-end">
            <input id="quiet-end" type="time" step={300} className={inputClass} value={child.quietEnd} onChange={(e) => set({ quietEnd: e.target.value })} />
          </Field>
        </div>
      </section>

      <section className="flex flex-col gap-3 border-t border-[var(--line)] pt-4">
        <h2 className="text-[16px] font-medium">Уведомления</h2>
        {NOTIFICATIONS.map((n) => (
          <Toggle
            key={n.id}
            id={`notify-${n.id}`}
            label={n.label}
            hint={n.hint}
            checked={child.notifications[n.id]}
            onChange={(value) => {
              const next = { ...child.notifications }
              next[n.id] = value
              set({ notifications: next })
            }}
          />
        ))}
        <NotificationControls />
      </section>

      <section className="border-t border-[var(--line)] pt-4">
        <FamilySyncPanel client={syncClient} />
      </section>


      <section className="flex flex-col gap-3 border-t border-[var(--line)] pt-4">
        <h2 className="text-[16px] font-medium">Перенос данных</h2>
        <p className="text-[14px] text-[var(--muted)]">
          JSON — полная выгрузка: настройки, все записи (включая удалённые) и аудит. CSV — одна таблица для педиатра.
          Импорт JSON заменяет содержимое базы, поэтому спрашиваем подтверждение.
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void download('json')} className="tap rounded-xl border border-[var(--line)] px-4 text-[16px]">
            Скачать JSON
          </button>
          <button type="button" onClick={() => void download('csv')} className="tap rounded-xl border border-[var(--line)] px-4 text-[16px]">
            Скачать CSV
          </button>
          <button type="button" onClick={() => fileRef.current?.click()} className="tap rounded-xl border border-[var(--line)] px-4 text-[16px]">
            Импортировать JSON
          </button>
        </div>
        <input
          ref={fileRef}
          id="import-file"
          type="file"
          accept="application/json,.json"
          className="sr-only"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (!file) return
            setImportError(null)
            void file
              .text()
              .then((text) => setImportState({ text }))
              .catch(() => setImportError('Файл не читается — выберите другой. Данные не изменились.'))
          }}
        />
      </section>

      {errors.length > 0 ? (
        <ul className="flex flex-col gap-1 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-3 text-[14px] text-[var(--warn)]">
          {errors.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || draft === null}
          className="tap flex-1 rounded-xl bg-[var(--accent)] text-[16px] text-[var(--accent-ink)] disabled:opacity-60"
        >
          {saving ? 'сохраняем…' : draft === null ? 'нет изменений' : 'Сохранить'}
        </button>
        {draft ? (
          <button
            type="button"
            onClick={() => {
              setDraft(null)
              setErrors([])
            }}
            className="tap rounded-xl border border-[var(--line)] px-4 text-[16px] text-[var(--muted)]"
          >
            Отменить
          </button>
        ) : null}
      </div>

      {note ? (
        <p className="text-[14px] text-[var(--muted)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="text-[14px] text-[var(--muted)]">
        Окна и нормы — ориентировочные, не цель и не медицинская рекомендация. Приложение не ставит диагнозов.
        Данные хранятся на устройстве. Семейная синхронизация включается ниже, вручную.
      </p>

      {importState ? (
        <Modal title="Заменить данные?" onClose={() => setImportState(null)}>
          <div className="flex flex-col gap-4">
            <p className="text-[16px]">
              Импорт удалит текущие записи и поставит те, что в файле. Отменить это будет нельзя.
            </p>
            {importError ? (
              <p className="text-[14px] text-[var(--warn)]" role="alert">
                {importError}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void runImport(importState.text)}
                className="tap flex-1 rounded-xl bg-[var(--accent)] text-[16px] text-[var(--accent-ink)]"
              >
                Заменить
              </button>
              <button type="button" onClick={() => setImportState(null)} className="tap rounded-xl border border-[var(--line)] px-4 text-[16px] text-[var(--muted)]">
                Отмена
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}

function Toggle({
  id,
  label,
  hint,
  checked,
  onChange,
}: {
  id: string
  label: string
  hint: string
  checked: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <label htmlFor={id} className="tap flex cursor-pointer items-center gap-3">
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="flex flex-col">
        <span className="text-[16px]">{label}</span>
        <span className="text-[14px] text-[var(--muted)]">{hint}</span>
      </span>
    </label>
  )
}
