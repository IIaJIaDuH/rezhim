import { loadConfig } from '../config.js';
import { defaultMigrationsFolder, openDb } from './index.js';

/**
 * Накатить миграции на файл из REZHIM_DB (по умолчанию ./data/rezhim.db)
 * и показать применённые. Тот же код и тот же каталог миграций, что и при
 * старте сервера: отдельного «второго способа» мигрировать нет.
 */
const cfg = loadConfig();
const db = openDb(cfg.dbPath, defaultMigrationsFolder());
// Журнал drizzle: хеш SQL и момент создания миграции (folderMillis из meta/_journal.json).
const rows = db.$client.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at').all() as { hash: string; created_at: number }[];
console.log(`БД: ${cfg.dbPath}`);
console.log(`Применено миграций: ${rows.length}`);
for (const r of rows) console.log(`  ${new Date(Number(r.created_at)).toISOString()} ${r.hash.slice(0, 12)}`);
db.$client.close();
