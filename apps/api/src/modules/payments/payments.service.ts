import crypto from 'node:crypto';
import {
  AppError,
  ERROR_CODES,
  PaymentWebhookSchema,
  type PaymentStatus,
} from '@tomato/shared';
import { query, withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { computeWebhookSignature, verifyWebhookSignature } from '../../utils/crypto';

export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

export interface ParsedSignatureHeader {
  timestamp: string;
  timestampSeconds: number;
  v1: string;
}

export interface PaymentWebhookResult {
  received: boolean;
  idempotent: boolean;
  event_id: string;
  order_id: string;
  payment_status: PaymentStatus;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, ERROR_CODES.INVALID_SIGNATURE, 'Missing X-Signature header');
  }

  let timestamp: string | undefined;
  let v1: string | undefined;

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key === 't') timestamp = value;
    if (key === 'v1') v1 = value;
  }

  if (!timestamp || !v1 || !/^\d+$/.test(timestamp)) {
    throw new AppError(401, ERROR_CODES.INVALID_SIGNATURE, 'Malformed X-Signature header');
  }

  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
    throw new AppError(401, ERROR_CODES.INVALID_SIGNATURE, 'Invalid X-Signature timestamp');
  }

  return { timestamp, timestampSeconds, v1 };
}

export async function verifyAndProcessPaymentWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<PaymentWebhookResult> {
  const { timestamp, timestampSeconds, v1 } = parseSignatureHeader(signatureHeader);

  if (Math.abs(nowSeconds - timestampSeconds) > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) {
    throw new AppError(
      401,
      ERROR_CODES.REPLAY_DETECTED,
      'Webhook timestamp is outside the allowed replay window',
    );
  }

  const signatureValid = verifyWebhookSignature(env.WEBHOOK_SECRET, timestamp, v1, rawBody);
  if (!signatureValid) {
    throw new AppError(401, ERROR_CODES.INVALID_SIGNATURE, 'Invalid webhook HMAC signature');
  }

  let decodedJson: unknown;
  try {
    decodedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Malformed webhook JSON payload');
  }

  const parsed = PaymentWebhookSchema.safeParse(decodedJson);
  if (!parsed.success) {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Webhook payload validation failed',
      parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
    );
  }

  const event = parsed.data;
  const orderId = event.data.order_id;

  return withTransaction(async (client) => {
    const orderRes = await client.query<{ id: string; payment_status: PaymentStatus }>(
      'SELECT id, payment_status FROM orders WHERE id = $1 FOR UPDATE',
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found for payment webhook');
    }

    const insertRes = await client.query<{ event_id: string }>(
      `INSERT INTO payment_events (event_id, event_type, order_id, amount, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [
        event.id,
        event.type,
        orderId,
        event.data.amount ?? null,
        JSON.stringify(event),
      ],
    );

    if (!insertRes.rowCount || insertRes.rowCount === 0) {
      const existingEvent = await client.query<{ order_id: string }>(
        'SELECT order_id FROM payment_events WHERE event_id = $1',
        [event.id],
      );
      if (existingEvent.rows[0] && existingEvent.rows[0].order_id !== orderId) {
        throw new AppError(
          409,
          ERROR_CODES.REPLAY_DETECTED,
          'Webhook event id was already used for a different order',
        );
      }
      return {
        received: true,
        idempotent: true,
        event_id: event.id,
        order_id: orderId,
        payment_status: order.payment_status,
      };
    }

    let nextPaymentStatus: PaymentStatus = order.payment_status;

    if (event.type === 'payment.succeeded') {
      await client.query(
        `UPDATE orders
         SET payment_status = 'PAID',
             paid_at = COALESCE(paid_at, NOW()),
             payment_event_id = CASE
               WHEN payment_status = 'PAID' AND payment_event_id IS NOT NULL THEN payment_event_id
               ELSE $2
             END,
             updated_at = NOW()
         WHERE id = $1`,
        [orderId, event.id],
      );
      nextPaymentStatus = 'PAID';
    } else if (event.type === 'payment.failed' && order.payment_status === 'PENDING') {
      await client.query(
        `UPDATE orders
         SET payment_status = 'FAILED',
             payment_event_id = COALESCE(payment_event_id, $2),
             updated_at = NOW()
         WHERE id = $1`,
        [orderId, event.id],
      );
      nextPaymentStatus = 'FAILED';
    }

    return {
      received: true,
      idempotent: false,
      event_id: event.id,
      order_id: orderId,
      payment_status: nextPaymentStatus,
    };
  });
}

export async function triggerDemoOrderPayment(orderId: string): Promise<PaymentWebhookResult> {
  const res = await query<{ id: string; total: string | number }>(
    'SELECT id, total FROM orders WHERE id = $1',
    [orderId],
  );
  const order = res.rows[0];
  if (!order) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
  }

  const payload = JSON.stringify({
    id: `evt_demo_${crypto.randomUUID()}`,
    type: 'payment.succeeded',
    data: {
      order_id: order.id,
      amount: Number(order.total),
    },
  });
  const rawBody = Buffer.from(payload, 'utf8');
  const t = Math.floor(Date.now() / 1000);
  const v1 = computeWebhookSignature(env.WEBHOOK_SECRET, t, rawBody);

  return verifyAndProcessPaymentWebhook(rawBody, `t=${t},v1=${v1}`, t);
}

