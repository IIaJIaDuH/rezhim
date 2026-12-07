import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '@rezhim/core': fileURLToPath(new URL('../../packages/core/src', import.meta.url)) },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // SQLite-файлы создаются в temp-каталоге на каждый набор; параллельно
    // несколько процессов могут спорить за WAL, поэтому держим один поток.
    pool: 'threads',
    poolOptions: { threads: { singleThread: true } },
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
