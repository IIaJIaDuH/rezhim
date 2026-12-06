import type Database from 'better-sqlite3';
import { claimDueJobs, markFailed, markSent } from './service.js';
import type { PushSender } from './sender.js';

export type WorkerOptions = {
  client: Database.Database;
  sender: PushSender;
  intervalMs: number;
  /** Один проход: сколько job'ов забрать. */
  batchSize?: number;
  /** Для тестов. */
  now?: () => number;
  onError?: (err: unknown) => void;
};

/**
 * Один проход worker'а: забрать созревшие job'ы и доставить их.
 * Возвращает число обработанных задач. Реальной сети в тестах нет — sender подменяется.
 */
export async function runPushPass(opts: WorkerOptions): Promise<number> {
  const now = opts.now ?? (() => Date.now());
  const jobs = claimDueJobs(opts.client, now(), opts.batchSize ?? 20);
  if (jobs.length === 0) return 0;

  let handled = 0;

  for (const job of jobs) {
    const subs = opts.client
      .prepare(
        `SELECT id, endpoint, p256dh, auth, flags FROM push_sub
         WHERE device_id = ? AND family_id = ? AND revoked_at IS NULL`,
      )
      .all(job.deviceId, job.familyId) as { id: string; endpoint: string; p256dh: string; auth: string; flags: string }[];

    if (subs.length === 0) {
      opts.client.prepare("UPDATE push_job SET status = 'cancelled', last_error = 'no_subscription' WHERE id = ?").run(job.id);
      handled++;
      continue;
    }

    const relevant = subs.filter((s) => {
      try {
        const flags = JSON.parse(s.flags || '{}') as Record<string, boolean>;
        return flags[job.kind] !== false;
      } catch {
        return true;
      }
    });

    if (relevant.length === 0) {
      opts.client.prepare("UPDATE push_job SET status = 'cancelled', last_error = 'flag_off' WHERE id = ?").run(job.id);
      handled++;
      continue;
    }

    let failures = 0;
    let unsubscribe = false;

    for (const sub of relevant) {
      const res = await opts.sender.send({
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth },
        title: job.title,
        body: job.body,
        ttlSec: Math.max(60, Math.round((job.dueAt + 6 * 3_600_000 - now()) / 1000)),
        topic: `rezhim-${job.kind}`,
      });
      if (!res.ok) {
        failures++;
        unsubscribe = unsubscribe || res.unsubscribe;
        opts.client.prepare('UPDATE push_sub SET fail_count = fail_count + 1, last_error = ? WHERE id = ?').run(res.error.slice(0, 300), sub.id);
      } else {
        opts.client.prepare('UPDATE push_sub SET last_sent_at = ? WHERE id = ?').run(now(), sub.id);
      }
    }

    if (unsubscribe) {
      for (const sub of relevant) {
        opts.client.prepare('UPDATE push_sub SET revoked_at = ? WHERE id = ?').run(now(), sub.id);
      }
    }

    if (failures === 0) markSent(opts.client, job.id, now());
    else markFailed(opts.client, job.id, now(), `delivery_failed:${failures}/${relevant.length}`);

    handled++;
  }

  return handled;
}

/**
 * Периодический worker. Запускается только явно (REZHIM_PUSH_WORKER=1) —
 * тесты и обычный запуск сервера его не поднимают.
 */
export function startPushWorker(opts: WorkerOptions): { stop: () => void } {
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    void runPushPass(opts)
      .catch((e) => opts.onError?.(e))
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(tick, opts.intervalMs);
  // Не удерживаем процесс от завершения из-за worker'а.
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
