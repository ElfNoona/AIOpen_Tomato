import type {
  DietaryType,
  OrderStatus,
  RescueOutcome,
  RescueStatus,
} from './enums';
import type { Coordinates } from './geo';

export const RIDER_GEO_KEY = 'riders:geo';
export const RESCUE_GEO_KEY = 'rescue:geo';
export const RESCUE_STREAM_CHANNEL = 'rescue:stream';

export function riderAliveKey(riderId: string): string {
  return `rider:alive:${riderId}`;
}

export function riderOrdersKey(riderId: string): string {
  return `rider:orders:${riderId}`;
}

export function riderRescueKey(riderId: string): string {
  return `rider:rescue:${riderId}`;
}

export function orderTrackChannel(orderId: string): string {
  return `order:track:${orderId}`;
}

export type OrderTrackEventType =
  | 'SNAPSHOT'
  | 'STATUS_CHANGED'
  | 'RIDER_LOCATION'
  | 'RIDER_ASSIGNED'
  | 'ORDER_CANCELLED'
  | 'RESCUE_TRIGGERED'
  | 'RESCUE_CLAIMED'
  | 'RESCUE_EXPIRED';

export interface OrderTrackEvent {
  type: OrderTrackEventType;
  order_id: string;
  status: OrderStatus;
  rider_id?: string | null;
  rider_location?: (Coordinates & { heading?: number; speed_kmh?: number }) | null;
  dropoff?: Coordinates | null;
  eta_seconds?: number | null;
  eta_minutes?: number | null;
  distance_meters?: number | null;
  rescue?: {
    listing_id: string;
    status: RescueStatus;
    outcome?: RescueOutcome | null;
  } | null;
  timestamp: string;
}

export type RescueStreamEventType =
  | 'SNAPSHOT'
  | 'RESCUE_LISTED'
  | 'RESCUE_CLAIMED'
  | 'RESCUE_EXPIRED';

export interface RescueStreamEvent {
  type: RescueStreamEventType;
  listing_id: string;
  order_id: string;
  status: RescueStatus;
  restaurant_name?: string;
  dietary_type?: DietaryType;
  items_summary?: string;
  original_price?: number;
  current_price?: number;
  discount_percent?: number;
  lat?: number;
  lng?: number;
  expires_at?: string;
  timestamp: string;
}

