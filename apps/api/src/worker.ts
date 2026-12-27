import { closeDb } from './config/db';
import { env } from './config/env';
import { closeRedisConnections } from './config/redis';
import { runMigrations } from './db/migrate';
import { closeDispatchQueue } from './modules/dispatch/dispatch.queue';
import { closeDispatchWorker, startDispatchWorker } from './modules/dispatch/dispatch.worker';
import { reconcileRiderRedisState } from './modules/riders/location.service';
import { logger } from './utils/logger';

async function bootstrapWorker(): Promise<void> {
  await runMigrations();
  await reconcileRiderRedisState();
  startDispatchWorker();

  logger.info(
    { env: env.NODE_ENV, concurrency: 10 },
    'Standalone Tomato Live dispatch worker running',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down standalone dispatch worker');
    await Promise.allSettled([closeDispatchWorker(), closeDispatchQueue()]);
    await Promise.allSettled([closeRedisConnections(), closeDb()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrapWorker().catch((err) => {
  logger.error({ err }, 'Fatal error in standalone dispatch worker');
  process.exit(1);
});

