import { useMemo, useRef, useState } from 'react'
import { version as appVersion } from '../../package.json'
import type { ChildSettings } from '../lib/model.ts'
import { validateChild } from '../lib/model.ts'
import { saveSettings } from '../lib/repository.ts'
import { exportCsv, exportJson, importJson, ImportError } from '../lib/transfer.ts'
import { GESTATION_MAX_WEEK, GESTATION_MIN_WEEK, isPremature } from '../lib/age.ts'
import { learningWeight, type Entry } from '../lib/engine.ts'
import type { AtmosphereQuality } from '../lib/appearance/types.ts'
import { triggerHaptic } from '../lib/appearance/haptics.ts'
import { useAtmosphere } from '../hooks/useAtmosphere.ts'
import { NotificationControls } from '../components/NotificationRuntime.tsx'
import FamilySyncPanel from '../components/FamilySyncPanel.tsx'
import { syncClient } from '../lib/sync/instance.ts'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { AppIcon, type AppIconName } from '../components/ui/AppIcon.tsx'
import { AppCard } from '../components/ui/Surface.tsx'
import { saveExportFile } from '../lib/exportFile.ts'
import { errorMessage, fromDayInput, parseHHMM, toDateInput } from '../ui/format.ts'
import type { ThemeChoice } from '../ui/theme.ts'
import { CameraCard } from '../features/camera/CameraCard.tsx'
import { MuseSummaryCard } from '../features/muse/MuseSummaryCard.tsx'
import type { ScreenBase } from '../ui/types.ts'

const THEMES: readonly { id: ThemeChoice; label: string; hint: string }[] = [
  { id: 'auto', label: 'авто', hint: 'по времени' },
  { id: 'light', label: 'день', hint: 'светлая' },
  { id: 'dark', label: 'ночь', hint: 'тёмная' },
]

const QUALITIES: readonly { id: AtmosphereQuality; label: string; icon: AppIconName }[] = [
  { id: 'full', label: 'Живая', icon: 'sparkles' },
  { id: 'balanced', label: 'Лёгкая', icon: 'sun' },
  { id: 'static', label: 'Статичная', icon: 'moon' },
]

const NOTIFICATIONS: { id: keyof ChildSettings['notifications']; label: string; hint: string }[] = [
  { id: 'early', label: '75 % окна', hint: '«через N минут пора укладывать»' },
  { id: 'settle', label: 'минимум окна', hint: '«пора укладывать»' },
  { id: 'late', label: 'перегул', hint: '«укладывайте сейчас»' },
  { id: 'wake', label: 'пробуждение по плану', hint: '«пора будить» — по умолчанию выключено' },
]

export default function Settings({ data, now }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const { preferences, setPreferences, resetPreferences } = useAtmosphere()
  const [draft, setDraft] = useState<ChildSettings | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportStatus, setExportStatus] = useState<string | null>(null)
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
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">Настройки</h1>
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
      triggerHaptic('warn', preferences.haptics)
      setSaving(false)
      return
    }
    try {
      await saveSettings(child)
      setDraft(null)
      triggerHaptic('light', preferences.haptics)
      setNote('сохранено')
      await refresh()
    } catch (e) {
      triggerHaptic('warn', preferences.haptics)
      setErrors([errorMessage(e)])
    } finally {
      setSaving(false)
    }
  }

  async function download(kind: 'json' | 'csv') {
    if (exporting) return
    setExporting(true)
    setExportStatus(null)
    try {
      const stamp = toDateInput(new Date().toISOString())
      const text = kind === 'json' ? await exportJson() : await exportCsv()
      const result = await saveExportFile(kind, stamp, text)
      if (result === 'cancelled') {
        setExportStatus('Сохранение отменено.')
        return
      }
      triggerHaptic('light', preferences.haptics)
      setExportStatus(result === 'saved' ? 'Файл сохранён.' : 'Загрузка передана браузеру.')
    } catch (e) {
      setExportStatus(errorMessage(e))
    } finally {
      setExporting(false)
    }
  }

  async function runImport(text: string) {
    setImportError(null)
    try {
      await importJson(text)
      setImportState(null)
      setDraft(null)
      triggerHaptic('light', preferences.haptics)
      setNote('данные импортированы')
      await refresh()
    } catch (e) {
      setImportError(e instanceof ImportError ? e.message : errorMessage(e))
    }
  }

  const premature = isPremature(child)
  const eddRequired = child.gestationWeeks < 37

  return (
    <div className="flex flex-col gap-4 sm:gap-5">
      <header className="flex flex-wrap items-center justify-between gap-2.5 px-0.5 pr-16 sm:pr-24">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight text-[var(--ink)]">Настройки</h1>
        <span className="glass-surface rounded-full px-3 py-1 text-[12.5px] font-medium tabular-nums text-[var(--muted)]">
          опора на историю: {Math.round(weight * 100)} %
        </span>
      </header>

      {/* Карточка 1: Профиль ребёнка */}
      <AppCard className="flex flex-col gap-3.5">
        <SectionTitle icon="sparkles" title="Профиль ребёнка" />
        <Field label="Имя" htmlFor="child-name">
          <input id="child-name" className={inputClass} maxLength={40} value={child.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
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
            hint={eddRequired ? 'срок < 37 недель — ПДР обязательна' : 'только при недоношенности'}
          >
            <input
              id="child-edd"
              type="date"
              className={inputClass}
              value={toDateInput(child.edd)}
              onChange={(e) => set({ edd: fromDayInput(e.target.value) })}
            />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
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
            hint={`от ${GESTATION_MIN_WEEK} до ${GESTATION_MAX_WEEK}; ${premature ? 'недоношенный — до 3 мес от ПДР' : 'в норме'}`}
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
        </div>
      </AppCard>

      {/* Карточка 2: Режим и тихие часы */}
      <AppCard className="flex flex-col gap-3.5">
        <SectionTitle icon="clock" title="Режим и тихие часы" />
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
        <div className="flex flex-col divide-y divide-[var(--line)]">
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
        <div className="grid grid-cols-2 gap-3 border-t border-[var(--line)] pt-3">
          <Field label="Тихие часы с" htmlFor="quiet-start">
            <input id="quiet-start" type="time" step={300} className={inputClass} value={child.quietStart} onChange={(e) => set({ quietStart: e.target.value })} />
          </Field>
          <Field label="Тихие часы до" htmlFor="quiet-end">
            <input id="quiet-end" type="time" step={300} className={inputClass} value={child.quietEnd} onChange={(e) => set({ quietEnd: e.target.value })} />
          </Field>
        </div>
      </AppCard>

      {/* Карточка 3: Внешний вид и Living Sky */}
      <AppCard variant="accent" className="flex flex-col gap-3.5">
        <SectionTitle icon="sun" title="Внешний вид и атмосфера" />

        {/* Тема (контракт ChildSettings.theme для E2E с визуальным превью) */}
        <div className="flex flex-col gap-2">
          <span className="text-[14px] font-medium text-[var(--muted)]">Тема оформления</span>
          <div className="grid grid-cols-3 gap-2" role="group" aria-label="Тема">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => set({ theme: t.id })}
                aria-pressed={child.theme === t.id}
                className="tap tile flex flex-col items-center gap-2 rounded-2xl p-2.5 text-[14px] font-medium text-[var(--muted)] aria-pressed:font-semibold aria-pressed:text-[var(--ink)]"
              >
                <ThemePreview kind={t.id} />
                <span>{t.label}</span>
              </button>
            ))}
          </div>
          <p className="text-[12.5px] text-[var(--muted)]">
            «авто» включает живую смену 6 фаз суток (рассвет, день, закат, ночь) по часам устройства.
          </p>
        </div>

        {/* Локальные настройки этого устройства (не уходят в семейную синхронизацию) */}
        <div className="flex flex-col gap-3 border-t border-[var(--line)] pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[var(--muted)]">Атмосфера на этом устройстве</span>
            <button
              type="button"
              onClick={() => resetPreferences()}
              className="tap rounded-xl px-2.5 text-[12.5px] font-medium text-[var(--accent)]"
            >
              Сбросить
            </button>
          </div>

          {child.theme === 'auto' ? (
            <div className="grid grid-cols-2 gap-2" role="group" aria-label="Режим авто-темы">
              <button
                type="button"
                aria-pressed={preferences.themeMode === 'auto'}
                onClick={() => setPreferences({ themeMode: 'auto' })}
                className="tap tile rounded-2xl px-3 text-[13.5px] font-medium text-[var(--muted)] aria-pressed:font-semibold aria-pressed:text-[var(--ink)]"
              >
                По времени суток
              </button>
              <button
                type="button"
                aria-pressed={preferences.themeMode === 'system'}
                onClick={() => setPreferences({ themeMode: 'system' })}
                className="tap tile rounded-2xl px-3 text-[13.5px] font-medium text-[var(--muted)] aria-pressed:font-semibold aria-pressed:text-[var(--ink)]"
              >
                Как в системе
              </button>
            </div>
          ) : null}

          <div className="grid grid-cols-3 gap-2" role="group" aria-label="Качество атмосферы">
            {QUALITIES.map((q) => (
              <button
                key={q.id}
                type="button"
                aria-pressed={preferences.atmosphere === q.id}
                onClick={() => setPreferences({ atmosphere: q.id })}
                className="tap tile flex flex-col items-center justify-center gap-1 rounded-2xl px-2 py-2 text-[13px] font-medium text-[var(--muted)] aria-pressed:font-semibold aria-pressed:text-[var(--ink)]"
              >
                <AppIcon name={q.icon} className="h-4 w-4 text-[var(--accent)]" />
                <span>{q.label}</span>
              </button>
            ))}
          </div>

          <div className="flex flex-col divide-y divide-[var(--line)]">
            <Toggle
              id="pref-animations"
              label="Плавные анимации"
              hint="дыхание солнца, мерцание звёзд и переходы экранов"
              checked={preferences.animations}
              onChange={(value) => setPreferences({ animations: value })}
            />
            <Toggle
              id="pref-minimal-night"
              label="Ночной минимальный режим"
              hint="более тёмный фон без мерцания звёзд и движения облаков ночью"
              checked={preferences.minimalNightMode}
              onChange={(value) => setPreferences({ minimalNightMode: value })}
            />
            <Toggle
              id="pref-haptics"
              label="Тактильный отклик"
              hint="лёгкая вибрация при записи событий (где поддерживается)"
              checked={preferences.haptics}
              onChange={(value) => setPreferences({ haptics: value })}
            />
          </div>
        </div>
      </AppCard>

      {/* Карточка 4: Уведомления */}
      <AppCard className="flex flex-col gap-3">
        <SectionTitle icon="bell" title="Уведомления" />
        <div className="flex flex-col divide-y divide-[var(--line)]">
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
        <NotificationControls />
      </AppCard>

      {/* Карточка 5: Семья и синхронизация */}
      <AppCard className="flex flex-col gap-3">
        <FamilySyncPanel client={syncClient} />
      </AppCard>

      <CameraCard />
      <MuseSummaryCard snapshot={snapshot} />

      {/* Карточка 6: Перенос данных */}
      <AppCard className="flex flex-col gap-3">
        <SectionTitle icon="download" title="Перенос данных" />
        <p className="text-[13.5px] leading-relaxed text-[var(--muted)]">
          JSON — полная выгрузка: настройки, все записи (включая удалённые) и аудит. CSV — одна таблица для педиатра.
          Импорт JSON заменяет содержимое базы, поэтому спрашиваем подтверждение.
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={exporting} onClick={() => void download('json')} className="tap tile inline-flex items-center gap-2 rounded-2xl px-4 text-[15px] font-medium">
            <AppIcon name="download" className="h-4 w-4 text-[var(--accent)]" />
            <span>Скачать JSON</span>
          </button>
          <button type="button" disabled={exporting} onClick={() => void download('csv')} className="tap tile inline-flex items-center gap-2 rounded-2xl px-4 text-[15px] font-medium">
            <AppIcon name="download" className="h-4 w-4 text-[var(--accent)]" />
            <span>Скачать CSV</span>
          </button>
          <button type="button" disabled={exporting} onClick={() => fileRef.current?.click()} className="tap tile inline-flex items-center gap-2 rounded-2xl px-4 text-[15px] font-medium">
            <AppIcon name="upload" className="h-4 w-4 text-[var(--accent)]" />
            <span>Импортировать JSON</span>
          </button>
        </div>
        {exportStatus && <p role="status" className="text-sm text-[var(--ink)]">{exportStatus}</p>}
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
      </AppCard>

      {errors.length > 0 ? (
        <ul className="flex flex-col gap-1 rounded-2xl bg-[var(--tint-feed)] p-3.5 text-[14px] text-[var(--warn)]">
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
          className="tap flex-1 rounded-2xl primary text-[16px] disabled:opacity-60"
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
            className="tap tile rounded-2xl px-4 text-[15px] font-medium text-[var(--muted)]"
          >
            Отменить
          </button>
        ) : null}
      </div>

      {note ? (
        <p className="glass-surface rounded-2xl px-4 py-3 text-[14px] font-medium text-[var(--ink)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      {/* Карточка 7: О приложении */}
      <AppCard className="flex flex-col gap-1.5 !p-4">
        <div className="flex items-center justify-between gap-2 text-[13.5px] font-semibold text-[var(--ink)]">
          <span>Режим · Живой режим</span>
          <span className="rounded-full bg-[var(--surface-muted)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--muted)]">MIT · v{appVersion}</span>
        </div>
        <p className="text-[12.5px] leading-relaxed text-[var(--muted)]">
          Окна и нормы — ориентировочные, не цель и не медицинская рекомендация. Приложение не ставит диагнозов.
          Данные хранятся на устройстве; семейная синхронизация включается вручную.
        </p>
      </AppCard>

      {importState ? (
        <Modal title="Заменить данные?" onClose={() => setImportState(null)}>
          <div className="flex flex-col gap-4">
            <p className="text-[16px]">
              Импорт удалит текущие записи и поставит те, что в файле. Отменить это будет нельзя.
            </p>
            {importError ? (
              <p className="rounded-xl bg-[var(--tint-feed)] px-3 py-2 text-[14px] text-[var(--warn)]" role="alert">
                {importError}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void runImport(importState.text)}
                className="tap flex-1 rounded-2xl primary text-[16px]"
              >
                Заменить
              </button>
              <button type="button" onClick={() => setImportState(null)} className="tap tile rounded-2xl px-4 text-[15px] font-medium text-[var(--muted)]">
                Отмена
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}

function SectionTitle({ icon, title }: { icon: AppIconName; title: string }) {
  return (
    <h2 className="eyebrow flex items-center gap-2">
      <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]" aria-hidden="true">
        <AppIcon name={icon} className="h-3.5 w-3.5" />
      </span>
      <span>{title}</span>
    </h2>
  )
}

function ThemePreview({ kind }: { kind: ThemeChoice }) {
  if (kind === 'light') {
    return (
      <span
        aria-hidden="true"
        className="relative h-9 w-full overflow-hidden rounded-xl border border-black/10"
        style={{ background: 'linear-gradient(180deg, #64B2EE 0%, #E1F3FF 100%)' }}
      >
        <span
          className="absolute right-2 top-1.5 h-3.5 w-3.5 rounded-full"
          style={{ background: 'radial-gradient(circle, #FFFDF0 0%, #FFC961 100%)', boxShadow: '0 0 8px #FFC961' }}
        />
      </span>
    )
  }
  if (kind === 'dark') {
    return (
      <span
        aria-hidden="true"
        className="relative h-9 w-full overflow-hidden rounded-xl border border-white/15"
        style={{ background: 'linear-gradient(180deg, #070D1F 0%, #1E274B 100%)' }}
      >
        <span className="absolute left-2.5 top-2 h-1 w-1 rounded-full bg-white/80" />
        <span className="absolute left-5 top-5 h-0.5 w-0.5 rounded-full bg-white/60" />
        <span className="absolute right-2.5 top-1.5 h-3 w-3 rounded-full bg-[#DCE5FF]" style={{ boxShadow: '0 0 8px #8FA6F0' }} />
      </span>
    )
  }
  return (
    <span
      aria-hidden="true"
      className="relative h-9 w-full overflow-hidden rounded-xl border border-black/10"
      style={{ background: 'linear-gradient(135deg, #64B2EE 0%, #FF9D7E 52%, #101A36 100%)' }}
    >
      <span className="absolute left-2 top-1.5 h-2.5 w-2.5 rounded-full bg-[#FFF5CC]" />
      <span className="absolute right-2 bottom-1.5 h-2.5 w-2.5 rounded-full bg-[#DCE5FF]" />
    </span>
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
    <label htmlFor={id} className="tap flex cursor-pointer items-center justify-between gap-3 py-2.5">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[15.5px] font-medium text-[var(--ink)]">{label}</span>
        <span className="text-[13px] leading-snug text-[var(--muted)]">{hint}</span>
      </span>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="shrink-0" />
    </label>
  )
}
