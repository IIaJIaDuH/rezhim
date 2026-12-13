import { useMemo, useSyncExternalStore } from 'react'
import type { Snapshot } from '../lib/model.ts'
import { syncClient } from '../lib/sync/instance.ts'
import type { SyncView } from '../lib/sync/types.ts'
import { DIAPER_KIND_LABEL, FEED_KIND_LABEL, SLEEP_KIND_LABEL, dayLabel, hhmm, durationText, MS_MIN } from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'
import { useFamily, authorLabel } from './FamilyContext.tsx'
import { AppIcon, type AppIconName } from './ui/AppIcon.tsx'
import { AppCard } from './ui/Surface.tsx'

/** Не полагаемся на порядок массива: метки могут быть из разных часовых поясов. */
function latest<T extends { deletedAt: string | null }>(rows: T[], stamp: (row: T) => string): T | undefined {
  let best = -Infinity
  let result: T | undefined
  for (const row of rows) {
    if (row.deletedAt !== null) continue
    const at = Date.parse(stamp(row))
    if (at > best) { best = at; result = row }
  }
  return result
}

function moment(iso: string, now: number) {
  const at = Date.parse(iso)
  const date = dayLabel(at, now)
  if (date === 'сегодня') return hhmm(iso)
  const year = new Date(at).getFullYear()
  return `${date}${year !== new Date(now).getFullYear() && date !== 'вчера' ? ' ' + year : ''} · ${hhmm(iso)}`
}

type Exchange = Pick<SyncView, 'phase' | 'connected' | 'authorized' | 'error' | 'lastSync' | 'pendingCount'>

/** Успешный pull не означает, что второй телефон уже отдал свои локальные изменения. */
export function exchangeText(view: Exchange, online: boolean, now: number): string {
  if (view.phase === 'loading') return 'Проверяем связь с семьёй…'
  if (!view.connected) return 'Семейный обмен выключен. Только записи этого устройства.'
  const { lastSync, pendingCount } = view
  const valid = lastSync !== null && Number.isFinite(lastSync) && lastSync <= now + 2_000
  const lines: string[] = []
  if (!online || view.phase === 'offline') lines.push('Нет сети.')
  else if (!view.authorized || view.error || view.phase === 'error') lines.push('Не удалось обновить записи.')
  else if (view.phase === 'syncing' || view.phase === 'connecting') lines.push('Обновляем записи…')
  if (valid) lines.push(`Обмен с сервером: ${moment(new Date(lastSync).toISOString(), now)}.`)
  else if (lastSync === null) lines.push('Первого обмена ещё не было.')
  else lines.push('Проверьте время на устройстве.')
  if (pendingCount > 0) lines.push(`Не отправлено: ${pendingCount}.`)
  if (!online || view.phase === 'offline' || !view.authorized || view.error || view.phase === 'error' ||
      !valid || now - lastSync > 90_000) {
    lines.push('На другом телефоне могут быть новые записи.')
  } else {
    lines.push('У второго родителя могут оставаться неотправленные записи.')
  }
  return lines.join(' ')
}

export function FamilyHandoff({ snapshot, now, onNavigate }: {
  snapshot: Snapshot
  now: number
  onNavigate: ScreenBase['onNavigate']
}) {
  const family = useFamily()
  // App отвечает за attach и сетевой цикл. Здесь нужна только подписка на его состояние.
  const sync = useSyncExternalStore(syncClient.subscribe, syncClient.getSnapshot, syncClient.getSnapshot)
  const sleep = useMemo(() => latest(snapshot.sleeps, (s) => s.startAt), [snapshot.sleeps])
  const feed = useMemo(() => latest(snapshot.feeds, (f) => f.at), [snapshot.feeds])
  const diaper = useMemo(() => latest(snapshot.diapers, (d) => d.at), [snapshot.diapers])
  const entries: { title: string; icon: AppIconName; tint: string; detail: string; at: string; by?: string }[] = [
    {
      title: 'Сон', icon: 'moon', tint: 'bg-[var(--tint-sleep)] text-[var(--color-sleep)]',
      detail: sleep ? SLEEP_KIND_LABEL[sleep.kind] + (sleep.endAt ? ' · ' +
        durationText((Date.parse(sleep.endAt) - Date.parse(sleep.startAt)) / MS_MIN) : ' · идёт сейчас') : '',
      at: sleep ? moment(sleep.startAt, now) + (sleep.endAt ? ' → ' + moment(sleep.endAt, now) : '') : '',
      by: sleep?.byMember,
    },
    {
      title: 'Кормление', icon: feed?.kind === 'solid' ? 'bowl' : feed?.kind.startsWith('breast') ? 'breast' : 'bottle',
      tint: 'bg-[var(--tint-feed)] text-[var(--color-feed)]',
      detail: feed ? [FEED_KIND_LABEL[feed.kind],
        feed.amountMl !== null ? `${feed.amountMl} мл` : '',
        feed.durationSec !== null ? durationText(feed.durationSec / 60) : ''].filter(Boolean).join(' · ') : '',
      at: feed ? moment(feed.at, now) : '', by: feed?.byMember,
    },
    {
      title: 'Подгузник', icon: 'diaper', tint: 'bg-[var(--tint-diaper)] text-[var(--color-diaper)]',
      detail: diaper ? DIAPER_KIND_LABEL[diaper.kind] : '', at: diaper ? moment(diaper.at, now) : '', by: diaper?.byMember,
    },
  ]

  return (
    <AppCard className="flex flex-col gap-1 !py-2">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h2 className="text-[16px] font-semibold">Передача смены</h2>
        {onNavigate && (
          <button className="tap inline-flex items-center gap-1 rounded-xl px-2 text-[13px] font-semibold text-[var(--accent)]"
            type="button" onClick={() => onNavigate('journal')}>
            Журнал <AppIcon name="chevronRight" className="h-4 w-4" />
          </button>
        )}
      </div>
      <ul className="divide-y divide-[var(--line)]">
        {entries.map(({ title, icon, tint, detail, at, by }) => {
          const author = by && authorLabel(by, family)
          return (
            <li key={title} className="flex items-center gap-2.5 py-2">
              <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${tint}`}>
                <AppIcon name={icon} className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap justify-between gap-x-2 text-[14px] font-semibold">
                  <span>{title}</span>
                  <span className="tabular-nums">{at || 'Нет записей'}</span>
                </div>
                {detail && <p className="break-words text-[13px] text-[var(--muted)]">
                  {detail}{author && <> · <bdi>{author}</bdi></>}
                </p>}
              </div>
            </li>
          )
        })}
      </ul>
      <p className="pb-2 text-[13px] text-[var(--muted)]" aria-live="polite">
        {exchangeText(sync, typeof navigator === 'undefined' || navigator.onLine, now)}
        {family.conflicts.length > 0 && <strong className="block text-[var(--warn)]">В записях есть расхождения. Сверьте журнал.</strong>}
      </p>
    </AppCard>
  )
}
