import { Queue } from 'bullmq';
import { bullConnection } from '../../config/redis';
import { env } from '../../config/env';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export const DISPATCH_JOB_NAMES = {
  DISPATCH_ORDER: 'dispatch-order',
  OFFER_TIMEOUT: 'offer-timeout',
  RESCUE_EXPIRE: 'rescue-expire',
} as const;

export interface DispatchOrderJobData {
  orderId: string;
  attempt: number;
}

export interface OfferTimeoutJobData {
  offerId: string;
  orderId: string;
  attempt: number;
}

export interface RescueExpireJobData {
  listingId: string;
  orderId: string;
}

let dispatchQueueInstance: Queue | null = null;

export function getDispatchQueue(): Queue {
  if (!dispatchQueueInstance) {
    dispatchQueueInstance = new Queue(DISPATCH_QUEUE_NAME, {
      connection: bullConnection,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 500,
        },
        removeOnComplete: { count: 1000, age: 3600 },
        removeOnFail: { count: 5000, age: 86_400 },
      },
    });
  }
  return dispatchQueueInstance;
}

/**
 * Enqueues an async dispatch job using an attempt-scoped jobId so re-offers are never
 * silently deduplicated away after a 30s timeout or capacity-full rejection.
 */
export async function enqueueOrderDispatch(
  orderId: string,
  attempt = 1,
  delayMs = 0,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    DISPATCH_JOB_NAMES.DISPATCH_ORDER,
    { orderId, attempt } satisfies DispatchOrderJobData,
    {
      jobId: `dispatch-${orderId}-${attempt}`,
      ...(delayMs > 0 ? { delay: delayMs } : {}),
    },
  );
}

/**
 * Enqueues a delayed offer-timeout job (30s default) scoped to the specific offerId.
 */
export async function enqueueOfferTimeout(
  data: OfferTimeoutJobData,
  delayMs: number = env.OFFER_TIMEOUT_MS,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(DISPATCH_JOB_NAMES.OFFER_TIMEOUT, data, {
    jobId: `offer-timeout-${data.offerId}`,
    delay: delayMs,
  });
}

export async function enqueueRescueExpire(
  data: RescueExpireJobData,
  delayMs: number = env.RESCUE_TTL_MS,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(DISPATCH_JOB_NAMES.RESCUE_EXPIRE, data, {
    jobId: `rescue-expire-${data.listingId}`,
    delay: delayMs,
  });
}

export async function closeDispatchQueue(): Promise<void> {
  if (dispatchQueueInstance) {
    await dispatchQueueInstance.close();
    dispatchQueueInstance = null;
  }
}

