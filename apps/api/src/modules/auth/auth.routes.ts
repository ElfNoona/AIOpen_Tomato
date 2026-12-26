import { Router } from 'express';
import { LoginSchema, RegisterSchema } from '@tomato/shared';
import { authenticate } from '../../middleware/auth';
import { createRateLimiter } from '../../middleware/rateLimit';
import { validateBody } from '../../middleware/validate';
import { getUserProfile, loginUser, registerUser } from './auth.service';

export const authRouter = Router();

const authRateLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  keyPrefix: 'auth',
  keyGenerator: (req) => {
    const email =
      req.body && typeof req.body === 'object' && typeof (req.body as { email?: unknown }).email === 'string'
        ? (req.body as { email: string }).email.toLowerCase().trim()
        : '';
    return email ? `${email}:${req.ip ?? 'unknown'}` : (req.ip ?? 'unknown');
  },
});

authRouter.post('/register', authRateLimiter, validateBody(RegisterSchema), async (req, res) => {
  const result = await registerUser(req.body);
  res.status(201).json(result);
});

authRouter.post('/login', authRateLimiter, validateBody(LoginSchema), async (req, res) => {
  const result = await loginUser(req.body);
  res.status(200).json(result);
});

authRouter.get('/me', authenticate, async (req, res) => {
  const profile = await getUserProfile(req.user!.id);
  res.status(200).json({ user: profile });
});

