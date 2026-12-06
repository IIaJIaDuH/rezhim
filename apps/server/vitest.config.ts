import { defineConfig } from 'vitest/config';

export default defineConfig({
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
