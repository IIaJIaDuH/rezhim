import { useCallback, useMemo, useRef, useState } from 'react'
import { useData } from './hooks/useData.ts'
import { useDiaryLaunch } from './components/DiaryLaunch.tsx'
import { useNow } from './ui/useNow.ts'
import { AtmosphereProvider } from './hooks/useAtmosphere.ts'
import { AppAtmosphere } from './components/atmosphere/AppAtmosphere.tsx'
import { AppIcon, type AppIconName } from './components/ui/AppIcon.tsx'
import { UndoBar, useUndo } from './components/UndoBar.tsx'
import { FamilyContext, type FamilyValue } from './components/FamilyContext.tsx'
import { NotificationRuntime } from './components/NotificationRuntime.tsx'
import { syncClient } from './lib/sync/instance.ts'
import { createLocalSyncAdapter } from './lib/sync/localAdapter.ts'
import { RezhimTransport } from './lib/sync/rezhimTransport.ts'
import { createPushApi } from './lib/sync/pushApi.ts'
import { useFamilySync } from './hooks/useFamilySync.ts'
import { useEffect } from 'react'
import type { TabId } from './ui/types.ts'
import Now from './screens/Now.tsx'
import Plan from './screens/Plan.tsx'
import Journal from './screens/Journal.tsx'
import Statistics from './screens/Statistics.tsx'
import Settings from './screens/Settings.tsx'

const TABS: readonly { id: TabId; label: string; icon: AppIconName }[] = [
  { id: 'now', label: 'Сейчас', icon: 'now' },
  { id: 'plan', label: 'План', icon: 'plan' },
  { id: 'journal', label: 'Журнал', icon: 'journal' },
  { id: 'stats', label: 'Статистика', icon: 'stats' },
  { id: 'settings', label: 'Настройки', icon: 'settings' },
]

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

  const theme = data.snapshot?.child.theme ?? 'auto'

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
      event.key === 'ArrowRight'
        ? index === last
          ? 0
          : index + 1
        : event.key === 'ArrowLeft'
          ? index === 0
            ? last
            : index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : -1
    if (target < 0) return
    event.preventDefault()
    const next = TABS[target]!
    setTab(next.id)
    tabs.current[target]?.focus()
  }, [])

  const base = { data, now, undo: { push: undo.push }, onNavigate: setTab }

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [tab])

  const launch = useDiaryLaunch(data)
  if (launch) return launch

  return (
    <AtmosphereProvider childTheme={theme} nowMs={now}>
      <FamilyContext.Provider value={family}>
        <NotificationRuntime snapshot={data.snapshot} pushApi={pushApi}>
          <div className="relative flex min-h-[100dvh] flex-col">
            <AppAtmosphere />

            <div className="relative z-10 min-h-0 flex-1 overflow-y-auto">
              <main
                id={`panel-${tab}`}
                role="tabpanel"
                aria-labelledby={`tab-${tab}`}
                key={tab}
                className="screen-transition mx-auto w-full max-w-[436px] px-4 pt-[calc(1.25rem+env(safe-area-inset-top))] pb-8 md:max-w-[700px] md:px-6 lg:max-w-[980px]"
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
              className="tabbar tabbar-glass sticky bottom-0 z-20 grid grid-cols-5 px-1 pt-1.5 pb-[calc(0.4rem+env(safe-area-inset-bottom))]"
            >
              {TABS.map((t, index) => {
                const selected = tab === t.id
                return (
                  <button
                    key={t.id}
                    type="button"
                    id={`tab-${t.id}`}
                    ref={(el) => {
                      tabs.current[index] = el
                    }}
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`panel-${t.id}`}
                    aria-current={selected ? 'page' : undefined}
                    onClick={() => setTab(t.id)}
                    onKeyDown={(event) => onTabKey(event, index)}
                    className="tab tap flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-2xl px-0.5 py-1 text-[11px] leading-tight tracking-tight text-[var(--muted)] md:text-[12.5px] aria-selected:font-semibold"
                  >
                    <span
                      className={`flex h-7 w-11 items-center justify-center rounded-full transition-all duration-200 ${
                        selected
                          ? 'scale-[1.04] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'text-[var(--muted)]'
                      }`}
                      aria-hidden="true"
                    >
                      <AppIcon name={t.icon} className="h-[19px] w-[19px]" />
                    </span>
                    <span className="max-w-full truncate">{t.label}</span>
                  </button>
                )
              })}
            </nav>
          </div>
        </NotificationRuntime>
      </FamilyContext.Provider>
    </AtmosphereProvider>
  )
}
