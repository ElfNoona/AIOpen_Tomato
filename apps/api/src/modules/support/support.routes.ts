import { Router } from 'express';
import { SupportAskSchema } from '@tomato/shared';
import { authenticate, requireRole } from '../../middleware/auth';
import { createRateLimiter } from '../../middleware/rateLimit';
import { validateBody } from '../../middleware/validate';
import { askOrderSupport } from './support.service';

export const supportRouter = Router();

const supportRateLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  keyPrefix: 'support',
});

supportRouter.post(
  '/ask',
  authenticate,
  requireRole('customer', 'admin'),
  supportRateLimiter,
  validateBody(SupportAskSchema),
  async (req, res) => {
    const result = await askOrderSupport(req.user!, req.body);
    res.status(200).json(result);
  },
);

