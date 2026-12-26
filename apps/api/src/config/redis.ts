import IORedis from 'ioredis';
import { env } from './env';
import { logger } from '../utils/logger';

/**
 * Fast-fail Redis client for synchronous API hot paths (GEOADD, PIPELINE, GET/SET, PUBLISH).
 */
export const redis = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: 2,
  enableReadyCheck: true,
});

/**
 * Dedicated BullMQ 6 connection (must have maxRetriesPerRequest: null).
 */
export const bullConnection = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

redis.on('error', (err) => {
  logger.error({ err }, 'Redis client error');
});

bullConnection.on('error', (err) => {
  logger.error({ err }, 'BullMQ Redis connection error');
});

/**
 * Creates a dedicated Pub/Sub subscriber connection for SSE streams.
 */
export function createSubscriber(): IORedis {
  const sub = redis.duplicate({
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
  sub.on('error', (err) => {
    logger.error({ err }, 'Redis Pub/Sub subscriber error');
  });
  return sub;
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const pong = await redis.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
}

export async function closeRedisConnections(): Promise<void> {
  await Promise.allSettled([redis.quit(), bullConnection.quit()]);
}

