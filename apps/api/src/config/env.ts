import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Load workspace root .env if present (never overrides existing process.env)
dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });
dotenv.config();

const booleanString = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((val) => {
      if (val === undefined) return defaultValue;
      if (typeof val === 'boolean') return val;
      return val.toLowerCase() === 'true' || val === '1';
    });

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  CORS_ORIGIN: z.string().default('*'),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://tomato:tomato@localhost:5432/tomato'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  JWT_SECRET: z
    .string()
    .min(8)
    .default('dev_jwt_secret_change_in_production_min_32_chars'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  ENABLE_EVAL_HOOKS: booleanString(false),
  RUN_WORKER: booleanString(true),
  OFFER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  RESCUE_TTL_MS: z.coerce.number().int().positive().default(300_000),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

