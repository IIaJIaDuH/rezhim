import { beforeEach, describe, expect, it, vi } from 'vitest'
import { saveExportFile } from './exportFile.ts'

const api = vi.hoisted(() => ({
  platform: vi.fn(), available: vi.fn(), save: vi.fn(), download: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: api.platform, isPluginAvailable: api.available },
  registerPlugin: (name: string) => {
    if (name !== 'JournalExport') throw new Error('Wrong plugin')
    return { save: api.save }
  },
}))
vi.mock('../ui/format.ts', () => ({ downloadText: api.download }))

describe('Перенос журнала', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    api.platform.mockReturnValue('android')
    api.available.mockReturnValue(true)
  })
  it.each(['json', 'csv'] as const)('передаёт %s без изменений и ждёт подтверждения Android', async kind => {
    api.save.mockResolvedValue({ saved: true })
    expect(await saveExportFile(kind, '2026-12-10', 'Тест\n🍼')).toBe('saved')
    expect(api.save).toHaveBeenCalledWith({ name: `rezhim-2026-12-10.${kind}`, text: 'Тест\n🍼' })
    expect(api.download).not.toHaveBeenCalled()
  })
  it('отличает отказ, ошибку записи и потерянное подтверждение, не повторяет загрузку', async () => {
    const save = () => saveExportFile('json', '2026-12-10', '{}')
    api.save.mockResolvedValueOnce({ saved: false }).mockRejectedValueOnce(new Error('Нет места')).mockResolvedValueOnce({})
    expect(await save()).toBe('cancelled')
    await expect(save()).rejects.toThrow('Нет места')
    await expect(save()).rejects.toThrow('подтвердить')
    expect(api.download).not.toHaveBeenCalled()
  })
  it('не выдаёт отсутствие Android-плагина за успешное сохранение', async () => {
    api.available.mockReturnValue(false)
    await expect(saveExportFile('csv', '2026-12-10', 'День')).rejects.toThrow('Обновите')
    expect(api.save).not.toHaveBeenCalled()
    expect(api.download).not.toHaveBeenCalled()
  })
  it.each([['json', 'application/json'], ['csv', 'text/csv']] as const)('браузер: запускает загрузку %s', async (kind, mime) => {
    api.platform.mockReturnValue('web')
    expect(await saveExportFile(kind, '2026-12-10', 'Тест')).toBe('download')
    expect(api.download).toHaveBeenCalledWith(`rezhim-2026-12-10.${kind}`, 'Тест', mime)
    expect(api.save).not.toHaveBeenCalled()
  })
})
