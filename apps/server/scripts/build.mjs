// Сборка сервера в один ESM-файл dist/index.js.
// Зависимости из node_modules остаются внешними (better-sqlite3 — нативный модуль),
// а общее ядро packages/core (алиас @rezhim/core) встраивается в бандл.
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
rmSync(`${root}/dist`, { recursive: true, force: true });

await build({
  entryPoints: [`${root}/src/index.ts`],
  outfile: `${root}/dist/index.js`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  alias: { '@rezhim/core': fileURLToPath(new URL('../../../packages/core/src', import.meta.url)) },
  sourcemap: true,
  legalComments: 'none',
  logLevel: 'info',
});

cpSync(`${root}/drizzle`, `${root}/dist/drizzle`, { recursive: true, filter: (s) => !s.endsWith('.ts') });
