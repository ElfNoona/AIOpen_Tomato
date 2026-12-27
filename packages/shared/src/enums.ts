export const USER_ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'REFUNDED', 'FAILED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED'] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export const DIETARY_TYPES = ['VEG', 'NON_VEG'] as const;
export type DietaryType = (typeof DIETARY_TYPES)[number];

export const RESCUE_STATUSES = ['RESCUABLE', 'CLAIMED', 'EXPIRED'] as const;
export type RescueStatus = (typeof RESCUE_STATUSES)[number];

export const RESCUE_OUTCOMES = ['CLAIMED', 'EXPIRED_WRITEOFF'] as const;
export type RescueOutcome = (typeof RESCUE_OUTCOMES)[number];

export const DELAY_CLASSIFICATIONS = [
  'NO_DELAY',
  'PAYMENT_PENDING',
  'WAITING_FOR_RIDER',
  'KITCHEN_PREP_DELAY',
  'TRAFFIC_OR_DISTANCE',
  'CANCELLED',
] as const;
export type DelayClassification = (typeof DELAY_CLASSIFICATIONS)[number];

/**
 * Pure M2 legal state transition graph.
 * Strictly isolated from Food Rescue or payment concerns.
 */
export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const DISPATCH_OFFER_TTL_SECONDS = 30;
export const RIDER_ALIVE_TTL_SECONDS = 60;
export const DEFAULT_RIDER_CAPACITY = 2;
export const DEFAULT_RIDER_SPEED_KMH = 24;

export const RESCUE_DEFAULT_TTL_SECONDS = 600;
export const RESCUE_EXCLUSION_BUFFER_METERS = 250;
export const RESCUE_SEARCH_RADIUS_KM = 3;

export const PERISHABLE_KEYWORDS = [
  'ice cream',
  'gelato',
  'kulfi',
  'shake',
  'milkshake',
  'smoothie',
  'cold coffee',
  'slush',
  'frozen',
  'sundae',
] as const;

