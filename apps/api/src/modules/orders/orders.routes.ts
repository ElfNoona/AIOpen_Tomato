import { Router } from 'express';
import {
  AppError,
  CreateOrderSchema,
  ERROR_CODES,
  OrderStatusSchema,
  UpdateOrderStatusSchema,
  UuidParamSchema,
} from '@tomato/shared';
import { authenticate, requireRole } from '../../middleware/auth';
import { validateBody, validateParams } from '../../middleware/validate';
import {
  createOrder,
  getOrderById,
  listOrdersForUser,
  updateOrderStatus,
} from './orders.service';

export const ordersRouter = Router();

ordersRouter.use(authenticate);

ordersRouter.get('/', async (req, res) => {
  const rawStatus = req.query.status;
  let statusFilter;
  if (typeof rawStatus === 'string' && rawStatus.length > 0) {
    const parsed = OrderStatusSchema.safeParse(rawStatus);
    if (!parsed.success) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid status filter');
    }
    statusFilter = parsed.data;
  }

  const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
  const limit = Number.isFinite(limitRaw) ? limitRaw : 100;
  const orders = await listOrdersForUser(req.user!, statusFilter, limit);
  res.status(200).json({ orders });
});

ordersRouter.post(
  '/',
  requireRole('customer', 'admin'),
  validateBody(CreateOrderSchema),
  async (req, res) => {
    const idempotencyKey = req.header('Idempotency-Key')?.trim();
    if (!idempotencyKey) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Idempotency-Key header is required',
      );
    }

    const result = await createOrder(req.user!, idempotencyKey, req.body);
    res.status(result.status).json(result.body);
  },
);

ordersRouter.get('/:id', validateParams(UuidParamSchema), async (req, res) => {
  const { id } = req.validatedParams as { id: string };
  const order = await getOrderById(id, req.user!);
  res.status(200).json(order);
});

ordersRouter.post(
  '/:id/status',
  validateParams(UuidParamSchema),
  validateBody(UpdateOrderStatusSchema),
  async (req, res) => {
    const { id } = req.validatedParams as { id: string };
    const updated = await updateOrderStatus(id, req.user!, req.body);
    res.status(200).json(updated);
  },
);

