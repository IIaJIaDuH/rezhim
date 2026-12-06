/**
 * Обёртка запуска интеграционного теста.
 *
 * two-parent.mjs подтягивает TS-исходники через динамический import().
 * Голый `node --experimental-strip-types` их не переваривает: в localAdapter.ts
 * есть parameter properties, а в db.ts — JSON-импорт без import attribute.
 * Поэтому исходник сначала собирается esbuild в один ESM-файл внутри репозитория
 * (чтобы node резолвил node_modules), затем запускается в отдельном процессе
 * и временный бандл удаляется.
 *
 * Использование: node integration/run.mjs
 */
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(repo, 'integration', '.two-parent.bundle.mjs')

await build({
  entryPoints: [join(repo, 'integration', 'two-parent.mjs')],
  outfile: out,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  external: ['fake-indexeddb', 'fake-indexeddb/auto'],
  logLevel: 'warning',
})

const child = spawn(process.execPath, [out], { cwd: repo, stdio: 'inherit' })
child.on('exit', (code, signal) => {
  rmSync(out, { force: true })
  if (signal) process.kill(process.pid, signal)
  else process.exitCode = code ?? 1
})
