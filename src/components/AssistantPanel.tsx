import { useCallback, useEffect, useId, useState } from 'react'
import { useFamilySync } from '../hooks/useFamilySync.ts'
import { SyncError, type FamilySyncClient } from '../lib/sync/index.ts'
import { CopyIcon, SparkIcon } from './Icons.tsx'

type AgentInfo = {
  enabled: boolean
  mcpUrl: string | null
  timeZone: string
  agents: { id: string; label: string; owner: string; createdAt: string; lastSeenAt: string }[]
}
type ConnectCode = { code: string; expiresAt: string; ttlMin: number }

const when = (iso: string) => new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso))

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/** Подключение ИИ-ассистента (Meta Muse и др.) к семье по MCP. */
export default function AssistantPanel({ client }: { client: FamilySyncClient }) {
  const sync = useFamilySync(client)
  const id = useId()
  const [info, setInfo] = useState<AgentInfo | null>(null)
  const [code, setCode] = useState<ConnectCode | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState<'url' | 'code' | null>(null)
  const [clock, setClock] = useState(Date.now)

  const ready = sync.configured && sync.connected && sync.authorized

  const load = useCallback(async () => {
    try {
      setInfo(await client.requestAuthenticated<AgentInfo>('/v1/agent/info', 'GET'))
      setError(null)
    } catch (e) {
      setError(e instanceof SyncError ? e.message : 'Не удалось получить настройки ассистента.')
    }
  }, [client])

  useEffect(() => {
    if (ready) void load()
  }, [ready, load])

  useEffect(() => {
    if (!code) return
    const timer = setInterval(() => setClock(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [code])

  const left = code ? Math.max(0, Date.parse(code.expiresAt) - clock) : 0
  const expired = code !== null && left === 0

  const getCode = async () => {
    setBusy(true)
    setError(null)
    try {
      setCode(await client.requestAuthenticated<ConnectCode>('/v1/agent/connect-code', 'POST', {}))
      setClock(Date.now())
    } catch (e) {
      setError(e instanceof SyncError ? e.message : 'Не удалось получить код.')
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (deviceId: string) => {
    setBusy(true)
    try {
      await client.requestAuthenticated(`/v1/devices/${deviceId}`, 'DELETE')
      await load()
    } catch (e) {
      setError(e instanceof SyncError ? e.message : 'Не удалось отключить агента.')
    } finally {
      setBusy(false)
    }
  }

  const doCopy = async (what: 'url' | 'code', text: string) => {
    if (await copy(text)) {
      setCopied(what)
      setTimeout(() => setCopied(null), 1600)
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-4 text-[var(--ink)]">
      <header className="flex items-center gap-3">
        <span className="bubble t-feed" aria-hidden="true">
          <SparkIcon size={20} />
        </span>
        <div>
          <h2 id={`${id}-title`} className="text-[18px] font-semibold tracking-tight">ИИ-ассистент</h2>
          <p className="text-[13px] text-[var(--muted)]">Meta Muse, Claude, ChatGPT — по протоколу MCP</p>
        </div>
      </header>

      <p className="text-[14px] leading-relaxed text-[var(--muted)]">
        Скажите ассистенту «малыш заснул» или «когда укладывать?» — он запишет событие в журнал и ответит по вашим данным:
        статус, план дня, статистика и советы по возрасту.
      </p>

      {!ready ? (
        <p className="rounded-[18px] bg-[var(--track)] p-4 text-[14px] leading-relaxed">
          Ассистент работает через ваш сервер синхронизации. Сначала подключите устройство к семье в разделе выше.
        </p>
      ) : info && !info.enabled ? (
        <p className="rounded-[18px] bg-[var(--track)] p-4 text-[14px] leading-relaxed">
          На сервере не включено подключение ассистентов. Администратору: задайте <code>REZHIM_PUBLIC_URL</code> (например
          {' '}<code>https://glazkam.ru/api</code>) и перезапустите сервер.
        </p>
      ) : info?.mcpUrl ? (
        <>
          <ol className="flex flex-col gap-3 text-[14px] leading-relaxed">
            <li className="flex gap-3">
              <span className="step">1</span>
              <div className="min-w-0 flex-1">
                В ассистенте откройте «Подключения» / «Коннекторы» → «Добавить MCP-сервер» и вставьте адрес:
                <div className="mt-2 flex items-center gap-2 rounded-[16px] bg-[var(--track)] p-2 pl-3">
                  <code className="min-w-0 flex-1 truncate text-[13px]" data-testid="mcp-url">{info.mcpUrl}</code>
                  <button type="button" className="tap btn min-h-11 px-3 text-[14px]" onClick={() => void doCopy('url', info.mcpUrl!)}>
                    <CopyIcon size={16} />
                    {copied === 'url' ? 'Скопировано' : 'Копировать'}
                  </button>
                </div>
              </div>
            </li>
            <li className="flex gap-3">
              <span className="step">2</span>
              <div className="min-w-0 flex-1">
                Ассистент откроет страницу «Режима». Введите там код подключения — он одноразовый и живёт {code?.ttlMin ?? 15} минут.
                {code && !expired ? (
                  <div className="mt-3 flex flex-col items-center gap-2 rounded-[22px] bg-[radial-gradient(80%_120%_at_50%_0%,rgb(var(--glow)/22%),transparent_70%)] p-4">
                    <output className="font-mono text-[30px] font-semibold tracking-[0.18em]" data-testid="connect-code" aria-live="polite">
                      {code.code}
                    </output>
                    <span className="text-[13px] text-[var(--muted)]">
                      ещё {Math.floor(left / 60_000)}:{String(Math.floor((left % 60_000) / 1000)).padStart(2, '0')}
                    </span>
                    <button type="button" className="tap btn min-h-11 px-4 text-[14px]" onClick={() => void doCopy('code', code.code)}>
                      <CopyIcon size={16} />
                      {copied === 'code' ? 'Скопировано' : 'Скопировать код'}
                    </button>
                  </div>
                ) : (
                  <button type="button" className="tap btn primary mt-3 w-full text-[15px]" disabled={busy} onClick={() => void getCode()}>
                    <SparkIcon size={18} />
                    {expired ? 'Код истёк — получить новый' : 'Получить код'}
                  </button>
                )}
              </div>
            </li>
          </ol>

          {info.agents.length > 0 ? (
            <div className="flex flex-col gap-2">
              <h3 className="text-[14px] font-semibold text-[var(--muted)]">Подключены</h3>
              <ul className="flex flex-col gap-2">
                {info.agents.map((a) => (
                  <li key={a.id} className="flex items-center gap-3 rounded-[18px] bg-[var(--track)] p-3">
                    <span className="bubble t-feed" aria-hidden="true">
                      <SparkIcon size={18} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-semibold">{a.label}</div>
                      <div className="text-[12px] text-[var(--muted)]">
                        от имени {a.owner} · был {when(a.lastSeenAt)}
                      </div>
                    </div>
                    <button type="button" className="tap btn min-h-11 px-3 text-[14px]" disabled={busy} onClick={() => void revoke(a.id)}>
                      Отключить
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="text-[12px] leading-relaxed text-[var(--muted)]">
            Время ассистент считает по поясу {info.timeZone}. Ассистент — не врач: при тревожных симптомах обращайтесь к педиатру.
          </p>
        </>
      ) : (
        <p className="text-[14px] text-[var(--muted)]">{error ? '' : 'Загружаем…'}</p>
      )}

      {error ? (
        <p role="alert" className="text-[14px] text-[var(--warn)]">
          {error}
        </p>
      ) : null}
    </section>
  )
}
