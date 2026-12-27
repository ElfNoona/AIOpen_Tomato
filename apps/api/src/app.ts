import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { checkDbHealth } from './config/db';
import { env } from './config/env';
import { checkRedisHealth } from './config/redis';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { demoRouter, paymentsRouter } from './modules/payments/payments.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { logger, redactUrlSecrets } from './utils/logger';

export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: false,
    }),
  );

  const corsOrigins =
    env.CORS_ORIGIN === '*'
      ? true
      : env.CORS_ORIGIN.split(',').map((origin) => origin.trim());
  app.use(
    cors({
      origin: corsOrigins,
      credentials: true,
    }),
  );

  app.use(
    pinoHttp({
      logger,
      autoLogging: env.NODE_ENV !== 'test',
      serializers: {
        req(req) {
          return {
            id: req.id,
            method: req.method,
            url: redactUrlSecrets(req.url),
            remoteAddress: req.remoteAddress,
            remotePort: req.remotePort,
          };
        },
      },
    }),
  );

  // Healthcheck
  app.get('/health', async (_req, res) => {
    const [dbUp, redisUp] = await Promise.all([checkDbHealth(), checkRedisHealth()]);
    const healthy = dbUp && redisUp;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      db: dbUp ? 'up' : 'down',
      redis: redisUp ? 'up' : 'down',
      worker: env.RUN_WORKER,
      eval_hooks: env.ENABLE_EVAL_HOOKS,
      timestamp: new Date().toISOString(),
    });
  });

  // Raw-body parser MUST be mounted on /api/payments/webhook BEFORE global express.json()
  app.use(
    '/api/payments/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
  );
  app.use('/api/payments', paymentsRouter);

  app.use(express.json({ limit: '1mb' }));

  app.use('/api/auth', authRouter);
  app.use('/api/eval', evalRouter);
  app.use('/api/demo', demoRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

