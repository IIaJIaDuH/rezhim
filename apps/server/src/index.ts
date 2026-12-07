import { resolve } from 'node:path';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { NullSender, type PushSender } from './push/sender.js';
import { createWebPushSender } from './push/webpush.js';
import { startPushWorker } from './push/worker.js';

/**
 * Точка входа. Ничего не «включает сама»: push поднимается только при
 * REZHIM_PUSH_ENABLED=1 и обоих VAPID-ключах, worker — при REZHIM_PUSH_WORKER=1.
 */
export function main(env: NodeJS.ProcessEnv = process.env): void {
  const config = loadConfig(env);
  // Одна семья на сервер: «сегодня», окна и план дня для ИИ-агента считаются в её поясе.
  process.env.TZ = config.familyTz;
  // Каталог миграций — рядом со скомпилированным кодом (dist/drizzle), не от cwd.
  const db = openDb(config.dbPath);

  let sender: PushSender = new NullSender();
  let senderIsReal = false;
  if (config.pushEnabled) {
    if (!config.vapidPublicKey || !config.vapidPrivateKey) {
      console.error('REZHIM_PUSH_ENABLED=1, но не заданы REZHIM_VAPID_PUBLIC_KEY и REZHIM_VAPID_PRIVATE_KEY. Push выключен.');
    } else if (!config.vapidSubject) {
      console.error('REZHIM_PUSH_ENABLED=1, но не задан REZHIM_VAPID_SUBJECT (например mailto:admin@example.com). Push выключен.');
    } else {
      sender = createWebPushSender({
        publicKey: config.vapidPublicKey,
        privateKey: config.vapidPrivateKey,
        subject: config.vapidSubject,
        policy: { allowlist: config.pushProviderAllowlist, allowPrivate: config.pushAllowPrivateEndpoints },
        timeoutMs: config.pushSendTimeoutMs,
      });
      senderIsReal = true;
    }
  }

  const app = buildApp({ config, db, sender });

  // Worker доставки — только с настоящим sender'ом: NullSender «отправил» бы всё
  // в никуда и пометил job как sent.
  if (senderIsReal && config.pushWorkerEnabled) {
    const worker = startPushWorker({
      client: db.$client,
      sender,
      intervalMs: config.pushWorkerIntervalMs,
      onError: (e) => app.log.error({ err: e }, 'push worker: ошибка прохода'),
    });
    app.addHook('onClose', async () => worker.stop());
  }

  if (!config.setupToken && config.allowLoopbackSetup) {
    app.log.warn(
      'REZHIM_SETUP_TOKEN не задан: первичная настройка разрешена только с 127.0.0.1 и не через прокси. Для доступа извне задайте токен.',
    );
  }
  if (config.pushAllowPrivateEndpoints) {
    app.log.warn('REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS=1: проверка приватных адресов push-endpoint отключена. Только для разработки!');
  }
  if (!config.publicUrl) {
    app.log.warn('REZHIM_PUBLIC_URL не задан: подключение ИИ-агентов по OAuth (MCP) выключено.');
  }
  if (config.allowedOrigins.length === 0) {
    app.log.warn('REZHIM_ALLOWED_ORIGINS пуст: браузерные запросы будут отклонены. Укажите адрес PWA.');
  }

  app
    .listen({ host: config.host, port: config.port })
    .then((addr) => app.log.info(`Сервер синхронизации «Режима» слушает ${addr}`))
    .catch((err: unknown) => {
      app.log.error({ err }, 'не удалось запустить сервер');
      process.exitCode = 1;
    });
}

if (process.argv[1] && import.meta.url === `file://${resolve(process.argv[1])}`) {
  main();
}
