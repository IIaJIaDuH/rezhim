import { realpathSync } from 'node:fs';

/** systemd передаёт путь через current, а Node разрешает симлинки у самого модуля. */
export function isEntryScript(meta: { filename: string; main?: boolean }, entry: string | undefined): boolean {
  if (typeof meta.main === 'boolean') return meta.main;
  // Node 22.13–22.17 и 24.0–24.1 ещё не предоставляют import.meta.main.
  if (!entry) return false;
  try {
    return realpathSync(entry) === meta.filename;
  } catch {
    // При импорте из stdin, запуска тестов или удаления файла argv[1] может не существовать.
    return false;
  }
}
