import { loadConfig } from '../config.js';
import { defaultMigrationsFolder, openDb } from './index.js';

/**
 * Накатить миграции на файл из REZHIM_DB (по умолчанию ./data/rezhim.db)
 * и показать применённые. Тот же код и тот же каталог миграций, что и при
 * старте сервера: отдельного «второго способа» мигрировать нет.
 */
const cfg = loadConfig();
const db = openDb(cfg.dbPath, defaultMigrationsFolder());
const rows = db.$client.prepare('SELECT name, id FROM migrations ORDER BY id').all() as { name: string; id: string }[];
console.log(`БД: ${cfg.dbPath}`);
console.log(`Применено миграций: ${rows.length}`);
for (const r of rows) console.log(`  ${r.id} ${r.name}`);
db.$client.close();
