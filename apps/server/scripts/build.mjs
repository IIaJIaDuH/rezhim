// Сборка сервера в ESM-бандлы dist/index.js и dist/db/migrate-cli.js.
// Зависимости из node_modules остаются внешними (better-sqlite3 — нативный модуль),
// а общее ядро packages/core (алиас @rezhim/core) встраивается в бандл.
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
rmSync(`${root}/dist`, { recursive: true, force: true });

// dist/index.js — сервер; dist/db/migrate-cli.js — отдельный мигратор для оператора
// (deploy/README.md: «только compiled node dist/db/migrate-cli.js»).
await build({
  entryPoints: { index: `${root}/src/index.ts`, 'db/migrate-cli': `${root}/src/db/migrate-cli.ts` },
  outdir: `${root}/dist`,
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
