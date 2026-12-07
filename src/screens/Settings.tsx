import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChildSettings } from '@rezhim/core/model.ts'
import { validateChild } from '@rezhim/core/model.ts'
import { saveSettings } from '../lib/repository.ts'
import { exportCsv, exportJson, importJson, ImportError } from '../lib/transfer.ts'
import { GESTATION_MAX_WEEK, GESTATION_MIN_WEEK, isPremature } from '@rezhim/core/age.ts'
import { learningWeight } from '@rezhim/core/engine.ts'
import { historyOf } from '@rezhim/core/plan.ts'
import { NotificationControls } from '../components/NotificationRuntime.tsx'
import FamilySyncPanel from '../components/FamilySyncPanel.tsx'
import AssistantPanel from '../components/AssistantPanel.tsx'
import { syncClient } from '../lib/sync/instance.ts'
import { Empty, ErrorView, Loading, ScreenHeader } from '../components/States.tsx'
import { AutoIcon, BabyIcon, BellIcon, ClockIcon, DownloadIcon, MoonIcon, SunIcon, UploadIcon } from '../components/Icons.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { ageText, downloadText, errorMessage, fromDayInput, isFutureDay, parseHHMM, toDateInput } from '../ui/format.ts'
import type { ThemeChoice } from '../ui/theme.ts'
import type { ScreenBase } from '../ui/types.ts'

const THEMES = [
  { id: 'auto', label: 'авто', Icon: AutoIcon },
  { id: 'light', label: 'день', Icon: SunIcon },
  { id: 'dark', label: 'ночь', Icon: MoonIcon },
] as const satisfies readonly { id: ThemeChoice; label: string; Icon: unknown }[]

const NOTIFICATIONS: { id: keyof ChildSettings['notifications']; label: string; hint: string }[] = [
  { id: 'early', label: '75 % окна', hint: '«через N минут пора укладывать»' },
  { id: 'settle', label: 'минимум окна', hint: '«пора укладывать»' },
  { id: 'late', label: 'перегул', hint: '«укладывайте сейчас»' },
  { id: 'wake', label: 'пробуждение по плану', hint: '«пора будить» — по умолчанию выключено' },
]

export default function Settings({ data, now }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const [draft, setDraft] = useState<ChildSettings | null>(null)
  // Пока над лентой вкладок висит «Сохранить», плашка отмены поднимается выше —
  // иначе она перекрывает кнопку и нажатие уходит в тост.
  const dirty = draft !== null
  useEffect(() => {
    if (!dirty) return
    const root = document.documentElement
    root.style.setProperty('--dock-lift', '76px')
    return () => {
      root.style.removeProperty('--dock-lift')
    }
  }, [dirty])
  const [errors, setErrors] = useState<string[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [importState, setImportState] = useState<{ text: string } | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const history = useMemo(() => historyOf(snapshot?.sleeps ?? []), [snapshot])
  const weight = learningWeight(history, now)

  if (loading && !snapshot) return <Loading rows={6} />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenHeader title="Настройки" />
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

  const initial = (child.name || 'ребёнок').trim().charAt(0).toUpperCase()
  const hasAge = Boolean(child.birthAt) && !isFutureDay(child.birthAt, now)

  return (
    <div className="flex flex-col gap-6">
      <ScreenHeader title="Настройки" kicker="Профиль, режим и данные" />

      <section className="card relative flex items-center gap-4 bg-[radial-gradient(60%_90%_at_100%_0%,rgb(var(--glow)/16%),transparent_70%)] p-5">
        <span
          aria-hidden="true"
          className="relative grid h-16 w-16 shrink-0 place-items-center rounded-[22px] bg-gradient-to-br from-[var(--accent-1)] to-[var(--accent-2)] text-[26px] font-semibold text-[var(--accent-ink)] shadow-[0_12px_28px_-12px_rgb(var(--glow)/80%)]"
        >
          {child.name ? initial : <BabyIcon size={30} />}
        </span>
        <div className="relative flex min-w-0 flex-1 flex-col gap-1">
          <p className="truncate text-[20px] font-semibold tracking-tight">{child.name || 'Имя ещё не указано'}</p>
          <p className="text-[14px] text-[var(--muted)]">{hasAge ? ageText(child.birthAt, now) : 'укажите дату родов'}</p>
          <p className="mt-1 text-[13px] text-[var(--muted)]">план опирается на историю на {Math.round(weight * 100)} %</p>
          <span className="h-1.5 overflow-hidden rounded-full bg-[var(--track)]" aria-hidden="true">
            <span
              className="block h-full rounded-full bg-gradient-to-r from-[var(--accent-1)] to-[var(--accent-2)] transition-[width] duration-700"
              style={{ width: `${Math.round(weight * 100)}%` }}
            />
          </span>
        </div>
      </section>

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <div className="flex flex-col gap-6">
          <Group title="Ребёнок" icon={<BabyIcon size={20} />} tone="t-wake">
            <Field label="Имя" htmlFor="child-name">
              <input id="child-name" className={inputClass} maxLength={40} value={child.name} onChange={(e) => set({ name: e.target.value })} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Дата родов" htmlFor="child-birth">
                <input
                  id="child-birth"
                  type="date"
                  className={inputClass}
                  value={toDateInput(child.birthAt)}
                  onChange={(e) => set({ birthAt: fromDayInput(e.target.value) ?? '' })}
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
            </div>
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
          </Group>

          <Group title="Режим" icon={<ClockIcon size={20} />} tone="t-sleep">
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
            <div className="flex flex-col divide-y divide-[var(--card-line)]">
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
            </div>
          </Group>

          <Group title="Тема и тихие часы" icon={<MoonIcon size={20} />} tone="t-sleep">
            <div className="seg" role="group" aria-label="Тема">
              {THEMES.map((t) => (
                <button key={t.id} type="button" onClick={() => set({ theme: t.id })} aria-pressed={child.theme === t.id} className="tap">
                  <t.Icon size={17} />
                  {t.label}
                </button>
              ))}
            </div>
            <p className="text-[13px] text-[var(--muted)]">«авто» — ночь с 22:00 до 07:00 по часам устройства</p>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Тихие часы с" htmlFor="quiet-start">
                <input id="quiet-start" type="time" step={300} className={inputClass} value={child.quietStart} onChange={(e) => set({ quietStart: e.target.value })} />
              </Field>
              <Field label="Тихие часы до" htmlFor="quiet-end">
                <input id="quiet-end" type="time" step={300} className={inputClass} value={child.quietEnd} onChange={(e) => set({ quietEnd: e.target.value })} />
              </Field>
            </div>
          </Group>
        </div>

        <div className="flex flex-col gap-6">
          <Group title="Уведомления" icon={<BellIcon size={20} />} tone="t-feed">
            <div className="flex flex-col divide-y divide-[var(--card-line)]">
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
            </div>
            <div className="rounded-[20px] bg-[var(--track)] p-4">
              <NotificationControls />
            </div>
          </Group>

          <section className="card p-5">
            <FamilySyncPanel client={syncClient} />
          </section>

          <section className="card p-5">
            <AssistantPanel client={syncClient} />
          </section>

          <Group title="Перенос данных" icon={<DownloadIcon size={20} />} tone="t-diaper">
            <p className="text-[14px] leading-relaxed text-[var(--muted)]">
              JSON — полная выгрузка: настройки, все записи (включая удалённые) и аудит. CSV — одна таблица для педиатра.
              Импорт JSON заменяет содержимое базы, поэтому спрашиваем подтверждение.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => void download('json')} className="tap btn text-[15px]">
                <DownloadIcon size={18} className="text-[var(--diaper)]" />
                Скачать JSON
              </button>
              <button type="button" onClick={() => void download('csv')} className="tap btn text-[15px]">
                <DownloadIcon size={18} className="text-[var(--diaper)]" />
                Скачать CSV
              </button>
              <button type="button" onClick={() => fileRef.current?.click()} className="tap btn col-span-2 text-[15px]">
                <UploadIcon size={18} className="text-[var(--accent)]" />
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
          </Group>
        </div>
      </div>

      {errors.length > 0 ? (
        <ul className="card flex flex-col gap-1 p-4 text-[14px] text-[var(--warn)]">
          {errors.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}

      {/* Есть несохранённые правки — кнопка липнет над лентой вкладок. */}
      <div
        className={`flex flex-wrap items-center gap-2 ${draft ? 'card rise sticky bottom-[calc(92px+env(safe-area-inset-bottom))] z-20 !rounded-[26px] p-2' : ''}`}
      >
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || draft === null}
          className="tap primary flex-1 rounded-[20px] text-[17px] disabled:opacity-50"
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
            className="tap rounded-[20px] px-4 text-[16px] text-[var(--muted)]"
          >
            Отменить
          </button>
        ) : null}
      </div>

      {note ? (
        <p className="pill rise self-start" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="text-center text-[13px] leading-relaxed text-[var(--muted)]">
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
                className="tap primary flex-1 rounded-2xl text-[17px]"
              >
                Заменить
              </button>
              <button type="button" onClick={() => setImportState(null)} className="tap btn rounded-2xl text-[16px]">
                Отмена
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}

function Group({ title, icon, tone, children }: { title: string; icon: React.ReactNode; tone: string; children: React.ReactNode }) {
  return (
    <section className="card flex flex-col gap-4 p-5">
      <div className="flex items-center gap-3">
        <span className={`bubble ${tone}`} aria-hidden="true">
          {icon}
        </span>
        <h2 className="text-[18px] font-semibold tracking-tight">{title}</h2>
      </div>
      {children}
    </section>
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
    <label htmlFor={id} className="tap flex cursor-pointer items-center justify-between gap-4 py-3">
      <span className="flex flex-col gap-0.5">
        <span className="text-[16px] font-medium">{label}</span>
        <span className="text-[13px] leading-snug text-[var(--muted)]">{hint}</span>
      </span>
      <input id={id} type="checkbox" className="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  )
}
