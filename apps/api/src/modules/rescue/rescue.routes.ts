import { Router } from 'express';
import {
  ClaimRescueSchema,
  NearbyRescueQuerySchema,
  TriggerRescueSchema,
  UuidParamSchema,
  type NearbyRescueQueryInput,
} from '@tomato/shared';
import { authenticate, optionalAuth, requireRole } from '../../middleware/auth';
import { validateBody, validateParams, validateQuery } from '../../middleware/validate';
import {
  claimRescueListing,
  listNearbyRescues,
  triggerFoodRescue,
} from './rescue.service';
import { rescueStreamHandler } from './rescue.stream';

export const orderRescueRouter = Router();

orderRescueRouter.post(
  '/:id/rescue',
  authenticate,
  requireRole('customer', 'rider', 'admin'),
  validateParams(UuidParamSchema),
  validateBody(TriggerRescueSchema),
  async (req, res) => {
    const { id } = req.validatedParams as { id: string };
    const listing = await triggerFoodRescue(id, req.user!);
    res.status(201).json(listing);
  },
);

export const rescueRouter = Router();

rescueRouter.get('/stream', optionalAuth, rescueStreamHandler);

rescueRouter.get(
  '/nearby',
  authenticate,
  requireRole('customer', 'admin'),
  validateQuery(NearbyRescueQuerySchema),
  async (req, res) => {
    const queryInput = req.validatedQuery as NearbyRescueQueryInput;
    const listings = await listNearbyRescues(req.user!, queryInput);
    res.status(200).json({ listings });
  },
);

rescueRouter.post(
  '/:id/claim',
  authenticate,
  requireRole('customer', 'admin'),
  validateParams(UuidParamSchema),
  validateBody(ClaimRescueSchema),
  async (req, res) => {
    const { id } = req.validatedParams as { id: string };
    const claimed = await claimRescueListing(id, req.user!, req.body);
    res.status(200).json(claimed);
  },
);

