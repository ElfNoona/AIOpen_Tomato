import type { Request, Response } from 'express';
import {
  AppError,
  DietaryTypeSchema,
  ERROR_CODES,
  RESCUE_SEARCH_RADIUS_KM,
  RESCUE_STREAM_CHANNEL,
  haversineDistanceMeters,
  type DietaryType,
  type RescueStreamEvent,
} from '@tomato/shared';
import { z } from 'zod';
import { createSubscriber } from '../../config/redis';
import { logger } from '../../utils/logger';
import { listActiveRescuesSnapshot } from './rescue.service';

const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

const StreamQuerySchema = z
  .object({
    lat: z.coerce.number().finite().min(-90).max(90).optional(),
    lng: z.coerce.number().finite().min(-180).max(180).optional(),
    dietary: DietaryTypeSchema.optional(),
    token: z.string().optional(),
  })
  .refine(
    (q) =>
      (q.lat === undefined && q.lng === undefined) ||
      (q.lat !== undefined && q.lng !== undefined),
    { message: 'Both lat and lng must be provided together' },
  );

function shouldForwardStreamEvent(
  event: RescueStreamEvent,
  filters: { lat?: number; lng?: number; dietary?: DietaryType },
): boolean {
  if (event.type !== 'RESCUE_LISTED') {
    return true;
  }
  if (filters.dietary === 'VEG' && event.dietary_type !== 'VEG') {
    return false;
  }
  if (filters.dietary === 'NON_VEG' && event.dietary_type !== 'NON_VEG') {
    return false;
  }
  if (
    filters.lat !== undefined &&
    filters.lng !== undefined &&
    event.lat !== undefined &&
    event.lng !== undefined
  ) {
    const dist = haversineDistanceMeters(
      { lat: filters.lat, lng: filters.lng },
      { lat: event.lat, lng: event.lng },
    );
    if (dist > RESCUE_SEARCH_RADIUS_KM * 1000) {
      return false;
    }
  }
  return true;
}

export async function rescueStreamHandler(req: Request, res: Response): Promise<void> {
  const parsed = StreamQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Invalid rescue stream query parameters',
      parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
    );
  }

  const filters = {
    lat: parsed.data.lat,
    lng: parsed.data.lng,
    dietary: parsed.data.dietary,
  };

  const sub = createSubscriber();
  let closed = false;
  let snapshotSent = false;
  const pendingMessages: string[] = [];

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    sub.removeAllListeners('message');
    void sub
      .unsubscribe(RESCUE_STREAM_CHANNEL)
      .catch(() => {})
      .finally(() => {
        void sub.quit().catch(() => {});
      });
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
  req.socket?.on('close', cleanup);

  sub.on('message', (channel, payload) => {
    if (closed || res.writableEnded || channel !== RESCUE_STREAM_CHANNEL) return;
    try {
      const parsedEvt = JSON.parse(payload) as RescueStreamEvent;
      if (!shouldForwardStreamEvent(parsedEvt, filters)) {
        return;
      }
    } catch {
      return;
    }

    if (!snapshotSent) {
      pendingMessages.push(payload);
      return;
    }
    res.write(`data: ${payload}\n\n`);
  });

  try {
    // Subscribe BEFORE fetching snapshot so no RESCUE_LISTED events are missed
    await sub.subscribe(RESCUE_STREAM_CHANNEL);
  } catch (err) {
    logger.error({ err }, 'Failed to subscribe Redis channel for rescue SSE stream');
    cleanup();
    if (!res.writableEnded) res.end();
    return;
  }

  if (req.destroyed || res.destroyed || res.writableEnded) {
    cleanup();
    return;
  }

  const listings = await listActiveRescuesSnapshot(req.user, filters);

  if (closed || res.writableEnded) {
    cleanup();
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.status(200);
  res.flushHeaders();

  const snapshotPayload = {
    type: 'SNAPSHOT',
    listings,
    timestamp: new Date().toISOString(),
  };

  res.write(`data: ${JSON.stringify(snapshotPayload)}\n\n`);
  snapshotSent = true;
  for (const msg of pendingMessages) {
    if (!closed && !res.writableEnded) {
      res.write(`data: ${msg}\n\n`);
    }
  }
  pendingMessages.length = 0;
}

