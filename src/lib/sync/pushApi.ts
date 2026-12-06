import type { PushApi } from '../webPush.ts'
import type { FamilySyncClient } from './client.ts'

/** Единственная JWT-граница для NotificationRuntime; props не содержат credentials. */
export function createPushApi(client: FamilySyncClient): PushApi {
  return {
    get connected() { return client.getSnapshot().authorized },
    request<T>(path: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE', body?: unknown): Promise<T> {
      return client.requestAuthenticated<T>(path, method, body)
    },
  }
}
