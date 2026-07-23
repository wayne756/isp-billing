import cron, { ScheduledTask } from 'node-cron';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { runSuspensionSweep } from '../services/billing';

let task: ScheduledTask | null = null;

// Schedules the daily suspension sweep (default 06:00 Asia/Manila).
export function startSuspensionCron(): void {
  if (!env.enableCron) {
    logger.info('Suspension cron disabled (ENABLE_CRON=false)');
    return;
  }
  if (task) {
    logger.warn('Suspension cron already started');
    return;
  }

  task = cron.schedule(
    env.suspensionCron,
    () => {
      logger.info('Running scheduled suspension sweep');
      runSuspensionSweep().catch((err) => {
        logger.error('Scheduled suspension sweep failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
    { timezone: env.billingTimezone },
  );

  logger.info('Suspension cron scheduled', {
    cron: env.suspensionCron,
    timezone: env.billingTimezone,
  });
}

export function stopSuspensionCron(): void {
  if (task) {
    task.stop();
    task = null;
  }
}
