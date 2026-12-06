import { createFamilySyncClient } from './client.ts'

/**
 * Один клиент на приложение: parится к очереди, ключам и подпискам, поэтому
 * создаётся вне render. Адаптер и транспорт внедряются в App до первого sync.
 */
export const syncClient = createFamilySyncClient()
