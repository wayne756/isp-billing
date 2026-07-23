import { createApp } from './app';
import { env } from './config/env';
import { logger } from './lib/logger';
import { disconnectPrisma } from './lib/prisma';
import { startSuspensionCron, stopSuspensionCron } from './jobs/suspensionCron';

function main(): void {
  const app = createApp();
  const server = app.listen(env.port, () => {
    logger.info(`ISP billing API listening on port ${env.port}`, {
      env: env.nodeEnv,
      timezone: env.billingTimezone,
    });
  });

  startSuspensionCron();

  const shutdown = (signal: string): void => {
    logger.info(`Received ${signal}, shutting down`);
    stopSuspensionCron();
    server.close(() => {
      disconnectPrisma()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
