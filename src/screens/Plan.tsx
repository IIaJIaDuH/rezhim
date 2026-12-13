import { useMemo, useRef, useState } from 'react'
import { correctedAgeDays } from '../lib/age.ts'
import { GRID, LEARNING_RECENT_DAYS, SHORT_NAP_MIN, bandFor } from '../lib/bands.ts'
import { bedtimeBounds, compensate, cycleMode, dayAnchors, planWarnings, type Block, type Entry, type PlanInput } from '../lib/engine.ts'
import { historyOf, shortNapIndex, type DayPlan } from '../lib/dayPlan.ts'
import { dayWindows } from '../lib/statistics.ts'
import { useNotificationRuntime } from '../components/NotificationRuntime.tsx'
import { Empty, ErrorView, Loading } from '../components/States.tsx'
import { Field, Modal, inputClass } from '../components/Modal.tsx'
import { DayOverview } from '../components/plan/DayOverview.tsx'
import { AppIcon, type AppIconName } from '../components/ui/AppIcon.tsx'
import { AppCard, HeroCard, StatusPill } from '../components/ui/Surface.tsx'
import { clockOnAxis, durationText, errorMessage, parseHHMM, toHHMM } from '../ui/format.ts'
import type { ScreenBase } from '../ui/types.ts'

const LABEL = { wake: 'бодрствование', nap: 'сон', feed: 'кормление', night: 'ночь' } as const

function kindIcon(kind: Block['kind']): AppIconName {
  switch (kind) {
    case 'wake':
      return 'sun'
    case 'nap':
      return 'moon'
    case 'night':
      return 'stars'
    case 'feed':
      return 'bottle'
  }
}

export default function Plan({ data, now }: ScreenBase) {
  const { snapshot, loading, error, refresh } = data
  const { dayPlan } = useNotificationRuntime()
  const [travelOpen, setTravelOpen] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const currentRowRef = useRef<HTMLLIElement | null>(null)

  const child = snapshot?.child ?? null
  const sleeps = useMemo(() => (snapshot?.sleeps ?? []).filter((s) => s.deletedAt === null), [snapshot])
  const history = useMemo<Entry[]>(() => historyOf(sleeps), [sleeps])

  if (loading && !snapshot) return <Loading />
  if (error) return <ErrorView message={error} onRetry={() => void refresh()} />
  if (!snapshot || !child) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">План</h1>
        <Empty title="Плана ещё нет" hint="Заполните «Настройки»: дата родов, подъём и отбой. План строится по ним и по записанному сну." />
      </div>
    )
  }

  const age = correctedAgeDays(child, now)
  const band = bandFor(age)
  const bounds = bedtimeBounds(age)

  // Новорождённый (< 8 недель): часового расписания нет — только цикл.
  if (cycleMode(child, now)) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">План</h1>
        <Empty
          title="До 8 недель плана по часам нет"
          hint="Цикл «поел → пободрствовал → засыпает». Следите за окном на экране «Сейчас»; почасовой план появится после 8 недель."
        />
        <AppCard>
          <p className="text-[14px] text-[var(--muted)]">
            окно бодрствования по возрасту — около {durationText(band.wwMin)}–{durationText(band.wwMax)}; это ориентир, не расписание.
          </p>
        </AppCard>
      </div>
    )
  }

  if (dayPlan.error) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">План</h1>
        <Empty title="План этих суток не построить" hint={`${dayPlan.error}. Поправьте «Настройки» или запишите сон.`} />
      </div>
    )
  }
  const resolved = dayPlan.plan
  if (resolved === null) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight">План</h1>
        <Loading rows={3} />
      </div>
    )
  }

  const { blocks, base, choice } = resolved
  const input: PlanInput = {
    riseAt: parseHHMM(child.riseTime),
    bedtime: parseHHMM(child.bedtime),
    child,
    history,
    softMode: child.softMode,
    at: now,
  }
  const anchors = dayAnchors(history, now)
  const warnings = planWarnings(input)

  const shortIndex = shortNapIndex(base, anchors)

  const nowMin = new Date(now).getHours() * 60 + new Date(now).getMinutes()
  const skippable = new Set(
    base.filter((b) => b.kind === 'nap' && b.minutes > 0 && b.start > nowMin && !anchors.blocks.some((a) => a.start === b.start)).map((b) => b.start),
  )

  // Выезд может обрезать блок. В таком случае прогноз не помечаем фактом.
  const anchorStarts = new Set(anchors.blocks
    .filter((a) => blocks.some((b) => b.kind === 'nap' && b.start === a.start && b.minutes === a.minutes))
    .map((a) => a.start))
  const lastNap = blocks.filter((b) => b.kind === 'nap' && anchorStarts.has(b.start)).at(-1)
  const next = blocks.find((b) => (b.kind === 'nap' || b.kind === 'night') && b.start > nowMin && !anchorStarts.has(b.start))
  const decision = adjustmentText(resolved)
  const dayStart = blocks[0]?.start ?? 0
  let nowOnAxis = nowMin
  if (nowOnAxis < dayStart) nowOnAxis += 1440

  const actual = actualToday(snapshot.sleeps, now)
  const riseLabel = Number.isFinite(anchors.riseAt) ? clockOnAxis(anchors.riseAt) : toHHMM(parseHHMM(child.riseTime))
  const bedtimeLabel = clockOnAxis(blocks.find((b) => b.kind === 'night')?.start ?? parseHHMM(child.bedtime))

  return (
    <div className="flex flex-col gap-4 sm:gap-5">
      <header className="flex flex-wrap items-start justify-between gap-2.5 px-0.5 pr-16 sm:pr-24">
        <div className="flex flex-col gap-1">
          <h1 className="text-[26px] font-bold leading-tight tracking-tight text-[var(--ink)]">План</h1>
          <p className="glass-surface inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] font-medium tabular-nums text-[var(--muted)]">
            <AppIcon name="clock" className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>
              подъём {riseLabel} · отбой {bedtimeLabel}
            </span>
          </p>
        </div>

        <button
          type="button"
          onClick={() => setTravelOpen(true)}
          className="tap tile inline-flex items-center gap-2 rounded-2xl px-4 text-[14.5px] font-medium"
        >
          <AppIcon name="compass" className="h-4 w-4 text-[var(--accent)]" />
          <span>Выезд</span>
        </button>
      </header>

      {/* Обзорная 24-часовая шкала суток */}
      <HeroCard className="flex flex-col gap-3 !p-4 sm:!p-5">
        <DayOverview blocks={blocks} anchorStarts={anchorStarts} nowMin={nowMin} />
        <section className="flex flex-col gap-1.5" aria-live="polite" aria-labelledby="plan-basis">
          {next && (
            <p className="text-[16px] font-semibold tabular-nums">
              {next.kind === 'nap' ? 'Следующий сон' : 'Отбой'} по плану в {clockOnAxis(next.start)}
            </p>
          )}
          <h2 id="plan-basis" className="text-[14px] font-semibold text-[var(--accent)]">
            {decision ? 'Почему план изменился?' : 'Почему такой план?'}
          </h2>
          {decision ? (
            <p className="text-[14px] leading-snug">{decision}</p>
          ) : dayPlan.choice ? (
            <p className="text-[14px] leading-snug">Выбранная поправка не подошла к текущему дню. Показан план без неё.</p>
          ) : lastNap ? (
            <p className="text-[14px] leading-snug">
              Учли записанный сон с {clockOnAxis(lastNap.start)} до {clockOnAxis(lastNap.start + lastNap.minutes)}.
            </p>
          ) : null}
          <p className="text-[13.5px] leading-snug text-[var(--muted)]">{windowText(resolved.wakeWindow)}</p>
        </section>
        {dayPlan.choice && (
          <button
            type="button"
            onClick={() => void dayPlan.reset().catch((e) => setNote(errorMessage(e)))}
            className="tap tile inline-flex items-center gap-1.5 self-start rounded-2xl px-4 text-[14.5px] font-medium"
          >
            <AppIcon name="rotateCcw" className="h-4 w-4 text-[var(--accent)]" />
            <span>Вернуть план</span>
          </button>
        )}
      </HeroCard>

      {warnings.length > 0 ? (
        <AppCard className="border-[var(--color-feed)]/25 bg-[var(--tint-feed)]/60">
          <ul className="flex flex-col gap-1.5 text-[13.5px] text-[var(--ink)]">
            {warnings.map((warning) => (
              <li key={warning} className="flex items-start gap-2">
                <AppIcon name="info" className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warn)]" />
                <span>{warning}</span>
              </li>
            ))}
          </ul>
        </AppCard>
      ) : null}

      {shortIndex !== -1 && choice?.kind !== 'compensation' ? (
        <CompensationSection
          base={base}
          input={input}
          shortIndex={shortIndex}
          onPick={async (reason, label) => {
            await dayPlan.choose({ kind: 'compensation', reason, shortNapIndex: shortIndex, label })
          }}
          onError={setNote}
        />
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)] lg:items-start">
        {/* Вертикальный таймлайн суток */}
        <AppCard variant="accent" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="eyebrow">Сутки</h2>
            <button
              type="button"
              onClick={() => currentRowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              className="tap inline-flex items-center gap-1.5 rounded-xl px-3 text-[13px] font-medium text-[var(--accent)]"
            >
              <AppIcon name="clock" className="h-3.5 w-3.5" />
              <span>К сейчас</span>
            </button>
          </div>

          <ol className="flex flex-col gap-1.5">
            {blocks.map((b, i) => {
              const canSkip = b.kind === 'nap' && b.minutes > 0 && skippable.has(b.start) && choice?.kind !== 'skip-nap'
              const isFact = anchorStarts.has(b.start) && (b.kind === 'nap' || b.kind === 'night')
              const isCurrent = b.minutes > 0 && nowOnAxis >= b.start && nowOnAxis < b.start + b.minutes
              const isPast = b.minutes > 0 ? b.start + b.minutes <= nowOnAxis : b.start < nowOnAxis

              return (
                <li
                  key={`${b.kind}-${b.start}-${i}`}
                  ref={isCurrent ? currentRowRef : undefined}
                  className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 rounded-2xl px-3 py-2 text-[15px] transition-colors sm:grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)_auto] sm:gap-y-0 ${
                    isCurrent
                      ? 'bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]/35'
                      : isPast
                        ? 'opacity-70'
                        : 'bg-[var(--surface-muted)]/65'
                  }`}
                >
                  {/* children[0]: строго диапазон времени для E2E assertPlan */}
                  <span className="col-start-1 row-start-1 min-w-0 tabular-nums text-[13px] font-medium text-[var(--muted)] sm:col-auto sm:row-auto">
                    {b.kind === 'feed' ? clockOnAxis(b.start) : `${clockOnAxis(b.start)}–${clockOnAxis(b.start + b.minutes)}`}
                  </span>

                  {/* children[1]: иконка + точное слово LABEL[b.kind] первым до ' · ' */}
                  <span className="col-start-1 row-start-2 flex min-w-0 items-center gap-2 font-medium text-[var(--ink)] sm:col-auto sm:row-auto">
                    <span
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                        b.kind === 'wake'
                          ? 'bg-[var(--tint-awake)] text-[var(--color-awake)]'
                          : b.kind === 'feed'
                            ? 'bg-[var(--tint-feed)] text-[var(--color-feed)]'
                            : 'bg-[var(--tint-sleep)] text-[var(--color-sleep)]'
                      }`}
                      aria-hidden="true"
                    >
                      <AppIcon name={kindIcon(b.kind)} className="h-3.5 w-3.5" />
                    </span>
                    <span className="min-w-0 flex-1 break-words">
                      {LABEL[b.kind]}
                      {isFact ? <span className="font-normal text-[13px] text-[var(--color-sleep)]"> · факт</span> : null}
                      {isCurrent ? <span className="font-normal text-[13px] text-[var(--accent)]"> · сейчас</span> : null}
                    </span>
                  </span>

                  {/* children[2]: длительность + кнопка «не спал» */}
                  <span className="col-start-2 row-span-2 flex shrink-0 items-center justify-end gap-2 self-center tabular-nums text-[13px] text-[var(--muted)] sm:col-auto sm:row-auto">
                    {b.minutes > 0 ? durationText(b.minutes) : '·'}
                    {canSkip ? (
                      <button
                        type="button"
                        className="tap tile min-h-[48px] rounded-xl px-2.5 text-[13px] font-medium text-[var(--accent)]"
                        onClick={() =>
                          void dayPlan
                            .choose({ kind: 'skip-nap', at: b.start, label: `не спал в ${clockOnAxis(b.start)}` })
                            .catch((e) => setNote(errorMessage(e)))
                        }
                      >
                        не спал
                      </button>
                    ) : null}
                  </span>
                </li>
              )
            })}
          </ol>
        </AppCard>

        {/* Факт сегодня */}
        <AppCard className="flex flex-col gap-3">
          <h2 className="eyebrow">Факт сегодня</h2>
          <dl className="grid grid-cols-2 gap-2.5 text-[14px]">
            <Stat label="сон всего" value={durationText(actual.total)} norm={`${band.totalMin}–${band.totalMax} мин`} />
            <Stat label="сон днём" value={durationText(actual.day)} norm={`${band.dayMin}–${band.dayMax} мин`} />
            <Stat label="ночь" value={durationText(actual.night)} norm={`${band.nightMin}–${band.nightMax} мин`} />
            <Stat label="снов днём" value={String(actual.naps)} norm={`${band.napsMin}–${band.napsMax}`} />
          </dl>
          <p className="text-[13px] leading-relaxed text-[var(--muted)]">
            расхождение факта с планом — не ошибка. Коридор отбоя по возрасту: {clockOnAxis(bounds.earliest)}–{clockOnAxis(bounds.latest)}.
          </p>
        </AppCard>
      </div>

      {note ? (
        <p className="glass-surface rounded-2xl px-4 py-3 text-[14px] text-[var(--ink)]" role="status" aria-live="polite">
          {note}
        </p>
      ) : null}

      <p className="px-1 text-center text-[13px] text-[var(--muted)]">
        План — подсказка: он пересобирается после каждого записанного сна и не считает расхождение ошибкой.
      </p>

      {travelOpen ? (
        <TravelDialog
          onClose={() => setTravelOpen(false)}
          onApply={(atMinutes, minutes) => {
            void dayPlan
              .choose({ kind: 'travel', from: atMinutes, minutes, label: `сон с ${clockOnAxis(atMinutes)} на ${minutes} мин` })
              .then(() => {
                setTravelOpen(false)
                setNote(null)
              })
              .catch((e) => setNote(errorMessage(e)))
          }}
        />
      ) : null}
    </div>
  )
}

/** Текст берём из тех же значений, что и шкалу, а не из сохранённого label.
 *  После правки истории прежний выбор мог исчезнуть или дать другие часы. */
function windowText({ source, minutes, historyWeight, beforeCorrection }: DayPlan['wakeWindow']): string {
  const duration = durationText(minutes)
  if (source === 'manual') return `Окно бодрствования задано вручную: ${duration}.`
  const percent = Math.round(historyWeight * 100)
  const basis = source === 'history'
    ? `Учли записи за последние ${LEARNING_RECENT_DAYS} дней (${percent} %) и возраст (${100 - percent} %).`
    : 'Ориентируемся на возраст.'
  const correction = beforeCorrection === null ? '' : ` вместо ${durationText(beforeCorrection)} с учётом возрастной поправки`
  return `${basis} Базовое окно бодрствования: ${duration}${correction}.`
}

function adjustmentText({ choice, base, blocks }: DayPlan): string | null {
  if (!choice) return null
  if (choice.kind === 'skip-nap') {
    return `Вы отметили «не спал» в ${clockOnAxis(choice.at)}. Этот сон убрали из плана.`
  }
  if (choice.kind === 'travel') {
    const start = Math.round(choice.from / GRID) * GRID
    const nap = blocks.find((b) => b.kind === 'nap' && b.start === start)
    return nap ? `На время выезда запланировали сон с ${clockOnAxis(start)} до ${clockOnAxis(start + nap.minutes)}.` : null
  }
  const nap = base.filter((b) => b.kind === 'nap' && b.minutes > 0)[choice.shortNapIndex]
  if (!nap) return null
  const bedtime = choice.reason === 'earlier-bedtime'
  const after = (row: Block) => row.kind === (bedtime ? 'night' : 'nap') && row.start >= nap.start + nap.minutes
  const from = base.find(after)
  const to = blocks.find(after)
  const reason = `После короткого сна (${durationText(nap.minutes)})`
  const target = bedtime ? 'отбой' : 'следующий сон'
  if (from && to && from.start !== to.start) {
    return `${reason} перенесли ${target} с ${clockOnAxis(from.start)} на ${clockOnAxis(to.start)}.`
  }
  if (to) return `${reason} запланировали ${target} на ${clockOnAxis(to.start)}.`
  return `${reason} пересчитали остаток дня. Ещё один дневной сон не поместился.`
}

function CompensationSection({
  base,
  input,
  shortIndex,
  onPick,
  onError,
}: {
  base: Block[]
  input: PlanInput
  shortIndex: number
  onPick: (reason: 'sooner-nap' | 'earlier-bedtime', label: string) => Promise<void>
  onError: (message: string) => void
}): React.ReactNode {
  const options = compensate(input, base, shortIndex)
  if (options.length === 0) return null
  return (
    <AppCard variant="accent" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[16px] font-semibold text-[var(--ink)]">{options.length > 1 ? 'Короткий сон — два выхода' : 'Короткий сон'}</h2>
        <StatusPill tone="sleep">мягкая подстройка</StatusPill>
      </div>
      <p className="text-[13.5px] text-[var(--muted)]">
        сон {durationText(base.filter((b) => b.kind === 'nap')[shortIndex]?.minutes ?? 0)} — короче {SHORT_NAP_MIN} мин. Можно пересчитать остаток дня.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <button
            key={option.reason}
            type="button"
            className="tap tile rounded-2xl px-4 text-[15px] font-medium"
            onClick={() => void onPick(option.reason, option.label).catch((e) => onError(errorMessage(e)))}
          >
            {option.label}
          </button>
        ))}
      </div>
    </AppCard>
  )
}

function Stat({ label, value, norm }: { label: string; value: string; norm: string }) {
  return (
    <div className="rounded-2xl bg-[var(--surface-muted)] p-3">
      <dt className="text-[12.5px] font-medium text-[var(--muted)]">{label}</dt>
      <dd className="mt-0.5 text-[20px] font-bold tabular-nums text-[var(--ink)]">{value}</dd>
      <dd className="mt-0.5 text-[12px] text-[var(--muted)]">норма {norm}</dd>
    </div>
  )
}

function TravelDialog({
  onClose,
  onApply,
}: {
  onClose: () => void
  onApply: (atMinutes: number, minutes: number) => void
}): React.ReactNode {
  const [at, setAt] = useState('12:00')
  const [minutes, setMinutes] = useState('120')
  const atMinutes = parseHHMM(at)
  const duration = Number(minutes)
  const invalid = !Number.isFinite(atMinutes) || !Number.isFinite(duration) || duration < 5 || duration > 480

  return (
    <Modal title="Выезд" onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (invalid) return
          onApply(atMinutes, Math.round(duration))
        }}
      >
        <Field label="Во сколько выезд" htmlFor="travel-at" hint="Сон поставим на это время, остаток дня пересоберём">
          <input id="travel-at" type="time" step={300} className={inputClass} value={at} onChange={(e) => setAt(e.target.value)} />
        </Field>
        <Field label="Сколько минут ребёнок спит на выезде" htmlFor="travel-min" hint="Кратно 5 мин, от 5 до 480">
          <input id="travel-min" className={inputClass} inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </Field>
        {invalid ? <p className="text-[14px] text-[var(--warn)]">проверьте время и длительность</p> : null}
        <button type="submit" disabled={invalid} className="tap rounded-2xl primary text-[16px] disabled:opacity-60">
          Пересобрать день
        </button>
      </form>
    </Modal>
  )
}

function actualToday(sleeps: { startAt: string; endAt: string | null; kind: 'nap' | 'night' }[], now: number) {
  const first = dayWindows(now, 1)[0]
  const dayStart = first?.start ?? now
  const dayEnd = first?.end ?? now
  let total = 0
  let day = 0
  let night = 0
  let naps = 0
  for (const s of sleeps) {
    const start = Date.parse(s.startAt)
    const end = s.endAt === null ? now : Date.parse(s.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const from = Math.max(start, dayStart)
    const to = Math.min(end, dayEnd)
    const clipped = Math.max(0, Math.round((to - from) / 60_000))
    if (clipped <= 0) continue
    total += clipped
    if (s.kind === 'night') night += clipped
    else {
      day += clipped
      if (start >= dayStart && start < dayEnd) naps += 1
    }
  }
  return { total, day, night, naps }
}
