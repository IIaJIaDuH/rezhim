import { Capacitor } from '@capacitor/core'
import { useEffect, useState } from 'react'
import { readAppearancePreferences } from '../lib/appearance/preferences.ts'
import type { DataState } from '../hooks/useData.ts'

export const DIARY_INTRO_MS = 3500

function launchMode() {
  if (Capacitor.getPlatform() !== 'android') return 'web'
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return 'static'
  const prefs = readAppearancePreferences()
  return prefs.animations && prefs.atmosphere !== 'static' ? 'animated' : 'static'
}

/** Обложка открывается один раз за жизнь WebView. Две страницы — рисунки,
 * не настоящие записи. Чтение IndexedDB и запуск синхронизации идут параллельно. */
export function useDiaryLaunch({ loading, snapshot, error }: Pick<DataState, 'loading' | 'snapshot' | 'error'>) {
  const [mode] = useState(launchMode)
  const animate = mode === 'animated'
  const [finished, setFinished] = useState(!animate)
  const [slow, setSlow] = useState(false)
  const waiting = mode !== 'web' && loading && !snapshot && !error

  useEffect(() => {
    if (finished) return
    if (error) { setFinished(true); return }
    const timer = window.setTimeout(() => setFinished(true), DIARY_INTRO_MS)
    return () => window.clearTimeout(timer)
  }, [finished, error])

  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setSlow(true), 10_000)
    return () => window.clearTimeout(timer)
  }, [waiting])

  if (error || (finished && !waiting)) return null
  return (
    <div id="launch" className={animate ? 'launch-animated' : ''}>
      <div className="launch-sky" aria-hidden="true">
        <div className="diary">
          <div className="diary-base">
            <div className="diary-page"><Sketch day /></div>
          </div>
          <div className="diary-leaf diary-last">
            <div className="diary-page"><Sketch /></div>
            <div className="diary-page diary-back"><Sketch /></div>
          </div>
          <div className="diary-leaf diary-first">
            <div className="diary-page"><Sketch day /></div>
            <div className="diary-page diary-back"><Sketch day /></div>
          </div>
          <div className="diary-leaf diary-cover">
            <div className="diary-page diary-binding">
              <img src="/icons/rezhim-mark.svg" alt="" />
            </div>
            <div className="diary-page diary-back"><Sketch /></div>
          </div>
        </div>
      </div>
      <div className="launch-copy">
        <strong>Режим</strong>
        <div role="status">{finished ? 'Читаем записи…' : 'Открываем дневник…'}</div>
        {slow && <button type="button" onClick={() => window.location.reload()}>Повторить загрузку</button>}
      </div>
    </div>
  )
}

function Sketch({ day = false }: { day?: boolean }) {
  return (
    <svg viewBox="0 0 100 128" fill="none">
      {day ? (
        <>
          <circle cx="50" cy="36" r="12" fill="#ffb25f" />
          <path d="M50 14v4m0 36v4M28 36h4m36 0h4M34 20l3 3m26 26 3 3M34 52l3-3m26-26 3-3" stroke="#e6994e" strokeWidth="2.5" strokeLinecap="round" />
        </>
      ) : (
        <>
          <path d="M53 20a17 17 0 1 0 13 23 16 16 0 0 1-13-23Z" fill="#778bb9" />
          <path d="M64 19q0 8 7 8-7 0-7 8 0-8-7-8 7 0 7-8Z" fill="#db9148" />
        </>
      )}
      <path d="M20 71H80M20 84H70M20 97H80M20 110H55" stroke="#a5a1a5" strokeOpacity=".43" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}
