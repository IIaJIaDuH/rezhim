import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Modal } from '../../components/Modal.tsx'
import { AppCard } from '../../components/ui/Surface.tsx'

const MAX_SESSION_MS = 120_000
const primary = 'tap primary rounded-2xl px-4 py-2 !text-[16px]'
const secondary = 'tap tile rounded-2xl px-4 py-2 text-[15px] font-medium'
const help = 'text-[14px] leading-relaxed text-[var(--muted)]'

type Phase = 'idle' | 'request' | 'live' | 'still' | 'error'

function cameraError(error: unknown): string {
  switch (error instanceof DOMException ? error.name : '') {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Доступ к камере закрыт. Проверьте разрешения сайта или приложения в настройках устройства.'
    case 'NotFoundError':
      return 'Камера не найдена. Попробуйте открыть «Режим» на телефоне с камерой.'
    case 'NotReadableError':
      return 'Не удалось включить камеру. Проверьте, не занята ли она другим приложением.'
    default:
      return 'Не удалось показать изображение. Попробуйте ещё раз.'
  }
}

function stopTracks(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop())
}

/** No permission request on mount. No media leaves these two DOM elements. */
function CameraDialog({ onClose }: { onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const epoch = useRef(0)
  const timeout = useRef<number | undefined>(undefined)
  const [phase, setPhase] = useState<Phase>('idle')
  const [message, setMessage] = useState('')
  const [zoom, setZoom] = useState(false)

  // getUserMedia cannot be cancelled while the permission prompt is open.
  // Invalidate the request synchronously; stop any stream arriving late.
  const release = useCallback((keepFrame = false) => {
    epoch.current++
    window.clearTimeout(timeout.current)
    stopTracks(stream.current)
    stream.current = null
    if (video.current) video.current.srcObject = null
    if (!keepFrame && canvas.current) {
      canvas.current.width = 0
      canvas.current.height = 0
    }
  }, [])

  const close = useCallback(() => {
    release()
    onClose()
  }, [onClose, release])

  useLayoutEffect(() => {
    const hidden = () => { if (document.hidden) close() }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', close)
    document.addEventListener('pause', close)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', close)
      document.removeEventListener('pause', close)
      release()
    }
  }, [close, release])

  function fail(reason: string) {
    release()
    setMessage(reason)
    setPhase('error')
  }

  async function start() {
    release()
    setZoom(false)
    if (document.hidden) return close()
    if (!window.isSecureContext) return fail('Для доступа к камере откройте приложение по HTTPS.')
    if (!navigator.mediaDevices?.getUserMedia) return fail('Этот браузер не поддерживает доступ к камере.')
    const id = epoch.current
    setPhase('request')
    timeout.current = window.setTimeout(close, MAX_SESSION_MS)
    try {
      const input = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
      })
      const player = video.current
      if (id !== epoch.current || !player || document.hidden) {
        stopTracks(input)
        return
      }
      stream.current = input
      const tracks = input.getTracks()
      if (!tracks.length || tracks.some((t) => t.kind !== 'video' || t.readyState !== 'live')) {
        return fail('Нет изображения с камеры. Попробуйте ещё раз.')
      }
      for (const track of tracks) {
        track.addEventListener('ended', () => {
          if (id === epoch.current) fail('Камера отключилась. Включите её снова, когда будете готовы.')
        }, { once: true })
      }
      player.srcObject = input
      await player.play()
      if (id === epoch.current) setPhase('live')
    } catch (error) {
      if (id === epoch.current) fail(cameraError(error))
    }
  }

  function capture() {
    const player = video.current
    const frame = canvas.current
    if (document.hidden) return close()
    if (!stream.current || !player || !frame || !player.videoWidth || !player.videoHeight || player.readyState < 2) {
      return fail('Нет кадра с камеры. Попробуйте ещё раз.')
    }
    try {
      const scale = Math.min(1, 1600 / Math.max(player.videoWidth, player.videoHeight))
      frame.width = Math.round(player.videoWidth * scale)
      frame.height = Math.round(player.videoHeight * scale)
      const ctx = frame.getContext('2d')
      if (!ctx) return fail('Не удалось сделать стоп-кадр на этом устройстве.')
      ctx.drawImage(player, 0, 0, frame.width, frame.height)
      release(true)
      timeout.current = window.setTimeout(close, MAX_SESSION_MS)
      setPhase('still')
    } catch {
      fail('Не удалось сделать стоп-кадр. Попробуйте ещё раз.')
    }
  }

  return (
    <Modal title="Лупа" onClose={close}>
      <p className={help} role="status">
        {phase === 'idle' && 'В центре кадра разместите этикетку или шкалу бутылочки. После съёмки можно увеличить изображение.'}
        {phase === 'request' && 'Ждём доступа к камере и первого кадра…'}
        {phase === 'live' && 'Камера включена. Наведите её на нужную деталь.'}
        {phase === 'still' && 'Камера выключена. Стоп-кадр исчезнет при закрытии или через 2 минуты.'}
        {phase === 'error' && message}
      </p>
      <div className={phase === 'request' || phase === 'live' || phase === 'still'
        ? 'flex h-[min(42dvh,340px)] items-center justify-center overflow-hidden rounded-2xl bg-black'
        : 'hidden'}>
        <video
          ref={video}
          aria-label="Изображение с камеры"
          className={phase === 'live' || phase === 'request' ? 'h-full w-full object-contain' : 'hidden'}
          playsInline muted disablePictureInPicture disableRemotePlayback
          onError={() => { if (stream.current) fail('Камера недоступна. Попробуйте ещё раз.') }}
        />
        <canvas
          ref={canvas}
          role="img" aria-label="Временный стоп-кадр"
          className={phase === 'still' ? 'max-h-full max-w-full object-contain' : 'hidden'}
          style={{ transform: zoom ? 'scale(2)' : 'none' }}
        />
      </div>
      {phase === 'still' ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className={secondary} aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
              {zoom ? 'Весь кадр' : 'Увеличить ×2'}
            </button>
            <button type="button" className={secondary} onClick={() => void start()}>Переснять</button>
          </div>
          <button type="button" className={primary} onClick={close}>Убрать кадр</button>
        </>
      ) : phase === 'request' || phase === 'live' ? (
        <div className="flex flex-wrap gap-2">
          {phase === 'live' && <button type="button" className={primary + ' grow'} onClick={capture}>Стоп-кадр</button>}
          <button type="button" className={secondary + ' grow'} onClick={close}>
            {phase === 'live' ? 'Выключить' : 'Отменить'}
          </button>
        </div>
      ) : (
        <button type="button" className={primary} onClick={() => void start()}>Включить камеру</button>
      )}
      <p className="text-[13px] text-[var(--muted)]">
        Без звука, записи и отправки. При сворачивании или через 2 минуты лупа закроется.
      </p>
    </Modal>
  )
}

export function CameraCard() {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  return (
    <AppCard className="flex flex-col gap-3">
      <h2 className="eyebrow">Камера · Лупа</h2>
      <p className={help}>Увеличьте мелкий текст или деления на бутылочке. Приложение не сохраняет кадры и не передаёт их в ИИ.</p>
      <button type="button" className={secondary} aria-haspopup="dialog" onClick={() => setOpen(true)}>Открыть лупу</button>
      {open && <CameraDialog onClose={close} />}
    </AppCard>
  )
}
