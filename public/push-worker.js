/* Обработчики Web Push для service worker «Режима».
 *
 * Workbox собирает основной SW (кэш, навигация) через generateSW и подключает
 * этот файл через `workbox.importScripts`. Здесь только два слушателя:
 * `push` — показать уведомление, `notificationclick` — открыть приложение.
 * Никакой логики плана: что и когда — решил сервер по planNotifications клиента.
 *
 * Данные приходят JSON-строкой в `event.data`. Всё недоверенное: неизвестные
 * поля игнорируем, некорректный JSON — не падаем, а молча не показываем.
 * URL для клика — только same-origin путь: никаких внешних ссылок
 * из push-полезной нагрузки. */
self.addEventListener('install', () => {
  // Активируемся сразу: новый worker не должен ждать закрытия вкладок.
  self.skipWaiting()
})

self.addEventListener('push', (event) => {
  let payload = null
  try {
    payload = event.data ? event.data.json() : null
  } catch {
    payload = null
  }
  if (!payload || typeof payload !== 'object') return

  const title = typeof payload.title === 'string' ? payload.title.slice(0, 120) : 'Режим'
  const body = typeof payload.body === 'string' ? payload.body.slice(0, 500) : ''
  // Тихие часы решает сервер на момент доставки: kind + quiet.
  const quiet = payload.quiet === true
  const tag = typeof payload.key === 'string' ? payload.key.slice(0, 96) : 'rezhim'
  // Путь внутри приложения (например экран видеоняни). Внешние адреса отсекает notificationclick.
  const url = typeof payload.url === 'string' && payload.url.startsWith('/') && !payload.url.startsWith('//') ? payload.url.slice(0, 200) : '/'
  // Тревога видеоняни: громко и с вибрацией, пока родитель не откроет.
  const alarm = tag === 'nanny-alert'

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-maskable-192.png',
      tag,
      // Тихие: без звука и вибрации — канал на устройстве настраивается сам,
      // но silent:true обязан уважать и браузер.
      silent: quiet && !alarm,
      renotify: alarm,
      requireInteraction: alarm,
      vibrate: alarm ? [300, 150, 300, 150, 600] : undefined,
      data: { url },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const raw = (event.notification.data && typeof event.notification.data === 'object' ? event.notification.data.url : '/') || '/'
  // Same-origin и корень: внешние URL из полезной нагрузки не открываем.
  let url = '/'
  try {
    const target = new URL(raw, self.location.origin)
    if (target.origin === self.location.origin) url = target.pathname + target.search
  } catch {
    url = '/'
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          client.navigate(url).catch(() => undefined)
          return client.focus()
        }
      }
      return self.clients.openWindow(url)
    }),
  )
})
