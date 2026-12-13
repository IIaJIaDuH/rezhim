import { Capacitor, registerPlugin } from '@capacitor/core'
import { downloadText } from '../ui/format.ts'

type Format = 'json' | 'csv'
type Result = 'saved' | 'cancelled' | 'download'
const journalExport = registerPlugin<{
  save(input: { name: string; text: string }): Promise<{ saved: boolean }>
}>('JournalExport')

/** A WebView cannot rely on an anchor with a blob: URL. Never claim a browser write completed. */
export async function saveExportFile(kind: Format, stamp: string, text: string): Promise<Result> {
  const name = `rezhim-${stamp}.${kind}`
  if (Capacitor.getPlatform() === 'android') {
    if (!Capacitor.isPluginAvailable('JournalExport')) throw new Error('Обновите приложение для сохранения файлов.')
    const result = await journalExport.save({ name, text })
    if (result?.saved === true) return 'saved'
    if (result?.saved === false) return 'cancelled'
    throw new Error('Не удалось подтвердить сохранение файла.')
  }
  downloadText(name, text, kind === 'json' ? 'application/json' : 'text/csv')
  return 'download'
}
