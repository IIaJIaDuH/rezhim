import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { FamilySyncClient, SyncDraft } from '../lib/sync/index.ts'

/** Передавайте стабильный client, созданный вне render. DATA/backend внедряются в его constructor/configure. */
export function useFamilySync(client: FamilySyncClient) {
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot)
  useEffect(() => client.attach(), [client])
  return {
    ...state,
    create: useCallback((input: SyncDraft & { setupToken: string }) => client.create(input), [client]),
    join: useCallback((input: SyncDraft & { inviteCode: string }) => client.join(input), [client]),
    connect: useCallback(() => client.connect(), [client]),
    disconnect: useCallback(() => client.disconnect(), [client]),
    sync: useCallback(() => client.sync(true), [client]),
    inviteFamily: useCallback(() => client.invite(), [client]),
    abort: client.abort,
    saveDraft: useCallback((draft: SyncDraft) => client.saveDraft(draft), [client]),
    notifyLocalChange: client.notifyLocalChange,
  }
}
