import { useRef, useState } from 'react'
import { Modal } from '../../components/Modal.tsx'
import { AppCard } from '../../components/ui/Surface.tsx'
import type { Snapshot } from '../../lib/model.ts'
import { summaryText, totalsFor, type Includes, type Period, type Totals } from './summary.ts'

const copyStyle = 'text-[14px] leading-relaxed text-[var(--muted)]'
const chipStyle = 'tap tile rounded-2xl px-3 py-2 text-[14px] font-medium'
const categories = [
  ['sleep', 'Сон'],
  ['feeds', 'Кормления'],
  ['diapers', 'Подгузники'],
] as const

export function MuseSummaryCard({ snapshot, now }: { snapshot: Snapshot; now?: number }) {
  // Freeze only the counts at preview time: a sync or timer update must not
  // change what is copied while a parent is reading the draft.
  const [preview, setPreview] = useState<Record<Period, Totals> | null>(null)
  return (
    <AppCard className="flex flex-col gap-3">
      <h2 className="eyebrow">Сводка для Muse</h2>
      <p className={copyStyle}>
        Выберите цифры из журнала и проверьте текст. Чат не подключён: вы сами решаете, вставлять ли сводку в Muse.
      </p>
      <button
        type="button"
        className={chipStyle}
        aria-haspopup="dialog"
        onClick={() => {
          // Read the clock on tap, not on the last app tick. A very recent
          // offline entry can be newer than that tick by almost a second.
          const at = now ?? Date.now()
          setPreview({ 1: totalsFor(snapshot, at, 1), 7: totalsFor(snapshot, at, 7) })
        }}
      >
        Подготовить сводку
      </button>
      {preview && <SummaryPreview totals={preview} onClose={() => setPreview(null)} />}
    </AppCard>
  )
}

function SummaryPreview({ totals, onClose }: { totals: Record<Period, Totals>; onClose: () => void }) {
  const [period, setPeriod] = useState<Period>(1)
  const [include, setInclude] = useState<Includes>({ sleep: true, feeds: false, diapers: false })
  const [state, setState] = useState<'ready' | 'copying' | 'copied' | 'manual'>('ready')
  const draft = useRef<HTMLTextAreaElement>(null)
  const text = summaryText(totals[period], period, include)
  const busy = state === 'copying'

  async function copy() {
    if (!text || busy) return
    setState('copying')
    try {
      await navigator.clipboard.writeText(text)
      setState('copied')
    } catch {
      draft.current?.focus()
      draft.current?.select()
      setState('manual')
    }
  }

  return (
    <Modal title="Сводка для Muse" onClose={onClose}>
      <p className={copyStyle}>
        По данным на этом устройстве при открытии. Без имён, дат, заметок и фото. Пункты без записей не попадут в текст.
      </p>
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Период">
        {([1, 7] as const).map(value => (
          <button
            key={value} type="button" className={chipStyle}
            aria-pressed={period === value} disabled={busy}
            onClick={() => { setPeriod(value); setState('ready') }}
          >
            {value === 1 ? '24 часа' : '7 суток'}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Что включить">
        {categories.map(([key, label]) => (
          <button
            key={key} type="button" className={chipStyle}
            aria-pressed={include[key]} disabled={busy}
            onClick={() => { setInclude({ ...include, [key]: !include[key] }); setState('ready') }}
          >
            {include[key] && <span aria-hidden="true">✓ </span>}{label}
          </button>
        ))}
      </div>
      {text ? (
        <textarea
          ref={draft} readOnly spellCheck={false} aria-label="Текст сводки"
          className="w-full resize-none rounded-2xl border border-[var(--line)] bg-[var(--surface-muted)] p-3 text-[16px] leading-snug"
          rows={9} value={text}
        />
      ) : (
        <p className={copyStyle} role="status">
          {Object.values(include).some(Boolean)
            ? 'По выбранным пунктам пока нет данных. Попробуйте другой период или добавьте пункт.'
            : 'Выберите хотя бы один пункт.'}
        </p>
      )}
      <p className="text-[13px] text-[var(--muted)]">
        Сводка содержит личные данные. Буфер обмена может синхронизироваться с другими устройствами.
      </p>
      <button
        type="button" className="tap primary rounded-2xl px-4 py-2 !text-[16px] disabled:opacity-50"
        disabled={busy || !text} onClick={() => void copy()}
      >
        {busy ? 'Копируем…' : 'Скопировать текст'}
      </button>
      <p role="status" className={copyStyle}>
        {state === 'copied' && 'Скопировано. Ничего не отправлено. Откройте Muse, вставьте текст и проверьте его перед отправкой.'}
        {state === 'manual' && 'Браузер не дал доступ к буферу обмена. Скопируйте текст выше вручную.'}
      </p>
    </Modal>
  )
}
