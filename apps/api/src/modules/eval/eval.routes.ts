import { Router } from 'express';
import { AppError, ERROR_CODES, EvalActorsSchema } from '@tomato/shared';
import { env } from '../../config/env';
import { validateBody } from '../../middleware/validate';
import { seedEvalActors } from './eval.service';

export const evalRouter = Router();

evalRouter.use((_req, _res, next) => {
  if (!env.ENABLE_EVAL_HOOKS) {
    throw new AppError(403, ERROR_CODES.EVAL_DISABLED, 'Evaluation hooks are disabled');
  }
  next();
});

evalRouter.post('/actors', validateBody(EvalActorsSchema), async (req, res) => {
  const result = await seedEvalActors(req.body);
  res.status(201).json(result);
});

