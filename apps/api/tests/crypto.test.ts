import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { parseSignatureHeader, WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS } from '../src/modules/payments/payments.service';
import {
  computeWebhookSignature,
  hashPassword,
  hashRequestPayload,
  signJwt,
  verifyJwt,
  verifyPassword,
  verifyWebhookSignature,
} from '../src/utils/crypto';
import { redactUrlSecrets } from '../src/utils/logger';

describe('utils/crypto & utils/logger', () => {
  it('hashRequestPayload is deterministic across key insertion orders and sensitive to values/array order', () => {
    const a = {
      restaurant_id: 'r1',
      dropoff: { lat: 12.97, lng: 77.59 },
      items: [
        { name: 'Idli', quantity: 2, meta: { spicy: false, extra: true } },
        { name: 'Vada', quantity: 1 },
      ],
    };
    const b = {
      items: [
        { meta: { extra: true, spicy: false }, quantity: 2, name: 'Idli' },
        { quantity: 1, name: 'Vada' },
      ],
      dropoff: { lng: 77.59, lat: 12.97 },
      restaurant_id: 'r1',
    };
    const differentValue = { ...a, restaurant_id: 'r2' };
    const swappedArray = { ...a, items: [a.items[1], a.items[0]] };

    expect(hashRequestPayload(a)).toBe(hashRequestPayload(b));
    expect(hashRequestPayload(a)).not.toBe(hashRequestPayload(differentValue));
    expect(hashRequestPayload(a)).not.toBe(hashRequestPayload(swappedArray));
  });

  it('verifyWebhookSignature validates valid signatures and safely rejects malformed/forged/length-mismatched hex', () => {
    const secret = 'whsec_test_secret';
    const ts = '1700000000';
    const rawBody = '{"id":"evt_1","type":"payment.succeeded"}';
    const validSig = computeWebhookSignature(secret, ts, rawBody);

    expect(verifyWebhookSignature(secret, ts, validSig, rawBody)).toBe(true);
    expect(verifyWebhookSignature('wrong_secret', ts, validSig, rawBody)).toBe(false);

    // Flip 1 hex char
    const flippedChar = validSig[0] === 'a' ? 'b' : 'a';
    const tampered = flippedChar + validSig.slice(1);
    expect(verifyWebhookSignature(secret, ts, tampered, rawBody)).toBe(false);

    // Truncated, oversized, odd-length, non-hex — must return false without throwing RangeError
    expect(verifyWebhookSignature(secret, ts, validSig.slice(0, 16), rawBody)).toBe(false);
    expect(verifyWebhookSignature(secret, ts, `${validSig}abcd`, rawBody)).toBe(false);
    expect(verifyWebhookSignature(secret, ts, validSig.slice(0, 63), rawBody)).toBe(false);
    expect(verifyWebhookSignature(secret, ts, 'zzzz'.repeat(16), rawBody)).toBe(false);
    expect(verifyWebhookSignature(secret, ts, '', rawBody)).toBe(false);
  });

  it('parseSignatureHeader parses valid headers with extra whitespace and rejects missing/malformed ones', () => {
    const parsed = parseSignatureHeader('t=1700000000, v1=abcdef012345');
    expect(parsed).toEqual({
      timestamp: '1700000000',
      timestampSeconds: 1700000000,
      v1: 'abcdef012345',
    });

    expect(() => parseSignatureHeader(undefined)).toThrow(/Missing X-Signature/);
    expect(() => parseSignatureHeader('v1=abcdef')).toThrow(/Malformed X-Signature/);
    expect(() => parseSignatureHeader('t=1700000000')).toThrow(/Malformed X-Signature/);
    expect(() => parseSignatureHeader('t=notanumber,v1=abcdef')).toThrow(/Malformed X-Signature/);
    expect(() => parseSignatureHeader('t=0,v1=abcdef')).toThrow(/Invalid X-Signature timestamp/);
  });

  it('checks replay tolerance boundaries (±300s)', () => {
    expect(WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS).toBe(300);
    const now = 1_750_000_000;
    expect(Math.abs(now - (now - 299)) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS).toBe(true);
    expect(Math.abs(now - (now + 299)) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS).toBe(true);
    expect(Math.abs(now - (now - 301)) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS).toBe(false);
    expect(Math.abs(now - (now + 301)) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS).toBe(false);
  });

  it('hashes and verifies passwords and signs/verifies/rejects JWTs', async () => {
    const hash = await hashPassword('super-secret', 4);
    expect(await verifyPassword('super-secret', hash)).toBe(true);
    expect(await verifyPassword('wrong-pass', hash)).toBe(false);

    const token = signJwt({
      sub: 'user-1',
      role: 'customer',
      email: 'u@test.com',
      name: 'User',
    });
    const decoded = verifyJwt(token);
    expect(decoded.sub).toBe('user-1');
    expect(decoded.role).toBe('customer');

    // Tampered payload
    const parts = token.split('.');
    const tampered = `${parts[0]}.${Buffer.from('{"sub":"hacker","role":"admin"}').toString('base64url')}.${parts[2]}`;
    expect(() => verifyJwt(tampered)).toThrow();

    // Wrong secret
    const wrongSecretToken = jwt.sign({ sub: 'u1', role: 'admin', email: 'a@b.c', name: 'X' }, 'different_secret');
    expect(() => verifyJwt(wrongSecretToken)).toThrow();

    // Expired token
    const expiredToken = jwt.sign(
      { sub: 'u1', role: 'customer', email: 'a@b.c', name: 'X' },
      env.JWT_SECRET,
      { expiresIn: -10 },
    );
    expect(() => verifyJwt(expiredToken)).toThrow();

    // Ensure raw HMAC helper accepts Buffer too
    const hmacBuf = computeWebhookSignature('s', 123, Buffer.from('abc'));
    expect(hmacBuf).toBe(
      crypto.createHmac('sha256', 's').update('123.abc').digest('hex'),
    );
  });

  it('redactUrlSecrets strips ?token= and &token= while preserving other query params', () => {
    expect(redactUrlSecrets('/api/orders/123/track?token=eyJhbGciOi')).toBe(
      '/api/orders/123/track?token=[REDACTED]',
    );
    expect(redactUrlSecrets('/api/orders/123/track?lat=28.6&lng=77.3&token=abc.def.ghi&foo=bar')).toBe(
      '/api/orders/123/track?lat=28.6&lng=77.3&token=[REDACTED]&foo=bar',
    );
    expect(redactUrlSecrets('/health')).toBe('/health');
    expect(redactUrlSecrets(undefined)).toBeUndefined();
  });
});

