import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useData } from './hooks/useData.ts'
import { useNow } from './ui/useNow.ts'
import { applyTheme } from './ui/theme.ts'
import { UndoBar, useUndo } from './components/UndoBar.tsx'
import { FamilyContext, type FamilyValue } from './components/FamilyContext.tsx'
import { NotificationRuntime } from './components/NotificationRuntime.tsx'
import { syncClient } from './lib/sync/instance.ts'
import { createLocalSyncAdapter } from './lib/sync/localAdapter.ts'
import { RezhimTransport } from './lib/sync/rezhimTransport.ts'
import { createPushApi } from './lib/sync/pushApi.ts'
import { useFamilySync } from './hooks/useFamilySync.ts'
import Now from './screens/Now.tsx'
import Plan from './screens/Plan.tsx'
import Journal from './screens/Journal.tsx'
import Statistics from './screens/Statistics.tsx'
import Settings from './screens/Settings.tsx'

const TABS = [
  { id: 'now', label: 'Сейчас' },
  { id: 'plan', label: 'План' },
  { id: 'journal', label: 'Журнал' },
  { id: 'stats', label: 'Статистика' },
  { id: 'settings', label: 'Настройки' },
] as const

type TabId = (typeof TABS)[number]['id']

export default function App() {
  const data = useData()
  const now = useNow()
  const [tab, setTab] = useState<TabId>('now')
  const undo = useUndo()
  const tabs = useRef<(HTMLButtonElement | null)[]>([])

  // Адаптер и транспорт внедряются один раз до первой синхронизации.
  useEffect(() => {
    void syncClient.configure(createLocalSyncAdapter(), new RezhimTransport())
  }, [])

  const sync = useFamilySync(syncClient)
  const pushApi = useMemo(() => createPushApi(syncClient), [])

  // Тема: «авто» = ночь 22:00–07:00. Пересчитываем при смене часа и при
  // ручной смене темы в настройках.
  const theme = data.snapshot?.child.theme ?? 'auto'
  const hour = new Date(now).getHours()
  useEffect(() => {
    applyTheme(theme, new Date())
  }, [theme, hour])

  // Живые данные устройства: новая локальная запись ставит её в очередь.
  const firstRender = useRef(true)
  useEffect(() => {
    if (data.snapshot === null) return
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    syncClient.notifyLocalChange()
  }, [data.snapshot])

  const family = useMemo<FamilyValue>(
    () => ({ members: sync.members, selfId: sync.member?.id ?? null, conflicts: sync.conflicts }),
    [sync.members, sync.member, sync.conflicts],
  )

  // Стрелки/Home/End по нижним вкладкам: tablist обязан ходить с клавиатуры.
  const onTabKey = useCallback((event: React.KeyboardEvent, index: number) => {
    const last = TABS.length - 1
    const target =
      event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
        : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
          : event.key === 'Home' ? 0
            : event.key === 'End' ? last
              : -1
    if (target < 0) return
    event.preventDefault()
    const next = TABS[target]!
    setTab(next.id)
    tabs.current[target]?.focus()
  }, [])

  const base = { data, now, undo: { push: undo.push } }

  return (
    <FamilyContext.Provider value={family}>
      <NotificationRuntime snapshot={data.snapshot} pushApi={pushApi}>
        <div className="flex min-h-[100dvh] flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto">
            <main
              id={`panel-${tab}`}
              role="tabpanel"
              aria-labelledby={`tab-${tab}`}
              className="mx-auto w-full max-w-[420px] px-4 pt-6 pb-10 md:max-w-[680px] lg:max-w-[960px]"
            >
              {tab === 'now' ? <Now {...base} /> : null}
              {tab === 'plan' ? <Plan {...base} /> : null}
              {tab === 'journal' ? <Journal {...base} /> : null}
              {tab === 'stats' ? <Statistics {...base} /> : null}
              {tab === 'settings' ? <Settings {...base} /> : null}
            </main>
          </div>

          <UndoBar ticket={undo.ticket} onDone={undo.clear} />

          <nav
            aria-label="Разделы"
            role="tablist"
            className="grid grid-cols-5 gap-x-0.5 border-t border-[var(--line)] bg-[var(--surface)] pb-[env(safe-area-inset-bottom)]"
          >
            {TABS.map((t, index) => (
              <button
                key={t.id}
                type="button"
                id={`tab-${t.id}`}
                ref={(el) => {
                  tabs.current[index] = el
                }}
                role="tab"
                aria-selected={tab === t.id}
                aria-controls={`panel-${t.id}`}
                aria-current={tab === t.id ? 'page' : undefined}
                // Все вкладки в порядке табуляции: до неактивной можно дойти Tab,
                // стрелки работают внутри группы.
                onClick={() => setTab(t.id)}
                onKeyDown={(event) => onTabKey(event, index)}
                className="tap flex min-w-0 items-center justify-center px-0.5 text-[11px] leading-tight tracking-tighter text-[var(--muted)] md:text-[13px] aria-selected:font-medium aria-selected:text-[var(--ink)]"
              >
                {t.label}
              </button>
            ))}
          </nav>
        </div>
      </NotificationRuntime>
    </FamilyContext.Provider>
  )
}
