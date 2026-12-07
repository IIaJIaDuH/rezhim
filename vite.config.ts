import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import { fileURLToPath } from 'node:url'

/** PWA «Режим»: оффлайн по построению. Service worker (Workbox) предзагружает
 *  HTML, JS, CSS и иконки, navigation fallback — на index.html, поэтому
 *  перезагрузка без сети работает.
 *
 *  Web Push: слушатели `push`/`notificationclick` лежат в `public/push-worker.js`
 *  и подключаются к сгенерированному SW через `workbox.importScripts` — так
 *  Workbox продолжает собирать кэш и автообновление (generateSW), а push-код
 *  остаётся читаемым и тестируемым отдельно. Оффлайн-кэш не трогаем; API
 *  маршрутов в кэше нет (`navigateFallbackDenylist`). Разрешения и подписку
 *  SW не запрашивает — это делает только явное действие родителя в приложении. */
export default defineConfig({
  // Общая чистая логика клиента и сервера: движок окон, нормы, возраст, модель, статистика.
  resolve: { alias: { '@rezhim/core': fileURLToPath(new URL('./packages/core/src', import.meta.url)) } },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/icon-48.png', 'icons/apple-touch-icon.png'],
      manifest: {
        name: 'Режим — сон малыша',
        short_name: 'Режим',
        description: 'Окна бодрствования, план дня и журнал сна малыша. Работает оффлайн, данные на устройстве.',
        lang: 'ru',
        dir: 'ltr',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#fbf7f1',
        theme_color: '#fbf7f1',
        categories: ['health', 'lifestyle'],
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Навигация всегда отдаёт предзагрученный shell: приложение открывается
        // в самолётном режиме.
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/v1\//],
        globPatterns: ['**/*.{js,css,html,png,svg,ico,webmanifest}'],
        cleanupOutdatedCaches: true,
        // Push-слушатели — отдельный файл в public/, импортируется готовым SW.
        importScripts: ['/push-worker.js'],
        // Кэшируем только свое; внешних ресурсов у приложения нет.
        // push-worker.js не должен попадать в precache: его импортирует SW.
        globIgnores: ['**/push-worker.js'],
        runtimeCaching: [
          {
            urlPattern: ({ request }) => request.destination === 'image',
            handler: 'CacheFirst',
            options: {
              cacheName: 'rezhim-images',
              expiration: { maxEntries: 32, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'packages/core/src/**/*.test.ts'],
  },
})
