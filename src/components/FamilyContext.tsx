import { createContext, useContext } from 'react'
import { memberIdSync } from '../lib/db.ts'
import type { SyncConflict, SyncMember } from '../lib/sync/types.ts'

/**
 * Мост между синхронизацией и экранами: имена участников для подписи автора,
 * список видимых конфликтов и подсказка «это вы».
 *
 * Имена — только из ответа сервера: UUID не выдаём за имя и не придумываем
 * «Вы» для партнёра. Когда семья не подключена, контекст пустой и подпись
 * просто не рисуется.
 */
export type FamilyValue = {
  members: SyncMember[]
  /** Собственный member id; null — семья не подключена. */
  selfId: string | null
  conflicts: SyncConflict[]
}

const EMPTY: FamilyValue = { members: [], selfId: null, conflicts: [] }

export const FamilyContext = createContext<FamilyValue>(EMPTY)

export function useFamily(): FamilyValue {
  return useContext(FamilyContext)
}

/**
 * Подпись автора записи. Известное имя участника — как есть, себя помечаем
 * «(вы)», неизвестный id — нейтральное «автор неизвестен», а не сырой UUID.
 */
export function authorLabel(byMember: string, family: FamilyValue): string | null {
  if (!byMember || !family.selfId) return null
  if (byMember === family.selfId) {
    const self = family.members.find((m) => m.id === byMember)
    return self ? `${self.name} (вы)` : 'вы'
  }
  const known = family.members.find((m) => m.id === byMember)
  if (known) return known.name
  // Локальный id устройства до первого pull не совпадает с серверным id родителя.
  // Не приписываем ни его, ни автора из старого импорта другому родителю.
  return byMember === memberIdSync() ? 'это устройство' : 'автор неизвестен'
}
