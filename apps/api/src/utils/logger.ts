import pino from 'pino';
import { env } from '../config/env';

export function redactUrlSecrets(url: string | undefined): string | undefined {
  if (!url) return url;
  return url.replace(/([?&]token=)[^&]*/gi, '$1[REDACTED]');
}

export const logger = pino({
  level: env.NODE_ENV === 'test' && env.LOG_LEVEL === 'info' ? 'warn' : env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-signature"]',
      'password',
      'password_hash',
      'token',
    ],
    censor: '[REDACTED]',
  },
});

