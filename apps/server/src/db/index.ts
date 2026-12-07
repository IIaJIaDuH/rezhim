import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { schema } from './schema.js';

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

/**
 * Каталог миграций. В собранном сервере — `dist/drizzle` рядом с бандлом (не зависит
 * от cwd); при запуске из исходников (tsx, src/db) — `drizzle` в корне apps/server.
 */
export function defaultMigrationsFolder(): string {
  const here = import.meta.dirname;
  const candidates = [resolve(here, 'drizzle'), resolve(here, '..', 'drizzle'), resolve(here, '..', '..', 'drizzle'), resolve(process.cwd(), 'drizzle')];
  return candidates.find((dir) => existsSync(resolve(dir, 'meta', '_journal.json'))) ?? candidates[candidates.length - 1]!;
}

/**
 * Открыть SQLite и накатить persisted-миграции.
 *
 * Каталог миграций — `defaultMigrationsFolder()`; `migrationsFolder` вынесен
 * параметром, чтобы тесты могли указать свою копию.
 */
export function openDb(dbPath: string, migrationsFolder = defaultMigrationsFolder()): Db {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file::memory:')) {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const client = new Database(dbPath);
  client.pragma('journal_mode = WAL');
  client.pragma('foreign_keys = ON');
  client.pragma('busy_timeout = 5000');

  const db = drizzle(client, { schema }) as Db;
  migrate(db, { migrationsFolder });
  return db;
}

/** Монотонный серверный счётчик seq (общий для change_log и conflict). */
export function nextSeq(db: Db | { run: unknown }): number {
  const d = db as Db;
  const info = d.$client
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
    .run('seq', '0');
  void info;
  const row = d.$client
    .prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq' RETURNING CAST(value AS INTEGER) AS v")
    .get() as { v: number } | undefined;
  if (!row) throw new Error('Не удалось выдать серверный seq');
  return row.v;
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.$client.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.$client
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}
