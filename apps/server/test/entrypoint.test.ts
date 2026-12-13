import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isEntryScript } from '../src/entrypoint.js';

describe('запуск сервера через current', () => {
  it('использует import.meta.main и не запускает сервер при импорте', () => {
    const filename = import.meta.filename;
    expect(isEntryScript({ filename, main: true }, undefined)).toBe(true);
    expect(isEntryScript({ filename, main: false }, filename)).toBe(false);
  });

  it('без import.meta.main сопоставляет абсолютный путь через симлинк с файлом релиза', () => {
    const root = mkdtempSync(join(tmpdir(), 'rezhim-entry-'));
    try {
      const release = join(root, 'релиз 1');
      const current = join(root, 'current');
      const relative = join('apps', 'server', 'dist', 'index.js');
      mkdirSync(join(release, 'apps', 'server', 'dist'), { recursive: true });
      writeFileSync(join(release, relative), '');
      symlinkSync(release, current, 'junction');
      const filename = realpathSync(join(release, relative));
      expect(isEntryScript({ filename }, join(current, relative))).toBe(true);
      expect(isEntryScript({ filename }, filename)).toBe(true);
      expect(isEntryScript({ filename }, import.meta.filename)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('не падает при отсутствующем или удалённом argv[1]', () => {
    const meta = { filename: import.meta.filename };
    expect(isEntryScript(meta, undefined)).toBe(false);
    expect(isEntryScript(meta, meta.filename + '.missing')).toBe(false);
  });
});
