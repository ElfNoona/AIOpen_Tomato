import { Router } from 'express';
import {
  AppError,
  ERROR_CODES,
  OfferActionParamsSchema,
  RiderLocationSchema,
  UuidParamSchema,
} from '@tomato/shared';
import { authenticate, requireRole } from '../../middleware/auth';
import { validateBody, validateParams } from '../../middleware/validate';
import { ingestRiderLocation } from './location.service';
import { acceptOffer, getPendingOffersForRider } from './offers.service';

export const ridersRouter = Router();

ridersRouter.use(authenticate);

function assertRiderOrAdmin(riderId: string, userId: string, role: string): void {
  if (role !== 'admin' && userId !== riderId) {
    throw new AppError(
      403,
      ERROR_CODES.FORBIDDEN,
      'Riders may only access or update their own rider resource',
    );
  }
}

ridersRouter.post(
  '/:id/location',
  requireRole('rider', 'admin'),
  validateParams(UuidParamSchema),
  validateBody(RiderLocationSchema),
  async (req, res) => {
    const { id } = req.validatedParams as { id: string };
    assertRiderOrAdmin(id, req.user!.id, req.user!.role);

    const result = await ingestRiderLocation(id, req.body);
    res.status(200).json(result);
  },
);

ridersRouter.get(
  '/:id/offers',
  requireRole('rider', 'admin'),
  validateParams(UuidParamSchema),
  async (req, res) => {
    const { id } = req.validatedParams as { id: string };
    assertRiderOrAdmin(id, req.user!.id, req.user!.role);

    const offers = await getPendingOffersForRider(id);
    res.status(200).json({ offers });
  },
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  requireRole('rider', 'admin'),
  validateParams(OfferActionParamsSchema),
  async (req, res) => {
    const { id, offerId } = req.validatedParams as { id: string; offerId: string };
    assertRiderOrAdmin(id, req.user!.id, req.user!.role);

    const result = await acceptOffer(id, offerId);
    res.status(200).json(result);
  },
);

