import {
  PERISHABLE_KEYWORDS,
  RESCUE_GEO_KEY,
  RESCUE_SEARCH_RADIUS_KM,
  type Coordinates,
  type OrderItemInput,
} from '@tomato/shared';
import { redis } from '../../config/redis';

export async function addRescueToGeo(
  listingId: string,
  coords: Coordinates,
): Promise<void> {
  await redis.geoadd(RESCUE_GEO_KEY, coords.lng, coords.lat, listingId);
}

export async function removeRescueFromGeo(listingId: string): Promise<void> {
  await redis.zrem(RESCUE_GEO_KEY, listingId);
}

export async function findNearbyRescueIds(
  coords: Coordinates,
  radiusKm: number = RESCUE_SEARCH_RADIUS_KM,
): Promise<Array<{ id: string; distanceMeters: number }>> {
  const raw = (await redis.geosearch(
    RESCUE_GEO_KEY,
    'FROMLONLAT',
    coords.lng,
    coords.lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
  )) as Array<[string, string]>;

  return raw.map(([id, distKm]) => ({
    id,
    distanceMeters: Math.round(Number(distKm) * 1000),
  }));
}

/**
 * Returns the first perishable item label if any item is marked perishable
 * or matches a meltable/frozen keyword.
 */
export function findPerishableItem(items: OrderItemInput[]): string | null {
  for (const item of items) {
    const label = String(item.name ?? item.title ?? item.category ?? 'item');
    if (item.perishable === true) {
      return label;
    }
    const haystack = `${item.name ?? ''} ${item.title ?? ''} ${item.category ?? ''}`.toLowerCase();
    for (const kw of PERISHABLE_KEYWORDS) {
      if (haystack.includes(kw)) {
        return label;
      }
    }
  }
  return null;
}

export function computeRescuePriceBounds(originalPrice: number): {
  baseRescuePrice: number;
  minRescuePrice: number;
} {
  // Starts at 45% off (55% of original) and decays down to 70% off (30% of original)
  const baseRescuePrice = Math.round(originalPrice * 0.55 * 100) / 100;
  const minRescuePrice = Math.round(originalPrice * 0.3 * 100) / 100;
  return { baseRescuePrice, minRescuePrice };
}

export function computeCurrentRescuePrice(params: {
  originalPrice: number;
  baseRescuePrice: number;
  minRescuePrice: number;
  createdAtMs: number;
  expiresAtMs: number;
  nowMs?: number;
}): { currentPrice: number; discountPercent: number } {
  const now = params.nowMs ?? Date.now();
  const totalWindow = Math.max(1, params.expiresAtMs - params.createdAtMs);
  const elapsed = Math.max(0, Math.min(totalWindow, now - params.createdAtMs));
  const progress = elapsed / totalWindow;

  const rawPrice =
    params.baseRescuePrice -
    (params.baseRescuePrice - params.minRescuePrice) * progress;
  const currentPrice = Math.max(
    params.minRescuePrice,
    Math.round(rawPrice * 100) / 100,
  );

  const discountPercent =
    params.originalPrice > 0
      ? Math.round(((params.originalPrice - currentPrice) / params.originalPrice) * 100)
      : 0;

  return { currentPrice, discountPercent };
}

export function computeRescueSettlement(
  originalPrice: number,
  claimedPrice: number,
): {
  original_customer_refund: number;
  restaurant_bonus: number;
  rider_full_trip_payout: number;
} {
  return {
    original_customer_refund: Math.round(originalPrice * 0.5 * 100) / 100,
    restaurant_bonus: Math.round(claimedPrice * 0.2 * 100) / 100,
    rider_full_trip_payout: Math.round(Math.max(40, claimedPrice * 0.45) * 100) / 100,
  };
}

