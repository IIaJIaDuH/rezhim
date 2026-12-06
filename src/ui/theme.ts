/**
 * Тема интерфейса: «авто» = ночь с 22:00 до 07:00 по локальному времени.
 * Ночь меняет только CSS-переменные (html.night), компоненты о теме не знают.
 * docs/DESIGN.md §3.
 */
export type ThemeChoice = 'auto' | 'light' | 'dark'

export const NIGHT_START_HOUR = 22
export const NIGHT_END_HOUR = 7

export function isNightAt(at: Date): boolean {
  const h = at.getHours()
  return h >= NIGHT_START_HOUR || h < NIGHT_END_HOUR
}

export function resolveTheme(choice: ThemeChoice, at: Date): 'light' | 'dark' {
  if (choice === 'light') return 'light'
  if (choice === 'dark') return 'dark'
  return isNightAt(at) ? 'dark' : 'light'
}

const THEME_COLOR = { light: '#f2f5f8', dark: '#151e2b' } as const

/** Применяет тему к документу и подкрашивает статус-бар под неё. */
export function applyTheme(choice: ThemeChoice, at: Date = new Date()): 'light' | 'dark' {
  const theme = resolveTheme(choice, at)
  const root = document.documentElement
  root.classList.toggle('night', theme === 'dark')
  root.dataset.theme = theme
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = THEME_COLOR[theme]
  }
  return theme
}
