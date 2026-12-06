import { Capacitor } from '@capacitor/core'
import { LocalNotifications } from '@capacitor/local-notifications'

const MS_MIN = 60_000
const idFor = (atMin: number) => Math.round(atMin) % 2_000_000 + 1

/** Разрешение спрашиваем один раз, в момент первого планирования. */
export async function ensurePermission(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false
  const state = await LocalNotifications.checkPermissions()
  if (state.display === 'granted') return true
  const asked = await LocalNotifications.requestPermissions()
  return asked.display === 'granted'
}

/** Будильник «пора укладывать» на конец окна. На вебе тихо ничего не делает. */
export async function scheduleSettle(atMin: number, title = 'Пора укладывать'): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  if (!(await ensurePermission())) return
  const at = new Date(Date.now() + ((atMin % 1440) - new Date().getMinutes() + 1440) % 1440 * MS_MIN)
  await LocalNotifications.schedule({
    notifications: [
      {
        id: idFor(atMin),
        title,
        body: 'окно бодрствования заканчивается, это ориентир',
        schedule: { at, allowWhileIdle: true },
      },
    ],
  })
}

export async function cancelAll(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  const pending = await LocalNotifications.getPending()
  if (pending.notifications.length > 0) await LocalNotifications.cancel({ notifications: pending.notifications })
}
