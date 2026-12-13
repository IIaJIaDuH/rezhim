import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'ru.zoz.rezhim',
  appName: 'Режим',
  webDir: 'dist',
  android: {
    allowMixedContent: false,
    // Native bridge logs otherwise contain exported journal text in debug builds.
    loggingBehavior: 'none',
  },
  plugins: {
    // Значения читает нативный код @capacitor/local-notifications.
    LocalNotifications: {
      // Свой силуэт в res/drawable: без него плагин берёт системную
      // ic_dialog_info, и в шторке у всех уведомлений чужая иконка.
      smallIcon: 'ic_stat_rezhim',
      // Акцент интерфейса (#54789A) — им Android подкрашивает силуэт.
      iconColor: '#54789A',
    },
  },
}

export default config
