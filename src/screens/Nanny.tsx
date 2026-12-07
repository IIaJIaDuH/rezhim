import { useEffect, useMemo, useRef, useState } from 'react'
import { useFamilySync } from '../hooks/useFamilySync.ts'
import { syncClient } from '../lib/sync/instance.ts'
import { SyncError } from '../lib/sync/index.ts'
import { CryDetector, SENSITIVITY, measure, type Sensitivity } from '../lib/nanny/cry.ts'
import { CameraHost, NannyChannel, Viewer, type AlertData, type NannyApi, type NannyConfig, type NannyPeer, type NannyRole, type ViewerState } from '../lib/nanny/session.ts'
import { CameraIcon, CloseIcon, MicIcon, MoonIcon, WaveIcon } from '../components/Icons.tsx'

const SENS_KEY = 'rezhim:nanny-sensitivity'
const ROLE_KEY = 'rezhim:nanny-role'

const api: NannyApi = { request: (path, method, body) => syncClient.requestAuthenticated(path, method, body) }

function mediaError(error: unknown): string {
  if (!navigator.mediaDevices?.getUserMedia) return 'Браузер не даёт доступ к камере: видеоняне нужен https и современный браузер.'
  const name = (error as { name?: string }).name
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Нет разрешения на камеру и микрофон. Разрешите их в настройках браузера или телефона и откройте видеоняню снова.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'Не нашли камеру или микрофон на этом устройстве.'
  if (name === 'NotReadableError') return 'Камера занята другим приложением.'
  if (error instanceof SyncError) return error.message
  return 'Не удалось запустить видеоняню. Проверьте связь и попробуйте ещё раз.'
}

const time = (at: number) => new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(new Date(at))

/** Индикатор громкости: 12 столбиков. */
function Meter({ level, label }: { level: number; label: string }) {
  const bars = 12
  const lit = Math.round(Math.min(1, level / 30) * bars)
  return (
    <div className="flex items-end gap-[3px]" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={30} aria-valuenow={Math.round(level)}>
      {Array.from({ length: bars }, (_, i) => (
        <span
          key={i}
          className="w-[5px] rounded-full transition-[background-color,height] duration-150"
          style={{
            height: 6 + i * 1.6,
            backgroundColor: i < lit ? (i > 8 ? 'var(--warn)' : i > 5 ? 'var(--feed)' : 'var(--diaper)') : 'rgb(255 255 255 / 14%)',
          }}
        />
      ))}
    </div>
  )
}

/** Короткий сигнал тревоги на телефоне родителя (если экран няни открыт). */
function beep(): void {
  try {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.4, ctx.currentTime + 0.05)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.9)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 1)
    osc.onended = () => void ctx.close()
  } catch {
    /* звук недоступен — остаётся вибрация и баннер */
  }
}

export default function Nanny({ initialRole, onClose }: { initialRole: NannyRole | null; onClose: () => void }) {
  const sync = useFamilySync(syncClient)
  const ready = sync.configured && sync.connected && sync.authorized
  const [role, setRole] = useState<NannyRole | null>(initialRole)
  const lastRole = useMemo(() => localStorage.getItem(ROLE_KEY) as NannyRole | null, [])

  // Escape закрывает, фон не прокручивается.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
    }
  }, [onClose])

  const choose = (r: NannyRole) => {
    localStorage.setItem(ROLE_KEY, r)
    setRole(r)
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="nanny-title" className="nanny fixed inset-0 z-50 overflow-y-auto">
      <div className="mx-auto flex min-h-full w-full max-w-[560px] flex-col gap-5 px-5 pt-[calc(16px+env(safe-area-inset-top))] pb-[calc(24px+env(safe-area-inset-bottom))]">
        <header className="flex items-center gap-3">
          <span className="bubble t-sleep" aria-hidden="true">
            <CameraIcon size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="nanny-title" className="text-[20px] font-semibold tracking-tight">Видеоняня</h2>
            <p className="text-[13px] text-[var(--muted)]">
              {role === 'camera' ? 'Этот телефон — камера у кроватки' : role === 'parent' ? 'Смотрю за малышом' : 'Два телефона, видео и звук напрямую'}
            </p>
          </div>
          {role ? (
            <button type="button" className="tap btn min-h-11 px-3 text-[14px]" onClick={() => setRole(null)}>
              Сменить
            </button>
          ) : null}
          <button type="button" className="tap btn min-h-11 min-w-11 !px-0" aria-label="Закрыть видеоняню" onClick={onClose}>
            <CloseIcon size={20} />
          </button>
        </header>

        {!ready ? (
          <section className="card flex flex-col gap-3 p-5 text-[15px] leading-relaxed">
            <p>Видеоняня соединяет телефоны вашей семьи через сервер синхронизации.</p>
            <p className="text-[var(--muted)]">Подключите оба телефона к семье: Настройки → «Семья и синхронизация».</p>
          </section>
        ) : role === 'camera' ? (
          <CameraView />
        ) : role === 'parent' ? (
          <ParentView />
        ) : (
          <div className="grid gap-3">
            {(
              [
                ['camera', CameraIcon, 'Камера у кроватки', 'Оставьте этот телефон рядом с малышом на зарядке. Он покажет видео и сообщит о плаче.', 't-sleep'],
                ['parent', WaveIcon, 'Смотреть и слушать', 'Видео и звук с камеры на этом телефоне. Тревога о плаче придёт, даже если приложение закрыто.', 't-feed'],
              ] as const
            ).map(([r, Icon, title, text, tone]) => (
              <button
                key={r}
                type="button"
                onClick={() => choose(r)}
                className="tap card flex items-start gap-4 p-5 text-left transition-transform hover:-translate-y-0.5"
              >
                <span className={`bubble ${tone} !h-12 !w-12`} aria-hidden="true">
                  <Icon size={24} />
                </span>
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="text-[17px] font-semibold">
                    {title}
                    {lastRole === r ? <span className="ml-2 text-[12px] font-normal text-[var(--muted)]">в прошлый раз</span> : null}
                  </span>
                  <span className="text-[14px] leading-relaxed text-[var(--muted)]">{text}</span>
                </span>
              </button>
            ))}
            <p className="px-1 text-[13px] leading-relaxed text-[var(--muted)]">
              Видео идёт напрямую между телефонами и нигде не сохраняется. Сервер передаёт только служебные сообщения для соединения.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

function CameraView() {
  const video = useRef<HTMLVideoElement>(null)
  const detector = useRef<CryDetector | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(true)
  const [viewers, setViewers] = useState(0)
  const [parents, setParents] = useState<NannyPeer[]>([])
  const [level, setLevel] = useState(0)
  const [dim, setDim] = useState(false)
  const [facing, setFacing] = useState<'environment' | 'user'>('environment')
  const [lastAlert, setLastAlert] = useState<{ at: number; delivered: number } | null>(null)
  const [testState, setTestState] = useState<string | null>(null)
  const [sens, setSens] = useState<Sensitivity>(() => {
    const saved = localStorage.getItem(SENS_KEY)
    return saved === 'low' || saved === 'high' ? saved : 'medium'
  })

  useEffect(() => {
    detector.current?.setSensitivity(sens)
    localStorage.setItem(SENS_KEY, sens)
  }, [sens])

  useEffect(() => {
    let disposed = false
    let stream: MediaStream | null = null
    let channel: NannyChannel | null = null
    let host: CameraHost | null = null
    let audio: AudioContext | null = null
    let timer: ReturnType<typeof setInterval> | undefined
    let wake: { release: () => Promise<void> } | null = null
    setStarting(true)
    setError(null)

    void (async () => {
      try {
        const config = await api.request<NannyConfig>('/v1/nanny/config', 'POST', {})
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 20 } },
          // Без шумоподавления: оно «съедает» детский плач как шум.
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
        })
        if (disposed) return
        if (video.current) video.current.srcObject = stream

        channel = new NannyChannel(api, 'camera', {
          onMessage: (m) => void host?.handle(m).catch(() => undefined),
          onPeers: (peers) => setParents(peers.filter((p) => p.role === 'parent')),
          onError: () => undefined,
        })
        host = new CameraHost(channel, config.iceServers, stream)
        host.onViewers = setViewers
        void channel.start()

        audio = new AudioContext()
        const analyser = audio.createAnalyser()
        analyser.fftSize = 2048
        analyser.smoothingTimeConstant = 0.6
        audio.createMediaStreamSource(stream).connect(analyser)
        const timeBuf = new Float32Array(analyser.fftSize)
        const freqBuf = new Float32Array(analyser.frequencyBinCount)
        const det = new CryDetector(sens)
        detector.current = det
        let tick = 0
        timer = setInterval(() => {
          const event = det.update(measure(analyser, timeBuf, freqBuf), performance.now())
          if (++tick % 2 === 0) setLevel(det.level)
          if (event) {
            void api
              .request<{ delivered: number }>('/v1/nanny/alert', 'POST', { kind: 'cry', level: Math.min(120, event.levelDb) })
              .then((r) => setLastAlert({ at: Date.now(), delivered: r.delivered }))
              .catch(() => setLastAlert({ at: Date.now(), delivered: 0 }))
          }
        }, 100)

        // Экран не гаснет, пока телефон работает камерой.
        const wl = (navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock
        wake = (await wl?.request('screen').catch(() => null)) ?? null
        setStarting(false)
      } catch (e) {
        if (!disposed) {
          setError(mediaError(e))
          setStarting(false)
        }
      }
    })()

    return () => {
      disposed = true
      clearInterval(timer)
      channel?.stop()
      host?.close()
      stream?.getTracks().forEach((t) => t.stop())
      void audio?.close().catch(() => undefined)
      void wake?.release().catch(() => undefined)
      detector.current = null
    }
    // sens читается через ref; перезапуск — только при смене камеры.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facing])

  const testAlert = async () => {
    setTestState('Отправляем…')
    try {
      const r = await api.request<{ delivered: number; subscribers: number; throttled: boolean }>('/v1/nanny/alert', 'POST', { kind: 'test' })
      setTestState(
        r.throttled ? 'Подождите несколько секунд и повторите.'
          : r.subscribers === 0 ? 'Ни один телефон семьи не включил уведомления. На телефоне родителя: Настройки → Напоминания.'
            : `Отправлено на ${r.delivered} из ${r.subscribers} телефонов.`,
      )
    } catch (e) {
      setTestState(e instanceof SyncError ? e.message : 'Не удалось отправить проверку.')
    }
  }

  if (error) return <p role="alert" className="card p-5 text-[15px] leading-relaxed text-[var(--warn)]">{error}</p>

  return (
    <>
      <div className="relative overflow-hidden rounded-[28px] bg-black shadow-[0_20px_60px_rgb(0_0_0/45%)]">
        <video ref={video} muted playsInline autoPlay className="aspect-[4/3] w-full object-cover" />
        <div className="absolute inset-x-3 top-3 flex items-center justify-between gap-2">
          <span className={`nanny-pill ${viewers > 0 ? 'is-live' : ''}`}>
            <span className="dot" aria-hidden="true" />
            {starting ? 'Запуск…' : viewers > 0 ? `Смотрят: ${viewers}` : 'Ждём родителя'}
          </span>
          <span className="nanny-pill">
            <MicIcon size={14} />
            <Meter level={level} label="Громкость у кроватки" />
          </span>
        </div>
      </div>

      <section className="card flex flex-col gap-4 p-5">
        <div className="flex flex-col gap-2">
          <span className="text-[15px] font-semibold">Чувствительность к плачу</span>
          <div className="seg" role="group" aria-label="Чувствительность к плачу">
            {(Object.keys(SENSITIVITY) as Sensitivity[]).map((s) => (
              <button key={s} type="button" aria-pressed={sens === s} onClick={() => setSens(s)} className="min-h-11">
                {s === 'low' ? 'Низкая' : s === 'medium' ? 'Средняя' : 'Высокая'}
              </button>
            ))}
          </div>
          <span className="text-[13px] text-[var(--muted)]">{SENSITIVITY[sens].label}. Фон комнаты (белый шум, вентилятор) учитывается сам.</span>
        </div>

        <p className="text-[14px] leading-relaxed text-[var(--muted)]">
          {lastAlert
            ? `Последняя тревога: ${time(lastAlert.at)}, уведомлено телефонов: ${lastAlert.delivered}.`
            : parents.length
              ? `На связи: ${parents.map((p) => p.owner).join(', ')}.`
              : 'Откройте видеоняню на втором телефоне и выберите «Смотреть».'}
        </p>

        <div className="grid grid-cols-2 gap-2">
          <button type="button" className="tap btn text-[15px]" onClick={() => setFacing((f) => (f === 'environment' ? 'user' : 'environment'))}>
            <CameraIcon size={18} />
            Перевернуть
          </button>
          <button type="button" className="tap btn text-[15px]" onClick={() => setDim(true)}>
            <MoonIcon size={18} />
            Затемнить
          </button>
          <button type="button" className="tap btn col-span-2 text-[15px]" onClick={() => void testAlert()}>
            Проверить тревогу
          </button>
        </div>
        {testState ? <p className="text-[14px] text-[var(--muted)]" aria-live="polite">{testState}</p> : null}
        <p className="text-[12px] leading-relaxed text-[var(--muted)]">
          Держите телефон на зарядке не ближе метра от кроватки и не кладите его в кроватку.
        </p>
      </section>

      {dim ? (
        <button type="button" className="fixed inset-0 z-[60] flex flex-col items-center justify-end gap-2 bg-black pb-16 text-[13px] text-white/40" onClick={() => setDim(false)}>
          <Meter level={level} label="Громкость у кроватки" />
          {viewers > 0 ? `смотрят: ${viewers}` : 'камера работает'} · коснитесь, чтобы включить экран
        </button>
      ) : null}
    </>
  )
}

const VIEWER_TEXT: Record<ViewerState, string> = {
  searching: 'Ищем камеру…',
  connecting: 'Соединяемся…',
  connected: 'В эфире',
  lost: 'Связь прервалась, переподключаемся…',
}

function ParentView() {
  const video = useRef<HTMLVideoElement>(null)
  const [state, setState] = useState<ViewerState>('searching')
  const [camera, setCamera] = useState<NannyPeer | null>(null)
  const [muted, setMuted] = useState(false)
  const [needsTap, setNeedsTap] = useState(false)
  const [level, setLevel] = useState(0)
  const [alert, setAlert] = useState<(AlertData & { at: number }) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const notifications = typeof Notification === 'undefined' ? 'unsupported' : Notification.permission

  useEffect(() => {
    let channel: NannyChannel | null = null
    let viewer: Viewer | null = null
    let audio: AudioContext | null = null
    let timer: ReturnType<typeof setInterval> | undefined
    let disposed = false

    const attach = (stream: MediaStream | null) => {
      clearInterval(timer)
      void audio?.close().catch(() => undefined)
      audio = null
      setLevel(0)
      const el = video.current
      if (!el) return
      el.srcObject = stream
      if (!stream) return
      el.play().then(() => setNeedsTap(false)).catch(() => setNeedsTap(true))
      if (stream.getAudioTracks().length) {
        audio = new AudioContext()
        const analyser = audio.createAnalyser()
        analyser.fftSize = 1024
        audio.createMediaStreamSource(stream).connect(analyser)
        const timeBuf = new Float32Array(analyser.fftSize)
        const freqBuf = new Float32Array(analyser.frequencyBinCount)
        let floor: number | null = null
        timer = setInterval(() => {
          const { db } = measure(analyser, timeBuf, freqBuf)
          floor = floor === null ? db : floor + (db - floor) * (db < floor ? 0.1 : 0.003)
          setLevel(Math.max(0, db - floor))
        }, 200)
      }
    }

    void (async () => {
      try {
        const config = await api.request<NannyConfig>('/v1/nanny/config', 'POST', {})
        if (disposed) return
        channel = new NannyChannel(api, 'parent', {
          onMessage: (m) => void viewer?.handle(m).catch(() => undefined),
          onPeers: (peers) => {
            setCamera(peers.find((p) => p.role === 'camera') ?? null)
            viewer?.peers(peers)
          },
          onError: () => undefined,
        })
        viewer = new Viewer(channel, config.iceServers)
        viewer.onState = setState
        viewer.onStream = attach
        viewer.onAlert = (a) => {
          setAlert({ ...a, at: Date.now() })
          if (a.kind !== 'test') {
            navigator.vibrate?.([300, 150, 300, 150, 600])
            beep()
          }
        }
        void channel.start()
      } catch (e) {
        if (!disposed) setError(mediaError(e))
      }
    })()

    return () => {
      disposed = true
      clearInterval(timer)
      channel?.stop()
      viewer?.close()
      void audio?.close().catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    if (video.current) video.current.muted = muted
  }, [muted])

  if (error) return <p role="alert" className="card p-5 text-[15px] leading-relaxed text-[var(--warn)]">{error}</p>

  return (
    <>
      {alert && alert.kind !== 'test' && Date.now() - alert.at < 5 * 60_000 ? (
        <div role="alert" className="nanny-alert flex items-center gap-3 rounded-[22px] p-4">
          <span className="text-[26px]" aria-hidden="true">👶</span>
          <div className="min-w-0 flex-1">
            <div className="font-semibold">{alert.kind === 'cry' ? 'Малыш плачет' : 'Шум у кроватки'}</div>
            <div className="text-[13px] opacity-80">{time(alert.at)} · {alert.label}</div>
          </div>
          <button type="button" className="tap btn min-h-11 px-3 text-[14px]" onClick={() => setAlert(null)}>
            Вижу
          </button>
        </div>
      ) : null}

      <div className="relative overflow-hidden rounded-[28px] bg-black shadow-[0_20px_60px_rgb(0_0_0/45%)]">
        <video ref={video} playsInline autoPlay className="aspect-[4/3] w-full object-contain" />
        {state !== 'connected' ? (
          <div className="absolute inset-0 grid place-items-center p-6 text-center text-white/80">
            <div className="flex flex-col items-center gap-3">
              <span className="nanny-radar" aria-hidden="true" />
              <p className="text-[15px]">{VIEWER_TEXT[state]}</p>
              {state === 'searching' ? (
                <p className="max-w-[300px] text-[13px] text-white/55">На телефоне у кроватки откройте видеоняню и выберите «Камера у кроватки».</p>
              ) : null}
            </div>
          </div>
        ) : null}
        <div className="absolute inset-x-3 top-3 flex items-center justify-between gap-2">
          <span className={`nanny-pill ${state === 'connected' ? 'is-live' : ''}`} aria-live="polite">
            <span className="dot" aria-hidden="true" />
            {VIEWER_TEXT[state]}
          </span>
          {state === 'connected' ? (
            <span className="nanny-pill">
              <WaveIcon size={14} />
              <Meter level={level} label="Звук у кроватки" />
            </span>
          ) : null}
        </div>
        {needsTap && state === 'connected' ? (
          <button
            type="button"
            className="absolute inset-0 grid place-items-center bg-black/40 text-[16px] font-semibold text-white"
            onClick={() => video.current?.play().then(() => setNeedsTap(false)).catch(() => undefined)}
          >
            Нажмите, чтобы включить видео и звук
          </button>
        ) : null}
      </div>

      <section className="card flex flex-col gap-3 p-5">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 text-[14px] leading-relaxed">
            {camera ? (
              <>
                Камера: <span className="font-semibold">{camera.label}</span>
                <span className="text-[var(--muted)]"> · {camera.owner}</span>
              </>
            ) : (
              <span className="text-[var(--muted)]">Камера ещё не включена</span>
            )}
          </div>
          <button type="button" className="tap btn min-h-11 px-4 text-[14px]" aria-pressed={muted} onClick={() => setMuted((m) => !m)}>
            <MicIcon size={16} />
            {muted ? 'Включить звук' : 'Без звука'}
          </button>
        </div>
        {notifications !== 'granted' ? (
          <p className="rounded-[16px] bg-[var(--track)] p-3 text-[13px] leading-relaxed text-[var(--muted)]">
            Чтобы тревога о плаче приходила при закрытом приложении, включите напоминания на этом телефоне: Настройки → Напоминания.
          </p>
        ) : (
          <p className="text-[13px] text-[var(--muted)]">Можно закрыть экран: о плаче придёт уведомление.</p>
        )}
      </section>
    </>
  )
}
