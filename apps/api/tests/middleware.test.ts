import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '@tomato/shared';
import { errorHandler, notFoundHandler } from '../src/middleware/errorHandler';
import { createRateLimiter } from '../src/middleware/rateLimit';
import { validateBody, validateQuery } from '../src/middleware/validate';

describe('Express 5 middleware (validate, errorHandler, rateLimit)', () => {
  it('validateBody handles req.body === undefined cleanly with 400 VALIDATION_ERROR', async () => {
    const app = express();
    app.post(
      '/test-body',
      validateBody(z.object({ name: z.string().min(1) })),
      (req, res) => res.json({ ok: true, body: req.body }),
    );
    app.use(errorHandler);

    const res = await request(app).post('/test-body');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('validateQuery does not mutate Express 5 read-only req.query and sets req.validatedQuery', async () => {
    const app = express();
    app.get(
      '/test-query',
      validateQuery(z.object({ lat: z.coerce.number(), dietary: z.enum(['VEG', 'NON_VEG']).optional() })),
      (req, res) => {
        res.json({
          rawLatType: typeof req.query.lat,
          validated: req.validatedQuery,
        });
      },
    );
    app.use(errorHandler);

    const ok = await request(app).get('/test-query?lat=12.97&dietary=VEG');
    expect(ok.status).toBe(200);
    expect(ok.body.rawLatType).toBe('string');
    expect(ok.body.validated).toEqual({ lat: 12.97, dietary: 'VEG' });

    const bad = await request(app).get('/test-query?lat=notanumber');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('errorHandler maps AppError, ZodError, SyntaxError, Postgres codes, and unknown errors uniformly', async () => {
    const app = express();
    app.use(express.json());
    app.get('/app-err', () => {
      throw new AppError(422, ERROR_CODES.ITEM_NOT_RESCUABLE, 'Meltable item', { item: 'Gelato' });
    });
    app.get('/zod-err', () => {
      z.object({ count: z.number() }).parse({ count: 'bad' });
    });
    app.get('/pg-23505', () => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    app.get('/pg-23514', () => {
      throw Object.assign(new Error('cap'), { code: '23514', constraint: 'chk_rider_capacity' });
    });
    app.get('/pg-22p02', () => {
      throw Object.assign(new Error('uuid'), { code: '22P02' });
    });
    app.get('/unknown', () => {
      throw new Error('secret-db-connection-string-leak');
    });
    app.post('/json', (req, res) => res.json(req.body));
    app.use(notFoundHandler);
    app.use(errorHandler);

    const r1 = await request(app).get('/app-err');
    expect(r1.status).toBe(422);
    expect(r1.body).toEqual({
      error: { code: 'ITEM_NOT_RESCUABLE', message: 'Meltable item', details: { item: 'Gelato' } },
    });

    const r2 = await request(app).get('/zod-err');
    expect(r2.status).toBe(400);
    expect(r2.body.error.code).toBe('VALIDATION_ERROR');

    const r3 = await request(app).get('/pg-23505');
    expect(r3.status).toBe(409);
    expect(r3.body.error.code).toBe('CONFLICT');

    const r4 = await request(app).get('/pg-23514');
    expect(r4.status).toBe(409);
    expect(r4.body.error.code).toBe('CAPACITY_EXCEEDED');

    const r5 = await request(app).get('/pg-22p02');
    expect(r5.status).toBe(400);
    expect(r5.body.error.code).toBe('VALIDATION_ERROR');

    const r6 = await request(app).get('/unknown');
    expect(r6.status).toBe(500);
    expect(r6.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(r6.body)).not.toContain('secret-db-connection-string-leak');

    const r7 = await request(app)
      .post('/json')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(r7.status).toBe(400);
    expect(r7.body.error.code).toBe('VALIDATION_ERROR');

    const r8 = await request(app).get('/does-not-exist');
    expect(r8.status).toBe(404);
    expect(r8.body.error.code).toBe('NOT_FOUND');
  });

  it('rateLimit bypasses /health, /api/eval/*, /api/payments/webhook and isolates auth buckets by email:ip', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const app = express();
      app.use(express.json());

      const limiter = createRateLimiter({
        windowMs: 60_000,
        maxRequests: 2,
        keyPrefix: 'test-rl',
        keyGenerator: (req) => {
          const email =
            req.body && typeof (req.body as { email?: unknown }).email === 'string'
              ? (req.body as { email: string }).email.toLowerCase().trim()
              : '';
          return email ? `${email}:${req.ip ?? 'ip'}` : (req.ip ?? 'ip');
        },
      });

      app.use(limiter);
      app.get('/health', (_req, res) => res.json({ ok: true }));
      app.post('/api/eval/actors', (_req, res) => res.json({ ok: true }));
      app.post('/api/payments/webhook', (_req, res) => res.json({ ok: true }));
      app.post('/api/auth/login', (_req, res) => res.json({ ok: true }));
      app.use(errorHandler);

      // Bypassed paths never hit maxRequests: 2
      for (let i = 0; i < 6; i += 1) {
        expect((await request(app).get('/health')).status).toBe(200);
        expect((await request(app).post('/api/eval/actors').send({})).status).toBe(200);
        expect((await request(app).post('/api/payments/webhook').send({})).status).toBe(200);
      }

      // Same email throttles after 2 requests
      expect((await request(app).post('/api/auth/login').send({ email: 'a@x.com' })).status).toBe(200);
      expect((await request(app).post('/api/auth/login').send({ email: 'a@x.com' })).status).toBe(200);
      const throttled = await request(app).post('/api/auth/login').send({ email: 'a@x.com' });
      expect(throttled.status).toBe(429);
      expect(throttled.body.error.code).toBe('RATE_LIMITED');

      // Different email from the exact same IP is unaffected
      expect((await request(app).post('/api/auth/login').send({ email: 'b@x.com' })).status).toBe(200);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});

