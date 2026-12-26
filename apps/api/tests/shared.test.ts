import { describe, expect, it } from 'vitest';
import {
  ALLOWED_ORDER_TRANSITIONS,
  AppError,
  ClaimRescueSchema,
  CreateOrderSchema,
  ERROR_CODES,
  EvalActorsSchema,
  LoginSchema,
  NearbyRescueQuerySchema,
  ORDER_STATUSES,
  PaymentWebhookSchema,
  RESCUE_GEO_KEY,
  RESCUE_STREAM_CHANNEL,
  RIDER_GEO_KEY,
  RegisterSchema,
  RiderLocationSchema,
  SupportAskSchema,
  UpdateOrderStatusSchema,
  estimateEtaMinutes,
  estimateEtaSeconds,
  formatApiError,
  haversineDistanceKm,
  haversineDistanceMeters,
  offsetCoordinates,
  orderTrackChannel,
  riderAliveKey,
  riderOrdersKey,
  riderRescueKey,
} from '@tomato/shared';

describe('@tomato/shared — geo helpers', () => {
  const blrCenter = { lat: 12.9716, lng: 77.5946 };

  it('computes zero distance and zero ETA for identical coordinates', () => {
    expect(haversineDistanceMeters(blrCenter, blrCenter)).toBe(0);
    expect(haversineDistanceKm(blrCenter, blrCenter)).toBe(0);
    expect(estimateEtaSeconds(blrCenter, blrCenter)).toBe(0);
    expect(estimateEtaMinutes(blrCenter, blrCenter)).toBe(0);
  });

  it('computes accurate Haversine distance (~1 km and ~5.18 km) and ETA at 24 km/h', () => {
    const oneKmNorth = offsetCoordinates(blrCenter, 1000, 0);
    const distMeters = haversineDistanceMeters(blrCenter, oneKmNorth);
    expect(distMeters).toBeGreaterThan(995);
    expect(distMeters).toBeLessThan(1005);
    expect(haversineDistanceKm(blrCenter, oneKmNorth)).toBeCloseTo(1.0, 2);

    // At 24 km/h (= 400 m/min = 6.6667 m/s), 1 km takes 150 seconds = 3 minutes ceil
    expect(estimateEtaSeconds(blrCenter, oneKmNorth)).toBe(150);
    expect(estimateEtaMinutes(blrCenter, oneKmNorth)).toBe(3);

    // Known city pair (~5.18 km)
    const koramangala = { lat: 12.9352, lng: 77.6245 };
    expect(haversineDistanceKm(blrCenter, koramangala)).toBeCloseTo(5.18, 1);

    // Antipodal sanity check (~20,015 km)
    const antipodal = haversineDistanceKm({ lat: 0, lng: 0 }, { lat: 0, lng: 180 });
    expect(antipodal).toBeGreaterThan(20_000);
    expect(antipodal).toBeLessThan(20_050);
  });

  it('rounds up sub-minute positive distances to 1 minute ETA and stays within bounds on offsetCoordinates', () => {
    const nearby = offsetCoordinates(blrCenter, 100, 90);
    expect(estimateEtaSeconds(blrCenter, nearby)).toBe(15);
    expect(estimateEtaMinutes(blrCenter, nearby)).toBe(1);

    for (const bearing of [0, 45, 90, 135, 180, 270, 359]) {
      const p = offsetCoordinates(blrCenter, 1500, bearing);
      expect(p.lat).toBeGreaterThanOrEqual(-90);
      expect(p.lat).toBeLessThanOrEqual(90);
      expect(p.lng).toBeGreaterThanOrEqual(-180);
      expect(p.lng).toBeLessThanOrEqual(180);
      expect(haversineDistanceMeters(blrCenter, p)).toBeCloseTo(1500, -1);
    }
  });
});

describe('@tomato/shared — enums, errors, events', () => {
  it('defines transitions for every OrderStatus and excludes illegal terminal/reverse exits', () => {
    for (const status of ORDER_STATUSES) {
      expect(ALLOWED_ORDER_TRANSITIONS[status]).toBeDefined();
    }
    expect(ALLOWED_ORDER_TRANSITIONS.PICKED_UP).not.toContain('CANCELLED');
    expect(ALLOWED_ORDER_TRANSITIONS.DELIVERED).toEqual([]);
    expect(ALLOWED_ORDER_TRANSITIONS.CANCELLED).toEqual([]);
  });

  it('formats uniform API errors and preserves AppError fields', () => {
    const envWithDetails = formatApiError(ERROR_CODES.VALIDATION_ERROR, 'Bad input', [
      { path: 'lat', message: 'Invalid' },
    ]);
    expect(envWithDetails).toEqual({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Bad input',
        details: [{ path: 'lat', message: 'Invalid' }],
      },
    });

    const envNoDetails = formatApiError(ERROR_CODES.NOT_FOUND, 'Missing');
    expect(envNoDetails).toEqual({
      error: { code: 'NOT_FOUND', message: 'Missing' },
    });
    expect('details' in envNoDetails.error).toBe(false);

    const appErr = new AppError(402, ERROR_CODES.PAYMENT_REQUIRED, 'Pay first', {
      order_id: 'abc',
    });
    expect(appErr.statusCode).toBe(402);
    expect(appErr.code).toBe('PAYMENT_REQUIRED');
    expect(appErr.toJSON()).toEqual({
      error: {
        code: 'PAYMENT_REQUIRED',
        message: 'Pay first',
        details: { order_id: 'abc' },
      },
    });
  });

  it('builds exact namespaced Redis keys and Pub/Sub channels', () => {
    expect(RIDER_GEO_KEY).toBe('riders:geo');
    expect(RESCUE_GEO_KEY).toBe('rescue:geo');
    expect(RESCUE_STREAM_CHANNEL).toBe('rescue:stream');
    expect(riderAliveKey('r-1')).toBe('rider:alive:r-1');
    expect(riderOrdersKey('r-1')).toBe('rider:orders:r-1');
    expect(riderRescueKey('r-1')).toBe('rider:rescue:r-1');
    expect(orderTrackChannel('o-1')).toBe('order:track:o-1');
  });
});

describe('@tomato/shared — Zod v4 schemas', () => {
  const validUuid = '11111111-1111-4111-8111-111111111111';

  it('validates auth schemas', () => {
    expect(
      RegisterSchema.safeParse({
        email: 'user@example.com',
        password: 'password123',
        name: 'Arijit',
        role: 'customer',
      }).success,
    ).toBe(true);

    expect(
      RegisterSchema.safeParse({
        email: 'not-an-email',
        password: '123',
        name: '',
        role: 'superuser',
      }).success,
    ).toBe(false);

    expect(LoginSchema.safeParse({ email: 'a@b.com', password: 'secret' }).success).toBe(true);
    expect(LoginSchema.safeParse({ email: 'bad', password: '' }).success).toBe(false);
  });

  it('validates order creation and status update schemas', () => {
    expect(
      CreateOrderSchema.safeParse({
        restaurant_id: validUuid,
        items: [{ name: 'Dosa', quantity: 2, price: 80 }],
        dropoff: { lat: 12.97, lng: 77.59 },
      }).success,
    ).toBe(true);

    // Invalid empty items, negative total, negative qty, out-of-range coords
    expect(
      CreateOrderSchema.safeParse({
        restaurant_id: validUuid,
        items: [],
        total: 100,
        dropoff: { lat: 12.97, lng: 77.59 },
      }).success,
    ).toBe(false);

    expect(
      CreateOrderSchema.safeParse({
        restaurant_id: validUuid,
        items: [{ name: 'Dosa', quantity: -1 }],
        total: -10,
        dropoff: { lat: 95, lng: 185 },
      }).success,
    ).toBe(false);

    expect(UpdateOrderStatusSchema.safeParse({ status: 'ACCEPTED' }).success).toBe(true);
    expect(UpdateOrderStatusSchema.safeParse({ status: 'SHIPPED' }).success).toBe(false);
  });

  it('validates rider location, eval actors, webhook, support, and Food Rescue schemas', () => {
    expect(RiderLocationSchema.safeParse({ lat: 12.97, lng: 77.59 }).success).toBe(true);
    expect(RiderLocationSchema.safeParse({ lat: -91, lng: 77.59 }).success).toBe(false);
    expect(RiderLocationSchema.safeParse({ lat: 12.97, lng: 181 }).success).toBe(false);

    expect(
      EvalActorsSchema.safeParse({
        riders: 10,
        restaurants: 5,
        customers: 10,
        near: { lat: 12.97, lng: 77.59 },
      }).success,
    ).toBe(true);
    expect(
      EvalActorsSchema.safeParse({
        riders: -1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.97, lng: 77.59 },
        rider_capacity: 0,
      }).success,
    ).toBe(false);

    expect(
      PaymentWebhookSchema.safeParse({
        id: 'evt_1',
        type: 'payment.succeeded',
        data: { order_id: validUuid, amount: 250 },
      }).success,
    ).toBe(true);
    expect(
      PaymentWebhookSchema.safeParse({
        id: '',
        type: 'payment.succeeded',
        data: { order_id: 'not-a-uuid' },
      }).success,
    ).toBe(false);

    expect(SupportAskSchema.safeParse({ question: 'Where is my food?' }).success).toBe(true);
    expect(SupportAskSchema.safeParse({ question: '   ' }).success).toBe(false);

    expect(NearbyRescueQuerySchema.safeParse({ lat: '12.97', lng: '77.59', dietary: 'VEG' }).success).toBe(true);
    expect(NearbyRescueQuerySchema.safeParse({ lat: '12.97', lng: '200' }).success).toBe(false);

    expect(ClaimRescueSchema.safeParse({ dropoff: { lat: 12.97, lng: 77.59 } }).success).toBe(true);
    expect(ClaimRescueSchema.safeParse({ dropoff: { lat: 100, lng: 77.59 } }).success).toBe(false);
  });
});

