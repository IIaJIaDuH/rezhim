import { useEffect, useState } from 'react'

/** Тикающие «сейчас»: таймеры считаются от меток записей, а не от открытия экрана. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}
