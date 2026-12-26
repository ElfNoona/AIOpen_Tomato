import { Router } from 'express';
import { AppError, ERROR_CODES, UuidParamSchema } from '@tomato/shared';
import { env } from '../../config/env';
import { validateParams } from '../../middleware/validate';
import {
  triggerDemoOrderPayment,
  verifyAndProcessPaymentWebhook,
} from './payments.service';

export const paymentsRouter = Router();

paymentsRouter.post('/webhook', async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body)
    ? req.body
    : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');

  if (rawBody.length === 0) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Empty webhook request body');
  }

  const signatureHeader = req.header('X-Signature');
  const result = await verifyAndProcessPaymentWebhook(rawBody, signatureHeader);
  res.status(200).json(result);
});

export const demoRouter = Router();

demoRouter.use((_req, _res, next) => {
  if (!env.ENABLE_EVAL_HOOKS) {
    throw new AppError(403, ERROR_CODES.EVAL_DISABLED, 'Demo payment helper is disabled');
  }
  next();
});

demoRouter.post('/orders/:id/pay', validateParams(UuidParamSchema), async (req, res) => {
  const { id } = req.validatedParams as { id: string };
  const result = await triggerDemoOrderPayment(id);
  res.status(200).json(result);
});

