import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yaml';
import { checkDbHealth } from './config/db';
import { env } from './config/env';
import { checkRedisHealth } from './config/redis';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { opsRouter } from './modules/ops/ops.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { demoRouter, paymentsRouter } from './modules/payments/payments.routes';
import { orderRescueRouter, rescueRouter } from './modules/rescue/rescue.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { supportRouter } from './modules/support/support.routes';
import { trackingRouter } from './modules/tracking/tracking.routes';
import { logger, redactUrlSecrets } from './utils/logger';

function loadOpenApiSpec(): Record<string, unknown> {
  const candidates = [
    path.join(__dirname, 'docs', 'openapi.yaml'),
    path.resolve(process.cwd(), 'src', 'docs', 'openapi.yaml'),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return YAML.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    }
  }
  return { openapi: '3.0.3', info: { title: 'Tomato Live API', version: '1.0.0' }, paths: {} };
}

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
      : env.CORS_ORIGIN.split(',')
          .map((origin) => origin.trim().replace(/\/+$/, ''))
          .filter(Boolean);
  app.use(
    cors({
      origin: corsOrigins,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Signature'],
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

  const openApiSpec = loadOpenApiSpec();
  app.get('/docs/openapi.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use(
    '/docs',
    (_req: Request, res: Response, next: NextFunction) => {
      res.removeHeader('Content-Security-Policy');
      next();
    },
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: 'Tomato Live API Docs',
    }),
  );

  app.use('/api/auth', authRouter);
  app.use('/api/eval', evalRouter);
  app.use('/api/ops', opsRouter);
  app.use('/api/demo', demoRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', orderRescueRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/rescue', rescueRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

