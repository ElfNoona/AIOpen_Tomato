import type { Server } from 'node:http';
import { createApp } from './app';
import { closeDb } from './config/db';
import { env } from './config/env';
import { closeRedisConnections } from './config/redis';
import { runMigrations } from './db/migrate';
import { ensureDemoAdmin } from './modules/auth/auth.service';
import { closeDispatchQueue, enqueueOrderDispatch } from './modules/dispatch/dispatch.queue';
import { closeDispatchWorker, startDispatchWorker } from './modules/dispatch/dispatch.worker';
import { registerOrderReadyHook } from './modules/orders/orders.service';
import { reconcileRiderRedisState } from './modules/riders/location.service';
import { logger } from './utils/logger';

async function bootstrap(): Promise<void> {
  await runMigrations();
  await ensureDemoAdmin();
  await reconcileRiderRedisState();

  registerOrderReadyHook(async (orderId) => {
    await enqueueOrderDispatch(orderId, 1);
  });

  if (env.RUN_WORKER) {
    startDispatchWorker();
    logger.info('In-process BullMQ dispatch worker started');
  }

  const app = createApp();
  const server: Server = app.listen(env.PORT, '0.0.0.0', () => {
    logger.info(
      {
        port: env.PORT,
        env: env.NODE_ENV,
        runWorker: env.RUN_WORKER,
        evalHooks: env.ENABLE_EVAL_HOOKS,
      },
      'Tomato Live API listening',
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down Tomato Live API');

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await Promise.allSettled([closeDispatchWorker(), closeDispatchQueue()]);
    await Promise.allSettled([closeRedisConnections(), closeDb()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error({ err }, 'Fatal error during API bootstrap');
  process.exit(1);
});
