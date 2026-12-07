import { useEffect, useId, useState, type FormEvent } from 'react'
import { useFamilySync } from '../hooks/useFamilySync.ts'
import { SyncError, type FamilySyncClient, type SyncDraft } from '../lib/sync/index.ts'
import { UsersIcon } from './Icons.tsx'

const control = 'field min-h-12 disabled:opacity-50'
const button = 'btn min-h-12 py-2 disabled:cursor-not-allowed disabled:opacity-50'
const labels = { child: 'Настройки ребёнка', sleep: 'Сон', feed: 'Кормление', diaper: 'Подгузник' }
const date = (at: number | string) => new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(at))

/** Изолированная панель: не подключена к App до готовности DATA/UI. */
export default function FamilySyncPanel({ client }: { client: FamilySyncClient }) {
  const sync = useFamilySync(client)
  const id = useId()
  const [mode, setMode] = useState<'create' | 'join'>('join')
  const [setupToken, setSetupToken] = useState('')
  const [inviteCode, setInviteCode] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)
  const [draft, setDraft] = useState<SyncDraft | null>(null)
  const [clock, setClock] = useState(Date.now)
  const value = draft ?? sync.draft
  const busy = sync.actionPending || sync.phase === 'syncing' || sync.phase === 'loading'
  const disabled = busy || !sync.configured
  useEffect(() => {
    if (!sync.invite) return
    const timer = setTimeout(() => setClock(Date.now()), Math.min(2_147_483_647, Math.max(0, Date.parse(sync.invite.expiresAt) - Date.now()) + 1))
    return () => clearTimeout(timer)
  }, [sync.invite])
  const run = async (action: () => Promise<void>) => {
    setLocalError(null)
    try { await action() } catch (error) {
      setLocalError(error instanceof SyncError ? error.message : error instanceof Error && error.message.startsWith('Адрес API') ? error.message : 'Не удалось выполнить действие. Данные остаются на устройстве.')
    }
  }
  const updateDraft = (next: SyncDraft, persistName = false) => {
    setDraft(next)
    // Поклавишный URL только в React memory: до @ даже валидный host:port может быть частью credentials.
    if (persistName) void run(() => sync.saveDraft({ baseUrl: sync.draft.baseUrl, caregiverName: next.caregiverName }))
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const secret = mode === 'create' ? setupToken : inviteCode
    // Секрет очищается сразу, в том числе при ошибке; не попадает в draft, storage или URL.
    setSetupToken(''); setInviteCode('')
    void run(() => mode === 'create' ? sync.create({ ...value, setupToken: secret }) : sync.join({ ...value, inviteCode: secret }))
  }
  const phaseText = sync.phase === 'loading' ? 'Читаем состояние устройства…'
    : !sync.configured ? 'Подключение пока недоступно: контракт сервера или адаптер данных не подключён.'
      : !sync.connected ? 'Семейная синхронизация выключена.'
        : sync.phase === 'syncing' ? 'Отправляем очередь и проверяем записи семьи…'
          : sync.actionPending ? 'Ждём ответ сервера…'
            : sync.phase === 'offline' ? 'Нет сети. Записи остаются на устройстве.'
              : sync.error ? 'Нужна проверка подключения.' : 'Устройство подключено к семье.'
  const expired = sync.invite ? Date.parse(sync.invite.expiresAt) <= Math.max(clock, Date.now()) : false
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-4 text-[var(--ink)]">
      <header>
        <div className="flex items-center gap-3">
          <span className="bubble t-sleep" aria-hidden="true"><UsersIcon size={20} /></span>
          <h2 id={`${id}-title`} className="text-[18px] font-semibold tracking-tight">Семья и синхронизация</h2>
        </div>
        <p className="mt-2 text-sm text-[var(--muted)]">Без подключения всё работает на этом устройстве. Отправка записей на сервер начнётся только после вашего действия.</p>
      </header>
      <div aria-live="polite" aria-atomic="true" className="rounded-[20px] bg-[var(--track)] px-4 py-3">
        <p className="flex items-center gap-2 font-medium"><span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${sync.connected && !sync.error ? 'bg-[var(--ok)]' : 'bg-[var(--muted)]'}`} />{phaseText}</p>
        {sync.lastSync !== null && <p className="mt-1 text-sm text-[var(--muted)]">Последний успешный обмен: {date(sync.lastSync)}</p>}
        {sync.nextRetryAt !== null && sync.error && <p className="mt-1 text-sm">Следующая попытка не раньше {date(sync.nextRetryAt)}.</p>}
      </div>
      {(localError || sync.error) && <p role="alert" className="text-sm">{localError ?? sync.error}</p>}
      {!sync.connected && (
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label htmlFor={`${id}-url`} className="mb-1 block text-sm font-medium text-[var(--muted)]">Адрес API</label>
            <input id={`${id}-url`} type="url" value={value.baseUrl} onChange={(event) => updateDraft({ ...value, baseUrl: event.target.value })} onBlur={() => void run(() => sync.saveDraft(value))} className={control} placeholder="https://glazkam.ru" autoComplete="off" spellCheck={false} required disabled={busy} aria-describedby={`${id}-url-help`} />
            <p id={`${id}-url-help`} className="mt-1 text-sm text-[var(--muted)]">HTTPS без логина и пароля. Адрес с портом завершите /. На glazkam.ru адрес заполняется автоматически.</p>
          </div>
          <div>
            <label htmlFor={`${id}-name`} className="mb-1 block text-sm font-medium text-[var(--muted)]">Ваше имя для второго родителя</label>
            <input id={`${id}-name`} value={value.caregiverName} onChange={(event) => updateDraft({ ...value, caregiverName: event.target.value }, true)} className={control} autoComplete="nickname" maxLength={80} required disabled={busy} />
          </div>
          <fieldset disabled={disabled}>
            <legend className="text-sm font-medium text-[var(--muted)]">Как подключиться</legend>
            <div className="flex flex-wrap gap-x-5">
              <label className="flex min-h-12 items-center gap-2"><input type="radio" name={`${id}-mode`} checked={mode === 'join'} onChange={() => setMode('join')} />По приглашению</label>
              <label className="flex min-h-12 items-center gap-2"><input type="radio" name={`${id}-mode`} checked={mode === 'create'} onChange={() => setMode('create')} />Первое устройство</label>
            </div>
          </fieldset>
          {mode === 'create' ? <div>
            <label htmlFor={`${id}-setup`} className="mb-1 block text-sm font-medium text-[var(--muted)]">Токен первоначальной настройки</label>
            <input id={`${id}-setup`} type="password" value={setupToken} onChange={(event) => setSetupToken(event.target.value)} autoComplete="off" spellCheck={false} className={control} required disabled={disabled} aria-describedby={`${id}-secret-help`} />
          </div> : <div>
            <label htmlFor={`${id}-invite`} className="mb-1 block text-sm font-medium text-[var(--muted)]">Код приглашения — 6 цифр</label>
            <input id={`${id}-invite`} type="password" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={inviteCode} onChange={(event) => setInviteCode(event.target.value.replace(/\D/g, ''))} autoComplete="off" className={control} required disabled={disabled} aria-describedby={`${id}-secret-help`} />
          </div>}
          <p id={`${id}-secret-help`} className="text-sm text-[var(--muted)]">Код и токен настройки не сохраняются. После попытки подключения поле очищается.</p>
          <button type="submit" disabled={disabled} className="tap primary w-full rounded-2xl py-2 text-[16px] disabled:cursor-not-allowed disabled:opacity-50">{sync.actionPending ? 'Подключаем…' : mode === 'create' ? 'Создать семью и включить обмен' : 'Присоединиться и включить обмен'}</button>
        </form>
      )}
      {sync.connected && (
        <div className="space-y-3">
          <p className="break-words">Вы: <span className="font-medium">{sync.member?.name}</span></p>
          <p className="text-sm text-[var(--muted)]">Автор каждой полученной записи передаётся адаптеру данных. Отключение удалит JWT с устройства, но не локальные записи и не очередь этой семьи.</p>
          <ul aria-label="Участники семьи" className="space-y-1 text-sm">
            {sync.members.length ? sync.members.map((member) => <li key={member.id}>{member.name}{member.id === sync.member?.id ? ' — это устройство' : ' — второй родитель'}</li>) : <li>Список участников ещё не получен.</li>}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={disabled} onClick={() => void run(sync.sync)} className="tap primary rounded-2xl px-4 py-2 text-[16px] disabled:cursor-not-allowed disabled:opacity-50">Синхронизировать сейчас</button>
            <button type="button" disabled={disabled} onClick={() => void run(sync.connect)} className={button}>Проверить доступ</button>
            <button type="button" disabled={disabled || sync.members.length >= 2} onClick={() => void run(sync.inviteFamily)} className={button}>Создать приглашение</button>
            <button type="button" disabled={busy} onClick={() => void run(sync.disconnect)} className={button}>Отключить устройство</button>
          </div>
          {sync.invite && <div aria-live="polite" className="space-y-1">
            <p>{expired ? 'Приглашение истекло. Создайте новое.' : <>Код приглашения: <strong className="font-medium tabular-nums tracking-widest">{sync.invite.code}</strong></>}</p>
            <p className="text-sm text-[var(--muted)]">Создал: {sync.invite.createdBy.name}. Действует до {date(sync.invite.expiresAt)} — время получено от сервера.</p>
          </div>}
        </div>
      )}
      {(sync.phase === 'syncing' || sync.actionPending) && <button type="button" onClick={sync.abort} className={button}>Отменить запрос</button>}
      <div aria-live="polite" className="space-y-2 border-t border-[var(--card-line)] pt-4">
        <h3 className="font-medium">Очередь: {sync.pendingCount}</h3>
        {sync.pending.length === 0 ? <p className="text-sm text-[var(--muted)]">Нет изменений в очереди этой семьи. Это не подтверждение обмена, если синхронизация выключена.</p> : <ul className="divide-y divide-[var(--line)] text-sm">
          {sync.pending.slice(0, 20).map((row) => <li key={row.operationId} className="py-2">
            <span>{labels[row.entity]} — {row.status === 'error' ? 'не отправлено' : 'ожидает отправки'}. Попыток: {row.attempts}.</span>
            {row.error && <p className="mt-1">{row.error}</p>}
            {row.nextAttemptAt > 0 && <p className="text-[var(--muted)]">Повтор не раньше {date(row.nextAttemptAt)}.</p>}
          </li>)}
          {sync.pending.length > 20 && <li className="py-2">Ещё {sync.pending.length - 20} в очереди.</li>}
        </ul>}
      </div>
      <div aria-live="polite" className="space-y-2">
        <h3 className="font-medium">Расхождения записей</h3>
        {sync.conflicts.length === 0 ? <p className="text-sm text-[var(--muted)]">{sync.lastSync === null ? 'Статус появится после первого обмена с сервером.' : 'Сервер не сообщил о расхождениях при последнем обмене.'}</p> : <ul className="space-y-2 text-sm">{sync.conflicts.map((conflict) => <li key={conflict.id}>
          <p>У вас разные записи: {labels[conflict.entity].toLocaleLowerCase('ru')}.</p>
          <p>Авторы: {conflict.authors.map((author) => author.name).join(', ') || 'не указаны сервером'}. Обе записи сохранены; проверьте журнал.</p>
        </li>)}</ul>}
      </div>
    </section>
  )
}
