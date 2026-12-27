import type { Request, Response } from 'express';
import { stripeWebhookHandler } from '../routes/commerceRoutes.ts';

export function handleStripeWebhook(req: Request, res: Response): void {
  void stripeWebhookHandler(req, res);
}
