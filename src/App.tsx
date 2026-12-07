import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { JournalIcon, NowIcon, PlanIcon, SettingsIcon, StatsIcon } from './components/Icons.tsx'
import { NannyLauncherContext } from './components/NannyLauncher.tsx'
import type { NannyRole } from './lib/nanny/session.ts'

// Видеоняня грузится отдельным чанком: WebRTC и WebAudio не нужны на старте.
const Nanny = lazy(() => import('./screens/Nanny.tsx'))

/** ?nanny=watch из уведомления о плаче → сразу экран родителя. */
function nannyFromUrl(): NannyRole | null | undefined {
  const value = new URLSearchParams(window.location.search).get('nanny')
  if (value === null) return undefined
  return value === 'watch' ? 'parent' : value === 'camera' ? 'camera' : null
}

const TABS = [
  { id: 'now', label: 'Сейчас', Icon: NowIcon },
  { id: 'plan', label: 'План', Icon: PlanIcon },
  { id: 'journal', label: 'Журнал', Icon: JournalIcon },
  { id: 'stats', label: 'Статистика', Icon: StatsIcon },
  { id: 'settings', label: 'Настройки', Icon: SettingsIcon },
] as const

type TabId = (typeof TABS)[number]['id']

export default function App() {
  const data = useData()
  const now = useNow()
  const [tab, setTab] = useState<TabId>('now')
  // undefined — закрыта; null — открыта, роль не выбрана.
  const [nanny, setNanny] = useState<NannyRole | null | undefined>(nannyFromUrl)
  const openNanny = useCallback((role?: NannyRole) => setNanny(role ?? null), [])
  const closeNanny = useCallback(() => setNanny(undefined), [])
  useEffect(() => {
    // Параметр из уведомления одноразовый: при обновлении страницы няня не открывается снова.
    if (new URLSearchParams(window.location.search).has('nanny')) window.history.replaceState(null, '', window.location.pathname)
  }, [])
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
  const activeIndex = TABS.findIndex((t) => t.id === tab)

  // Смена вкладки — с начала экрана: длинный журнал не оставляет план прокрученным.
  const select = useCallback((id: TabId) => {
    setTab(id)
    window.scrollTo({ top: 0 })
  }, [])

  return (
    <FamilyContext.Provider value={family}>
      <NannyLauncherContext.Provider value={openNanny}>
      <NotificationRuntime snapshot={data.snapshot} pushApi={pushApi}>
        <div className="flex min-h-[100dvh] flex-col">
          <main
            id={`panel-${tab}`}
            role="tabpanel"
            aria-labelledby={`tab-${tab}`}
            className="mx-auto w-full max-w-[460px] px-5 pt-[calc(20px+env(safe-area-inset-top))] pb-[calc(128px+env(safe-area-inset-bottom))] md:max-w-[760px] md:px-8 lg:max-w-[1040px]"
          >
            {/* key — новый экран монтируется заново и проигрывает появление. */}
            <div key={tab} className="rise">
              {tab === 'now' ? <Now {...base} /> : null}
              {tab === 'plan' ? <Plan {...base} /> : null}
              {tab === 'journal' ? <Journal {...base} /> : null}
              {tab === 'stats' ? <Statistics {...base} /> : null}
              {tab === 'settings' ? <Settings {...base} /> : null}
            </div>
          </main>

          <UndoBar ticket={undo.ticket} onDone={undo.clear} />

          <nav
            aria-label="Разделы"
            role="tablist"
            className="tabbar grid grid-cols-5"
            style={{ '--i': activeIndex } as React.CSSProperties}
          >
            <span className="tab-indicator" aria-hidden="true" />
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
                onClick={() => select(t.id)}
                onKeyDown={(event) => onTabKey(event, index)}
                className="tab tap flex min-w-0 flex-col items-center justify-center gap-0.5 px-0.5 py-1.5 text-[11px] leading-tight tracking-tight md:text-[12.5px]"
              >
                <t.Icon size={23} />
                <span className="max-w-full truncate">{t.label}</span>
              </button>
            ))}
          </nav>
        </div>
        {nanny !== undefined ? (
          <Suspense fallback={null}>
            <Nanny initialRole={nanny} onClose={closeNanny} />
          </Suspense>
        ) : null}
      </NotificationRuntime>
      </NannyLauncherContext.Provider>
    </FamilyContext.Provider>
  )
}
