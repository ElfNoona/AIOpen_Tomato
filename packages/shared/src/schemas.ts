import { z } from 'zod';
import {
  DELAY_CLASSIFICATIONS,
  DIETARY_TYPES,
  OFFER_STATUSES,
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  RESCUE_STATUSES,
  USER_ROLES,
} from './enums';

export const UserRoleSchema = z.enum(USER_ROLES);
export const OrderStatusSchema = z.enum(ORDER_STATUSES);
export const PaymentStatusSchema = z.enum(PAYMENT_STATUSES);
export const OfferStatusSchema = z.enum(OFFER_STATUSES);
export const DietaryTypeSchema = z.enum(DIETARY_TYPES);
export const RescueStatusSchema = z.enum(RESCUE_STATUSES);
export const DelayClassificationSchema = z.enum(DELAY_CLASSIFICATIONS);

export const CoordinatesSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export const RegisterSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: UserRoleSchema,
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

export const LoginSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(128),
});

export const OrderItemSchema = z
  .object({
    id: z.string().min(1).optional(),
    item_id: z.string().min(1).optional(),
    name: z.string().min(1).max(200).optional(),
    title: z.string().min(1).max(200).optional(),
    quantity: z.number().int().positive().max(100).optional(),
    qty: z.number().int().positive().max(100).optional(),
    price: z.number().finite().nonnegative().optional(),
    unit_price: z.number().finite().nonnegative().optional(),
    perishable: z.boolean().optional(),
    category: z.string().max(100).optional(),
  })
  .passthrough()
  .refine((item) => Boolean(item.name || item.title || item.id || item.item_id), {
    message: 'Each item must include a name, title, id, or item_id',
  });

export const CreateOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(OrderItemSchema).min(1).max(100),
  total: z.number().finite().nonnegative().optional(),
  dropoff: CoordinatesSchema,
  dietary_type: DietaryTypeSchema.default('VEG'),
});

export const UpdateOrderStatusSchema = z.object({
  status: OrderStatusSchema,
  reason: z.string().max(500).optional(),
});

export const RiderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).optional(),
  speed_kmh: z.number().finite().min(0).max(200).optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
});

export const PaymentWebhookSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z
    .object({
      order_id: z.string().uuid(),
      amount: z.number().finite().nonnegative().optional(),
    })
    .passthrough(),
});

export const EvalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(200),
  customers: z.number().int().min(0).max(500),
  near: CoordinatesSchema,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export const SupportAskSchema = z
  .object({
    order_id: z.string().uuid().optional(),
    question: z.string().min(1).max(2000).optional(),
    message: z.string().min(1).max(2000).optional(),
  })
  .refine((data) => Boolean(data.question?.trim() || data.message?.trim()), {
    message: 'question is required',
    path: ['question'],
  });

export const TriggerRescueSchema = z
  .object({
    reason: z.string().max(300).optional(),
  })
  .optional();

export const NearbyRescueQuerySchema = z.object({
  lat: z.coerce.number().finite().min(-90).max(90),
  lng: z.coerce.number().finite().min(-180).max(180),
  dietary: DietaryTypeSchema.optional(),
  radius_km: z.coerce.number().finite().positive().max(25).optional(),
});

export const ClaimRescueSchema = z.object({
  dropoff: CoordinatesSchema,
});

export const UuidParamSchema = z.object({
  id: z.string().uuid(),
});

export const OfferActionParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export type CoordinatesInput = z.infer<typeof CoordinatesSchema>;
export type RegisterInput = z.infer<typeof RegisterSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
export type OrderItemInput = z.infer<typeof OrderItemSchema>;
export type CreateOrderInput = z.infer<typeof CreateOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof UpdateOrderStatusSchema>;
export type RiderLocationInput = z.infer<typeof RiderLocationSchema>;
export type PaymentWebhookInput = z.infer<typeof PaymentWebhookSchema>;
export type EvalActorsInput = z.infer<typeof EvalActorsSchema>;
export type SupportAskInput = z.infer<typeof SupportAskSchema>;
export type TriggerRescueInput = z.infer<typeof TriggerRescueSchema>;
export type NearbyRescueQueryInput = z.infer<typeof NearbyRescueQuerySchema>;
export type ClaimRescueInput = z.infer<typeof ClaimRescueSchema>;

