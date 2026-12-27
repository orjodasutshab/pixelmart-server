import { fetchPrivateFile } from '../services/cloudStorage.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import Stripe from 'stripe';
import { z } from 'zod';
import { getFrontendUrl } from '../config/env.js';
import {
  signSandboxToken,
  verifyBuyer,
  verifyRoles,
  verifySandboxToken,
  verifyToken,
  type AuthenticatedRequest,
} from '../services/auth.js';
import { db } from '../models/db.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { createAndPushNotification, notifyAllAdmins } from '../services/notifications.js';
import {
  calculatePointsRedemption,
  EARN_POINTS_PER_DOLLAR,
  MAX_POINTS_DISCOUNT_RATIO,
  POINTS_PER_DOLLAR,
  REFEREE_BONUS_POINTS,
  REFERRER_BONUS_POINTS,
  reverseOrderRewards,
  settleOrderRewards,
} from '../services/rewards.js';
import type { CouponDoc, OrderDoc, OrderItemDoc } from '../models/types.js';
import {
  generateId,
  normalizeEmailForAbuseCheck,
  PRIVATE_UPLOAD_DIR,
  resolveConfinedPath,
  roundMoney,
  sanitizeOrder,
  sanitizePayment,
  sanitizeReview,
  sanitizeUrl,
} from '../services/utils.js';
import { isStripeConfigured } from './authRoutes.js';
import { invalidateHomeCache } from './marketplaceRoutes.js';

export const commerceRouter = express.Router();

const checkoutLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 25,
  message: 'Too many checkout attempts. Please wait a moment and try again.',
});

const promoValidateLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 40,
  message: 'Too many coupon or reward checks. Please wait a moment and try again.',
});

const downloadLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 30,
  message: 'Download rate limit reached. Please wait a few minutes before trying again.',
  keyFn: (req) => {
    const userId = (req as AuthenticatedRequest).user?._id;
    return userId ? `dl:${userId}` : `dl:${req.ip || req.socket.remoteAddress || 'unknown'}`;
  },
});

export function getStripeClient(): Stripe | null {
  if (!isStripeConfigured()) return null;
  return new Stripe(process.env.STRIPE_SECRET_KEY!.trim());
}

function getBaseUrl(_req: express.Request): string {
  return getFrontendUrl();
}

async function evaluateCoupon(
  codeRaw: string | undefined,
  subtotal: number,
  userId: string,
  buyerEmail?: string,
  excludeIdempotencyKey?: string
): Promise<{ coupon: CouponDoc | null; discountAmount: number; error?: string }> {
  const code = (codeRaw || '').trim().toUpperCase();
  if (!code) return { coupon: null, discountAmount: 0 };

  const coupons = await db.listCoupons();
  const coupon = coupons.find((c) => c.code.toUpperCase() === code);
  if (!coupon || !coupon.active) {
    return { coupon: null, discountAmount: 0, error: 'Coupon code is invalid or inactive.' };
  }
  if (new Date(coupon.expiresAt).getTime() < Date.now()) {
    return { coupon: null, discountAmount: 0, error: 'This coupon has expired.' };
  }
  if (coupon.usedBy.length >= coupon.maxUses) {
    return { coupon: null, discountAmount: 0, error: 'This coupon has reached its global usage limit.' };
  }
  const perUserLimit = coupon.perUserLimit ?? 1;
  const userUses = coupon.usedBy.filter((id) => id === userId).length;
  const normEmail = buyerEmail ? normalizeEmailForAbuseCheck(buyerEmail) : '';
  const emailUses = normEmail
    ? (coupon.usedByEmails || []).filter((e) => e === normEmail).length
    : 0;
  const pendingUses = normEmail
    ? await db.countOpenPendingCouponUses(code, userId, normEmail, excludeIdempotencyKey)
    : 0;

  if (Math.max(userUses, emailUses) + pendingUses >= perUserLimit) {
    return {
      coupon: null,
      discountAmount: 0,
      error:
        pendingUses > 0 && Math.max(userUses, emailUses) < perUserLimit
          ? 'This coupon is already reserved in an open checkout session.'
          : perUserLimit === 1
            ? 'You have already redeemed this coupon.'
            : `You have reached the per-customer limit (${perUserLimit}) for this coupon.`,
    };
  }
  if (subtotal < coupon.minOrder) {
    return {
      coupon: null,
      discountAmount: 0,
      error: `Minimum order of $${coupon.minOrder.toFixed(2)} required for ${coupon.code}.`,
    };
  }

  const discountAmount =
    coupon.type === 'percent'
      ? roundMoney((subtotal * coupon.value) / 100)
      : roundMoney(Math.min(subtotal, coupon.value));

  return { coupon, discountAmount };
}

const checkoutSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1).max(80),
        quantity: z.number().int().min(1).max(10).default(1),
      })
    )
    .min(1, 'Your cart is empty.')
    .max(25),
  couponCode: z.string().trim().max(40).optional().default(''),
  redeemPoints: z.number().int().min(0).max(500000).optional().default(0),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

commerceRouter.post(
  '/coupons/validate',
  promoValidateLimiter,
  verifyToken,
  verifyRoles('buyer', 'seller'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        code: z.string().trim().min(1).max(40),
        subtotal: z.number().nonnegative().optional(),
        items: z
          .array(
            z.object({
              productId: z.string().min(1).max(80),
              quantity: z.number().int().min(1).max(10).default(1),
            })
          )
          .max(25)
          .optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Enter a valid coupon code.' });
        return;
      }

      // Prefer server-side recomputed subtotal from approved DB products whenever items are provided
      let serverSubtotal = parsed.data.subtotal ?? 0;
      if (parsed.data.items && parsed.data.items.length > 0) {
        let sum = 0;
        for (const entry of parsed.data.items) {
          const product = await db.findProductById(entry.productId);
          if (!product || product.status !== 'approved') {
            res.status(400).json({ error: 'One or more cart items are no longer available.' });
            return;
          }
          sum += roundMoney(product.discountPrice ?? product.price) * entry.quantity;
        }
        serverSubtotal = roundMoney(sum);
      }

      const result = await evaluateCoupon(
        parsed.data.code,
        serverSubtotal,
        req.user!._id,
        req.user!.email
      );
      if (result.error || !result.coupon) {
        res.status(400).json({ error: result.error || 'Invalid coupon.' });
        return;
      }
      res.json({
        code: result.coupon.code,
        type: result.coupon.type,
        value: result.coupon.value,
        minOrder: result.coupon.minOrder,
        perUserLimit: result.coupon.perUserLimit ?? 1,
        remainingUses: Math.max(0, result.coupon.maxUses - result.coupon.usedBy.length),
        expiresAt: result.coupon.expiresAt,
        description: result.coupon.description || '',
        subtotal: serverSubtotal,
        discountAmount: result.discountAmount,
      });
    } catch (err) {
      next(err);
    }
  }
);

async function finalizePaidOrder(
  order: OrderDoc,
  paymentId: string,
  validationNote: string,
  reference: string,
  mode: 'live' | 'test' | 'sandbox',
  gatewayPaymentIntentId?: string
): Promise<{ order: OrderDoc; transitioned: boolean }> {
  // Atomically claim the pending -> paid transition so concurrent requests/webhooks cannot double-increment sales or coupon counts.
  const { order: updatedOrder, transitioned } = await db.markOrderPaidIfPending(order._id);
  if (!updatedOrder) {
    throw new Error('Order no longer exists.');
  }
  if (!transitioned) {
    return { order: updatedOrder, transitioned: false };
  }

  const now = new Date().toISOString();
  await db.updatePayment(paymentId, {
    status: 'verified',
    validatedAt: now,
    ...(gatewayPaymentIntentId ? { gatewayPaymentIntentId } : {}),
    validationDetails: {
      method: mode === 'sandbox' ? 'sandbox-card' : 'card',
      reference,
      mode,
      note: validationNote,
    },
  });
  for (const item of updatedOrder.items) {
    await db.incrementProductSales(item.productId, item.quantity);
  }
  if (updatedOrder.couponCode) {
    await db.recordCouponRedemption(updatedOrder.couponCode, updatedOrder.buyerId, updatedOrder.buyerEmail);
  }
  await settleOrderRewards(updatedOrder);
  const settledOrder = (await db.findOrderById(updatedOrder._id)) || updatedOrder;
  invalidateHomeCache();
  // Notify buyer + unique sellers about verified paid order
  void createAndPushNotification({
    userId: settledOrder.buyerId,
    type: 'order_status',
    title: `Order ${settledOrder.orderNumber} confirmed`,
    body: `Your payment of $${roundMoney(settledOrder.totalAmount).toFixed(2)} succeeded. Your downloads are ready in your library.`,
    link: '/dashboard/buyer/downloads',
    sendEmail: true,
  }).catch(() => {});
  const sellerIds = Array.from(new Set(settledOrder.items.map((i) => i.sellerId)));
  for (const sellerId of sellerIds) {
    const sellerItems = settledOrder.items.filter((i) => i.sellerId === sellerId);
    const earned = roundMoney(sellerItems.reduce((s, i) => s + i.netEarnings, 0));
    void createAndPushNotification({
      userId: sellerId,
      type: 'order_status',
      title: `New sale on order ${settledOrder.orderNumber}`,
      body: `You earned $${earned.toFixed(2)} net (${sellerItems.length} item${sellerItems.length === 1 ? '' : 's'}).`,
      link: '/dashboard/seller/sales',
      sendEmail: true,
    }).catch(() => {});
  }
  return { order: settledOrder, transitioned: true };
}

async function finalizeRefundedOrder(
  order: OrderDoc,
  paymentId: string,
  refundRef: string,
  note: string,
  refundRequestPatch?: OrderDoc['refundRequest']
): Promise<{ order: OrderDoc; transitioned: boolean }> {
  const { order: updatedOrder, transitioned } = await db.markOrderRefundedIfPaid(order._id, refundRequestPatch);
  if (!updatedOrder) {
    throw new Error('Order no longer exists.');
  }
  if (!transitioned) {
    return { order: updatedOrder, transitioned: false };
  }
  const now = new Date().toISOString();
  const payment = await db.findPaymentById(paymentId);
  await db.updatePayment(paymentId, {
    status: 'refunded',
    stripeRefundId: refundRef,
    refundedAmount: updatedOrder.totalAmount,
    refundedAt: now,
    validationDetails: payment
      ? { ...payment.validationDetails, note }
      : { method: 'refund', reference: refundRef, mode: 'sandbox', note },
  });
  for (const item of updatedOrder.items) {
    await db.decrementProductSales(item.productId, item.quantity);
  }
  await reverseOrderRewards(updatedOrder);
  invalidateHomeCache();
  void createAndPushNotification({
    userId: updatedOrder.buyerId,
    type: 'order_status',
    title: `Order ${updatedOrder.orderNumber} refunded`,
    body: `Your refund of $${roundMoney(updatedOrder.totalAmount).toFixed(2)} has been processed. Ref: ${refundRef}.`,
    link: '/dashboard/buyer/purchases',
    sendEmail: true,
  }).catch(() => {});
  return { order: updatedOrder, transitioned: true };
}

export async function stripeWebhookHandler(req: express.Request, res: express.Response): Promise<void> {
  const stripe = getStripeClient();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!stripe || !webhookSecret) {
    res.status(400).json({ error: 'Stripe webhook handling is not configured.' });
    return;
  }

  const sig = req.headers['stripe-signature'];
  if (typeof sig !== 'string' || !sig) {
    res.status(400).json({ error: 'Missing Stripe-Signature header.' });
    return;
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body as Buffer, sig, webhookSecret);
  } catch {
    res.status(400).json({ error: 'Invalid Stripe webhook signature.' });
    return;
  }

  try {
    const mode: 'live' | 'test' = process.env.STRIPE_SECRET_KEY!.startsWith('sk_live_') ? 'live' : 'test';

    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.payment_status !== 'paid') {
        res.json({ received: true, ignored: true });
        return;
      }
      const payment = await db.findPaymentBySessionId(session.id);
      if (!payment) {
        res.json({ received: true, unmatched: true });
        return;
      }
      const firstSeen = await db.recordWebhookEvent(payment._id, event.id);
      if (!firstSeen) {
        res.json({ received: true, duplicate: true });
        return;
      }
      const order = await db.findOrderById(payment.orderId);
      if (!order) {
        res.json({ received: true, unmatched: true });
        return;
      }
      const expectedCents = Math.round(order.totalAmount * 100);
      if (
        (typeof session.amount_total === 'number' && session.amount_total !== expectedCents) ||
        (session.currency && session.currency.toLowerCase() !== 'usd')
      ) {
        res.status(400).json({ error: 'Payment amount or currency mismatch.' });
        return;
      }
      const piId = typeof session.payment_intent === 'string' ? session.payment_intent : undefined;
      await finalizePaidOrder(
        order,
        payment._id,
        `Verified via signed Stripe webhook (${event.type}).`,
        piId || session.id,
        mode,
        piId
      );
      res.json({ received: true });
      return;
    }

    if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
      const session = event.data.object as Stripe.Checkout.Session;
      const payment = await db.findPaymentBySessionId(session.id);
      if (payment) {
        const firstSeen = await db.recordWebhookEvent(payment._id, event.id);
        if (firstSeen) {
          const order = await db.findOrderById(payment.orderId);
          if (order && order.paymentStatus === 'pending') {
            const nextStatus = event.type === 'checkout.session.expired' ? 'cancelled' : 'failed';
            await db.updateOrder(order._id, { paymentStatus: nextStatus, orderStatus: nextStatus });
            await db.updatePayment(payment._id, {
              status: nextStatus,
              validatedAt: new Date().toISOString(),
              validationDetails: {
                ...payment.validationDetails,
                note:
                  event.type === 'checkout.session.expired'
                    ? 'Stripe Checkout session expired before payment.'
                    : 'Stripe async payment failed.',
              },
            });
          }
        }
      }
      res.json({ received: true });
      return;
    }

    if (event.type === 'charge.refunded') {
      const charge = event.data.object as Stripe.Charge;
      const piId = typeof charge.payment_intent === 'string' ? charge.payment_intent : '';
      const payment = piId ? await db.findPaymentByPaymentIntentId(piId) : null;
      if (payment) {
        const firstSeen = await db.recordWebhookEvent(payment._id, event.id);
        if (firstSeen) {
          const order = await db.findOrderById(payment.orderId);
          if (order && order.paymentStatus === 'paid') {
            const refundRef = charge.refunds?.data?.[0]?.id || charge.id;
            const now = new Date().toISOString();
            await finalizeRefundedOrder(
              order,
              payment._id,
              refundRef,
              'Refund confirmed via signed Stripe webhook (charge.refunded).',
              order.refundRequest
                ? { ...order.refundRequest, status: 'approved', reviewedAt: now, refundReference: refundRef }
                : {
                    status: 'approved',
                    reason: 'Refunded via Stripe dashboard.',
                    requestedAmount: order.totalAmount,
                    requestedAt: now,
                    reviewedAt: now,
                    refundReference: refundRef,
                  }
            );
          }
        }
      }
      res.json({ received: true });
      return;
    }

    res.json({ received: true, unhandled: event.type });
  } catch (err) {
    console.error('[PixelMart Stripe Webhook Error]', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
}

commerceRouter.post(
  '/checkout/initiate',
  checkoutLimiter,
  verifyToken,
  verifyRoles('buyer', 'seller'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = checkoutSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid checkout payload.' });
        return;
      }

      const buyer = req.user!;
      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
      const idempotencyKey = (parsed.data.idempotencyKey || headerIdem).slice(0, 128) || undefined;
      const stripe = getStripeClient();

      // Idempotent duplicate initiation guard: reuse existing order/payment for the same buyer + idempotency key
      if (idempotencyKey) {
        const existingOrder = await db.findOrderByIdempotencyKey(buyer._id, idempotencyKey);
        if (existingOrder) {
          const existingPayment = await db.findPaymentByOrderId(existingOrder._id);
          if (existingOrder.paymentStatus === 'paid') {
            res.status(200).json({
              gateway: existingOrder.paymentGateway,
              idempotent: true,
              alreadyPaid: true,
              order: sanitizeOrder(existingOrder),
            });
            return;
          }
          if (existingOrder.paymentStatus === 'pending' && existingPayment) {
            if (existingOrder.paymentGateway === 'stripe' && stripe && existingPayment.gatewaySessionId) {
              const existingSession = await stripe.checkout.sessions.retrieve(existingPayment.gatewaySessionId);
              if (existingSession.status === 'open' && existingSession.url) {
                res.status(200).json({
                  gateway: 'stripe',
                  idempotent: true,
                  checkoutUrl: existingSession.url,
                  sessionId: existingSession.id,
                  order: sanitizeOrder(existingOrder),
                });
                return;
              }
            }
            if (existingOrder.paymentGateway === 'sandbox' && !stripe) {
              const sandboxToken = signSandboxToken(existingOrder._id, buyer._id, existingPayment._id);
              res.status(200).json({
                gateway: 'sandbox',
                idempotent: true,
                sandboxToken,
                order: sanitizeOrder(existingOrder),
              });
              return;
            }
          }
        }
      }

      const userMap = await db.getUserMap();
      const orderItems: OrderItemDoc[] = [];

      // Merge duplicate product IDs safely
      const qtyMap = new Map<string, number>();
      for (const entry of parsed.data.items) {
        qtyMap.set(entry.productId, Math.min(10, (qtyMap.get(entry.productId) || 0) + entry.quantity));
      }

      for (const [productId, quantity] of qtyMap.entries()) {
        const product = await db.findProductById(productId);
        if (!product || product.status !== 'approved') {
          res.status(400).json({ error: 'One or more items in your cart are no longer available.' });
          return;
        }
        if (product.sellerId === buyer._id) {
          res.status(400).json({ error: `You cannot purchase your own product (${product.name}).` });
          return;
        }
        const seller = userMap.get(product.sellerId);
        const unitPrice = roundMoney(product.discountPrice ?? product.price);
        const lineTotal = roundMoney(unitPrice * quantity);
        const commission = roundMoney(lineTotal * 0.1);
        const netEarnings = roundMoney(lineTotal - commission);
        orderItems.push({
          productId: product._id,
          productName: product.name,
          thumbnail: product.thumbnail,
          sellerId: product.sellerId,
          sellerName: seller?.name || 'Independent Creator',
          fileType: product.fileType,
          fileSize: product.fileSize,
          purchasedVersion: product.version || '1.0.0',
          unitPrice,
          quantity,
          lineTotal,
          commission,
          netEarnings,
          downloadCount: 0,
        });
      }

      const subtotal = roundMoney(orderItems.reduce((s, i) => s + i.lineTotal, 0));
      const couponEval = await evaluateCoupon(
        parsed.data.couponCode,
        subtotal,
        buyer._id,
        buyer.email,
        idempotencyKey
      );
      if (couponEval.error) {
        res.status(400).json({ error: couponEval.error });
        return;
      }

      const discountAmount = couponEval.discountAmount;
      const postCouponSubtotal = roundMoney(Math.max(0.5, subtotal - discountAmount));

      let pointsRedeemed = 0;
      let pointsDiscountAmount = 0;
      if (parsed.data.redeemPoints > 0) {
        const reservedPts = await db.sumPendingRedeemedPoints(buyer._id, idempotencyKey);
        const ptsEval = calculatePointsRedemption(
          parsed.data.redeemPoints,
          buyer.rewardPoints || 0,
          reservedPts,
          postCouponSubtotal
        );
        if (ptsEval.error) {
          res.status(400).json({ error: ptsEval.error });
          return;
        }
        pointsRedeemed = ptsEval.pointsRedeemed;
        pointsDiscountAmount = ptsEval.pointsDiscountAmount;
      }

      const totalAmount = roundMoney(Math.max(0.5, postCouponSubtotal - pointsDiscountAmount));
      const now = new Date().toISOString();
      const orderId = generateId('ord');
      const paymentId = generateId('pay');
      const shortNum = crypto.randomInt(100000, 999999);
      const orderNumber = `PM-2026-${shortNum}`;
      const invoiceNumber = `INV-${orderNumber}`;
      const transactionId = `TXN-PM-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      const gateway: 'stripe' | 'sandbox' = stripe ? 'stripe' : 'sandbox';

      const orderDoc: OrderDoc = {
        _id: orderId,
        orderNumber,
        invoiceNumber,
        buyerId: buyer._id,
        buyerName: buyer.name,
        buyerEmail: buyer.email,
        items: orderItems,
        subtotal,
        couponCode: couponEval.coupon?.code || null,
        discountAmount,
        pointsRedeemed,
        pointsDiscountAmount,
        totalAmount,
        paymentStatus: 'pending',
        orderStatus: 'pending',
        paymentGateway: gateway,
        transactionId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        createdAt: now,
        updatedAt: now,
      };
      await db.createOrder(orderDoc);

      if (stripe) {
        const baseUrl = getBaseUrl(req);
        const session = await stripe.checkout.sessions.create({
          mode: 'payment',
          customer_email: buyer.email,
          client_reference_id: orderId,
          line_items: [
            {
              price_data: {
                currency: 'usd',
                product_data: {
                  name:
                    orderItems.length === 1
                      ? orderItems[0].productName
                      : `PixelMart Order ${orderNumber} (${orderItems.length} digital assets)`,
                  description: orderItems.map((i) => `${i.productName} ×${i.quantity}`).join(', ').slice(0, 240),
                },
                unit_amount: Math.round(totalAmount * 100),
              },
              quantity: 1,
            },
          ],
          metadata: {
            orderId,
            paymentId,
            buyerId: buyer._id,
            couponCode: couponEval.coupon?.code || '',
          },
          success_url: `${baseUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}&order_id=${orderId}`,
          cancel_url: `${baseUrl}/payment/cancelled?order_id=${orderId}`,
        }, idempotencyKey ? { idempotencyKey: `chk_${buyer._id}_${idempotencyKey}` } : undefined);

        await db.createPayment({
          _id: paymentId,
          transactionId,
          orderId,
          orderNumber,
          buyerId: buyer._id,
          buyerEmail: buyer.email,
          gateway: 'stripe',
          gatewaySessionId: session.id,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          amount: totalAmount,
          currency: 'USD',
          status: 'pending',
          validationDetails: {
            method: 'card',
            reference: session.id,
            mode: process.env.STRIPE_SECRET_KEY!.startsWith('sk_live_') ? 'live' : 'test',
            note: 'Awaiting Stripe Checkout settlement verification.',
          },
          createdAt: now,
        });

        res.status(201).json({
          gateway: 'stripe',
          checkoutUrl: session.url,
          sessionId: session.id,
          order: sanitizeOrder(orderDoc),
        });
        return;
      }

      // Sandbox gateway flow when STRIPE_SECRET_KEY is not configured
      const sandboxSessionId = `sbx_${crypto.randomBytes(10).toString('hex')}`;
      await db.createPayment({
        _id: paymentId,
        transactionId,
        orderId,
        orderNumber,
        buyerId: buyer._id,
        buyerEmail: buyer.email,
        gateway: 'sandbox',
        gatewaySessionId: sandboxSessionId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        amount: totalAmount,
        currency: 'USD',
        status: 'pending',
        validationDetails: {
          method: 'sandbox-card',
          reference: sandboxSessionId,
          mode: 'sandbox',
          note: 'Awaiting signed server-side sandbox authorization.',
        },
        createdAt: now,
      });

      const sandboxToken = signSandboxToken(orderId, buyer._id, paymentId);
      res.status(201).json({
        gateway: 'sandbox',
        sandboxToken,
        order: sanitizeOrder(orderDoc),
      });
    } catch (err) {
      next(err);
    }
  }
);

commerceRouter.post('/checkout/verify', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      sessionId: z.string().min(1).max(200),
      orderId: z.string().min(1).max(80).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Missing payment session identifier.' });
      return;
    }

    const stripe = getStripeClient();
    if (!stripe) {
      res.status(400).json({ error: 'Stripe verification is unavailable without STRIPE_SECRET_KEY.' });
      return;
    }

    const payment = await db.findPaymentBySessionId(parsed.data.sessionId);
    if (!payment || (payment.buyerId !== req.user!._id && req.user!.role !== 'admin')) {
      res.status(404).json({ error: 'Payment session not found.' });
      return;
    }

    const order = await db.findOrderById(payment.orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    const session = await stripe.checkout.sessions.retrieve(parsed.data.sessionId);
    if (session.payment_status !== 'paid') {
      res.status(402).json({
        error: 'Payment has not been completed yet.',
        status: session.payment_status,
      });
      return;
    }

    const expectedCents = Math.round(order.totalAmount * 100);
    if (typeof session.amount_total === 'number' && session.amount_total !== expectedCents) {
      res.status(400).json({ error: 'Verified payment amount does not match the order total.' });
      return;
    }
    if (session.currency && session.currency.toLowerCase() !== 'usd') {
      res.status(400).json({ error: 'Verified payment currency does not match USD.' });
      return;
    }
    if (session.metadata?.orderId && session.metadata.orderId !== order._id) {
      res.status(400).json({ error: 'Payment session does not belong to this order.' });
      return;
    }

    const mode = process.env.STRIPE_SECRET_KEY!.startsWith('sk_live_') ? 'live' : 'test';
    const piId = typeof session.payment_intent === 'string' ? session.payment_intent : undefined;
    const ref = piId || session.id;
    const { order: finalized, transitioned } = await finalizePaidOrder(
      order,
      payment._id,
      'Verified directly with Stripe Checkout Sessions API.',
      ref,
      mode,
      piId
    );
    const updatedPayment = (await db.findPaymentById(payment._id))!;
    res.json({ order: sanitizeOrder(finalized), payment: sanitizePayment(updatedPayment), idempotent: !transitioned });
  } catch (err) {
    next(err);
  }
});

commerceRouter.post('/checkout/sandbox-confirm', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    if (isStripeConfigured()) {
      res.status(403).json({ error: 'Sandbox confirmation is disabled when live Stripe is configured.' });
      return;
    }
    const schema = z.object({
      sandboxToken: z.string().min(10).max(500),
      outcome: z.enum(['approve', 'fail', 'cancel']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sandbox payment confirmation.' });
      return;
    }

    const verified = verifySandboxToken(parsed.data.sandboxToken);
    if (!verified || verified.buyerId !== req.user!._id) {
      res.status(403).json({ error: 'Invalid or expired checkout authorization token.' });
      return;
    }

    const [order, payment] = await Promise.all([
      db.findOrderById(verified.orderId),
      db.findPaymentById(verified.paymentId),
    ]);
    if (!order || !payment || payment.gateway !== 'sandbox') {
      res.status(404).json({ error: 'Pending checkout order not found.' });
      return;
    }
    if (order.paymentStatus === 'paid' && parsed.data.outcome === 'approve') {
      const updatedPayment = (await db.findPaymentById(payment._id))!;
      res.json({
        outcome: 'approve',
        idempotent: true,
        order: sanitizeOrder(order),
        payment: sanitizePayment(updatedPayment),
      });
      return;
    }
    if (order.paymentStatus !== 'pending') {
      res.status(409).json({ error: 'This order has already been finalized.' });
      return;
    }

    const now = new Date().toISOString();
    if (parsed.data.outcome === 'approve') {
      const sbxRef = `sbx_ref_${crypto.randomBytes(5).toString('hex')}`;
      const { order: finalized, transitioned } = await finalizePaidOrder(
        order,
        payment._id,
        'Verified via server-signed PixelMart sandbox gateway.',
        sbxRef,
        'sandbox',
        sbxRef
      );
      const updatedPayment = (await db.findPaymentById(payment._id))!;
      res.json({
        outcome: 'approve',
        idempotent: !transitioned,
        order: sanitizeOrder(finalized),
        payment: sanitizePayment(updatedPayment),
      });
      return;
    }

    const nextPayStatus = parsed.data.outcome === 'fail' ? 'failed' : 'cancelled';
    const updatedOrder = (await db.updateOrder(order._id, {
      paymentStatus: nextPayStatus,
      orderStatus: nextPayStatus,
    }))!;
    await db.updatePayment(payment._id, {
      status: nextPayStatus,
      validatedAt: now,
      validationDetails: {
        ...payment.validationDetails,
        note:
          parsed.data.outcome === 'fail'
            ? 'Authorization declined in sandbox gateway.'
            : 'Checkout cancelled by buyer before settlement.',
      },
    });
    res.json({ outcome: parsed.data.outcome, order: sanitizeOrder(updatedOrder) });
  } catch (err) {
    next(err);
  }
});

commerceRouter.post('/checkout/mark-cancelled', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const orderId = typeof req.body?.orderId === 'string' ? req.body.orderId : '';
    if (!orderId) {
      res.status(400).json({ error: 'Order ID is required.' });
      return;
    }
    const order = await db.findOrderById(orderId);
    if (!order || order.buyerId !== req.user!._id) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    let latest = order;
    if (order.paymentStatus === 'pending') {
      const pay = await db.findPaymentByOrderId(order._id);
      const stripe = getStripeClient();
      if (stripe && pay?.gateway === 'stripe' && pay.gatewaySessionId) {
        try {
          const session = await stripe.checkout.sessions.retrieve(pay.gatewaySessionId);
          if (session.payment_status === 'paid') {
            res.status(409).json({ error: 'Payment was already completed with Stripe and cannot be cancelled.' });
            return;
          }
        } catch {
          // Proceed conservatively only if order is still pending in our store
        }
      }
      latest = (await db.updateOrder(order._id, { paymentStatus: 'cancelled', orderStatus: 'cancelled' })) || order;
      if (pay && pay.status === 'pending') {
        await db.updatePayment(pay._id, {
          status: 'cancelled',
          validatedAt: new Date().toISOString(),
          validationDetails: {
            ...pay.validationDetails,
            note: 'Checkout cancelled by buyer before settlement.',
          },
        });
      }
      void createAndPushNotification({
        userId: order.buyerId,
        type: 'order_status',
        title: `Order ${order.orderNumber} cancelled`,
        body: 'Checkout was cancelled before payment settlement. You were not charged.',
        link: '/dashboard/buyer/purchases',
      }).catch(() => {});
    }
    res.json({ ok: true, order: sanitizeOrder(latest) });
  } catch (err) {
    next(err);
  }
});

// ---------- BUYER TRANSACTIONS, INVOICES & REFUND REQUESTS ----------
commerceRouter.get('/buyer/transactions', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const payments = await db.listPaymentsByBuyer(req.user!._id);
    res.json({ transactions: payments.map(sanitizePayment) });
  } catch (err) {
    next(err);
  }
});

commerceRouter.get('/orders/:id/invoice', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const order = await db.findOrderById(String(req.params.id || ''));
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const isAdmin = req.user!.role === 'admin';
    if (order.buyerId !== req.user!._id && !isAdmin) {
      res.status(403).json({ error: 'You can only access invoices for your own orders.' });
      return;
    }
    const [referencedProducts, payment] = await Promise.all([
      db.findProductsByIds(order.items.map((i) => i.productId)),
      db.findPaymentByOrderId(order._id),
    ]);
    const productMap = new Map(referencedProducts.map((p) => [p._id, p]));
    const platformCommissionTotal = roundMoney(order.items.reduce((s, i) => s + i.commission, 0));
    const sellerNetTotal = roundMoney(order.items.reduce((s, i) => s + i.netEarnings, 0));

    res.json({
      invoiceNumber: order.invoiceNumber || `INV-${order.orderNumber}`,
      issuedAt: order.createdAt,
      paidAt: order.paidAt || payment?.validatedAt,
      refundedAt: order.refundedAt || payment?.refundedAt,
      sellerEntity: {
        name: 'PixelMart Digital Marketplace',
        tagline: 'Enterprise Multi-Vendor Digital Asset Platform',
        supportEmail: 'billing@pixelmart.io',
      },
      order: sanitizeOrder(order, productMap),
      payment: payment ? sanitizePayment(payment) : null,
      includeCommissionBreakdown: isAdmin,
      ...(isAdmin ? { platformCommissionTotal, sellerNetTotal } : {}),
    });
  } catch (err) {
    next(err);
  }
});

commerceRouter.post('/orders/:id/refund-request', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      reason: z.string().trim().min(10, 'Please explain your refund request (at least 10 characters).').max(500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid refund request.' });
      return;
    }
    const order = await db.findOrderById(String(req.params.id || ''));
    if (!order || order.buyerId !== req.user!._id) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (order.paymentStatus !== 'paid') {
      res.status(400).json({ error: 'Refunds can only be requested for verified paid orders.' });
      return;
    }
    if (order.refundRequest?.status === 'pending') {
      res.status(409).json({ error: 'A refund request for this order is already pending Admin review.' });
      return;
    }
    if (order.refundRequest?.status === 'approved') {
      res.status(409).json({ error: 'This order has already been refunded.' });
      return;
    }
    const refundRequest = {
      status: 'pending' as const,
      reason: parsed.data.reason,
      requestedAmount: order.totalAmount,
      requestedAt: new Date().toISOString(),
    };
    const updated = (await db.updateOrder(order._id, { refundRequest }))!;
    void notifyAllAdmins({
      type: 'order_status',
      title: `Refund requested: ${order.orderNumber}`,
      body: `${req.user!.name} requested a refund of $${roundMoney(order.totalAmount).toFixed(2)}.`,
      link: '/dashboard/admin/payments',
      sendEmail: true,
    }).catch(() => {});
    res.status(201).json({ order: sanitizeOrder(updated) });
  } catch (err) {
    next(err);
  }
});

// ---------- ORDERS & PRIVATE DOWNLOADS ----------
commerceRouter.get('/orders/my', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const orders = await db.listOrdersByBuyer(req.user!._id);
    const productIds = orders.flatMap((o) => o.items.map((i) => i.productId));
    const referencedProducts = await db.findProductsByIds(productIds);
    const productMap = new Map(referencedProducts.map((p) => [p._id, p]));
    res.json({ orders: orders.map((o) => sanitizeOrder(o, productMap)) });
  } catch (err) {
    next(err);
  }
});

commerceRouter.get('/orders/:id', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const order = await db.findOrderById(String(req.params.id || ''));
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (order.buyerId !== req.user!._id && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'You can only view your own orders.' });
      return;
    }
    const [referencedProducts, payment] = await Promise.all([
      db.findProductsByIds(order.items.map((i) => i.productId)),
      db.findPaymentByOrderId(order._id),
    ]);
    const productMap = new Map(referencedProducts.map((p) => [p._id, p]));
    res.json({
      order: sanitizeOrder(order, productMap),
      payment: payment ? sanitizePayment(payment) : null,
    });
  } catch (err) {
    next(err);
  }
});

commerceRouter.get(
  '/orders/:orderId/download/:productId',
  verifyToken,
  downloadLimiter,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const orderId = String(req.params.orderId || '');
      const productId = String(req.params.productId || '');
      const order = await db.findOrderById(orderId);
      if (!order || order.buyerId !== req.user!._id) {
        res.status(404).json({ error: 'Order not found.' });
        return;
      }
      if (order.paymentStatus !== 'paid') {
        res.status(403).json({ error: 'Downloads are unlocked only after verified payment.' });
        return;
      }
      const itemIndex = order.items.findIndex((i) => i.productId === productId);
      if (itemIndex === -1) {
        res.status(404).json({ error: 'Product is not part of this order.' });
        return;
      }
      const product = await db.findProductById(productId);
      if (!product || !product.storageKey) {
        res.status(404).json({ error: 'Digital asset file is no longer available.' });
        return;
      }
      const isCloud = product.storageKey.startsWith('cld_');
      const cloudFile = isCloud ? await fetchPrivateFile(product.storageKey) : null;
      const filePath = isCloud ? null : resolveConfinedPath(PRIVATE_UPLOAD_DIR, product.storageKey);
      if (isCloud ? !cloudFile : !filePath || !fs.existsSync(filePath)) {
        res.status(404).json({ error: 'Stored asset file could not be located on the server.' });
        return;
      }

      // Record download timestamp, history event & update purchasedVersion if buyer downloads latest
      const updatedItems = [...order.items];
      const nowIso = new Date().toISOString();
      const resolvedVersion = product.version || updatedItems[itemIndex].purchasedVersion;
      const prevHistory = Array.isArray(updatedItems[itemIndex].downloadHistory)
        ? updatedItems[itemIndex].downloadHistory!
        : [];
      updatedItems[itemIndex] = {
        ...updatedItems[itemIndex],
        downloadCount: (updatedItems[itemIndex].downloadCount || 0) + 1,
        lastDownloadedAt: nowIso,
        purchasedVersion: resolvedVersion,
        downloadHistory: [{ version: resolvedVersion, downloadedAt: nowIso }, ...prevHistory].slice(0, 25),
      };
      await db.updateOrder(order._id, { items: updatedItems });

      const downloadName = (product.originalFileName || `${product.slug}.txt`)
        .replace(/[\x00-\x1f\x7f"\\/:*?<>|]/g, '_')
        .slice(0, 140);
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      if (cloudFile) res.type('application/octet-stream').send(cloudFile);
      else res.sendFile(filePath!);
    } catch (err) {
      next(err);
    }
  }
);

// ---------- REVIEWS ----------
const reviewCreateSchema = z.object({
  productId: z.string().min(1).max(80),
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().min(8, 'Review must be at least 8 characters.').max(1200),
});

const reviewUpdateSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().min(8, 'Review must be at least 8 characters.').max(1200),
});

commerceRouter.get('/reviews/my', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const mineDocs = await db.listReviewsByBuyer(req.user!._id, false);
    const prodDocs = await db.findProductsByIds(mineDocs.map((r) => r.productId));
    const prodMap = new Map(prodDocs.map((p) => [p._id, p]));
    const mine = mineDocs.map((r) => sanitizeReview(r, prodMap.get(r.productId)?.thumbnail));
    res.json({ reviews: mine });
  } catch (err) {
    next(err);
  }
});

commerceRouter.post(
  '/reviews',
  verifyToken,
  verifyRoles('buyer', 'seller'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = reviewCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid review data.' });
        return;
      }
      const user = req.user!;
      const product = await db.findProductById(parsed.data.productId);
      if (!product || product.status !== 'approved') {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      if (product.sellerId === user._id) {
        res.status(403).json({ error: 'Sellers cannot review their own products.' });
        return;
      }

      const myOrders = await db.listOrdersByBuyer(user._id);
      const paidOrder = myOrders.find(
        (o) => o.paymentStatus === 'paid' && o.items.some((i) => i.productId === product._id)
      );
      if (!paidOrder) {
        res.status(403).json({ error: 'Only verified purchasers can submit a review for this product.' });
        return;
      }

      const existingReviews = await db.listReviewsByProduct(product._id, false);
      if (existingReviews.some((r) => r.buyerId === user._id && r.moderationStatus === 'active')) {
        res.status(409).json({ error: 'You have already reviewed this product. You can edit your existing review.' });
        return;
      }

      const now = new Date().toISOString();
      const review = await db.createReview({
        _id: generateId('rev'),
        productId: product._id,
        productName: product.name,
        sellerId: product.sellerId,
        buyerId: user._id,
        buyerName: user.name,
        buyerPhoto: user.photo,
        orderId: paidOrder._id,
        rating: parsed.data.rating,
        comment: parsed.data.comment,
        verifiedPurchase: true,
        moderationStatus: 'active',
        createdAt: now,
        updatedAt: now,
      });

      await db.recalculateProductRating(product._id);
      invalidateHomeCache();
      res.status(201).json({ review: sanitizeReview(review, product.thumbnail) });
    } catch (err) {
      next(err);
    }
  }
);

commerceRouter.patch('/reviews/:id', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = reviewUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid review update.' });
      return;
    }
    const review = await db.findReviewById(String(req.params.id || ''));
    if (!review) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }
    if (review.buyerId !== req.user!._id) {
      res.status(403).json({ error: 'You can only edit your own reviews.' });
      return;
    }
    if (review.moderationStatus === 'removed') {
      res.status(400).json({ error: 'Removed reviews cannot be edited.' });
      return;
    }
    const updated = (await db.updateReview(review._id, {
      rating: parsed.data.rating,
      comment: parsed.data.comment,
    }))!;
    await db.recalculateProductRating(review.productId);
    invalidateHomeCache();
    res.json({ review: sanitizeReview(updated) });
  } catch (err) {
    next(err);
  }
});

commerceRouter.delete('/reviews/:id', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const review = await db.findReviewById(String(req.params.id || ''));
    if (!review) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }
    if (review.buyerId !== req.user!._id) {
      res.status(403).json({ error: 'You can only delete your own reviews.' });
      return;
    }
    await db.deleteReview(review._id);
    await db.recalculateProductRating(review.productId);
    invalidateHomeCache();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------- BECOME A SELLER ----------
const sellerAppSchema = z.object({
  storeName: z.string().trim().min(2, 'Store name must be at least 2 characters.').max(80),
  storeDescription: z.string().trim().min(20, 'Describe your store in at least 20 characters.').max(800),
  portfolioUrl: z.string().trim().max(300).optional().default(''),
  specialty: z.string().trim().min(2, 'Please specify your primary specialty.').max(80),
});

commerceRouter.post(
  '/seller-applications',
  verifyToken,
  verifyBuyer,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = sellerAppSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid application.' });
        return;
      }
      const user = req.user!;
      if (user.sellerApplication?.status === 'pending') {
        res.status(409).json({ error: 'You already have a seller application under review.' });
        return;
      }

      const safePortfolio = parsed.data.portfolioUrl ? sanitizeUrl(parsed.data.portfolioUrl) : '';
      if (parsed.data.portfolioUrl && !safePortfolio) {
        res.status(400).json({ error: 'Portfolio URL must start with https:// or http://.' });
        return;
      }

      const application = {
        storeName: parsed.data.storeName,
        storeDescription: parsed.data.storeDescription,
        portfolioUrl: safePortfolio,
        specialty: parsed.data.specialty,
        status: 'pending' as const,
        submittedAt: new Date().toISOString(),
      };
      await db.updateUser(user._id, { sellerApplication: application });
      void notifyAllAdmins({
        type: 'seller_application',
        title: `New seller application: ${application.storeName}`,
        body: `${user.name} applied to sell in ${application.specialty}.`,
        link: '/dashboard/admin/sellers',
        sendEmail: true,
      }).catch(() => {});
      res.status(201).json({ application });
    } catch (err) {
      next(err);
    }
  }
);

// ---------- REFERRAL PROGRAM & REWARD POINTS ----------
commerceRouter.get('/rewards/me', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    const referralCode = await db.ensureUserReferralCode(user._id);
    const [referrals, orders, reservedPoints] = await Promise.all([
      db.listReferrals({ referrerUserId: user._id }),
      db.listOrdersByBuyer(user._id),
      db.sumPendingRedeemedPoints(user._id),
    ]);
    const hasPaidOrder = orders.some((o) => o.paymentStatus === 'paid');
    const rewardPoints = Math.max(0, Math.floor(user.rewardPoints || 0));
    const availablePoints = Math.max(0, rewardPoints - reservedPoints);
    const baseUrl = getBaseUrl(req);

    res.json({
      referralCode,
      referralLink: `${baseUrl}/register?ref=${encodeURIComponent(referralCode)}`,
      referredByCode: user.referredByCode || '',
      canApplyReferral: !user.referredByUserId && !hasPaidOrder && user.role === 'buyer',
      rewardPoints,
      rewardValueUsd: roundMoney(rewardPoints / POINTS_PER_DOLLAR),
      reservedPoints,
      availablePoints,
      constants: {
        pointsPerDollar: POINTS_PER_DOLLAR,
        earnPerDollar: EARN_POINTS_PER_DOLLAR,
        referrerBonus: REFERRER_BONUS_POINTS,
        refereeBonus: REFEREE_BONUS_POINTS,
        maxDiscountRatio: MAX_POINTS_DISCOUNT_RATIO,
      },
      stats: {
        totalReferrals: referrals.length,
        rewardedReferrals: referrals.filter((r) => r.status === 'rewarded').length,
        pendingReferrals: referrals.filter((r) => r.status === 'pending').length,
        totalReferralPointsEarned: referrals
          .filter((r) => r.status === 'rewarded')
          .reduce((s, r) => s + r.referrerPoints, 0),
      },
      referrals: referrals.map((r) => ({
        id: r.id,
        code: r.code,
        refereeName: r.refereeName,
        status: r.status,
        referrerPoints: r.referrerPoints,
        refereePoints: r.refereePoints,
        createdAt: r.createdAt,
        rewardedAt: r.rewardedAt,
      })),
      rewardHistory: Array.isArray(user.rewardHistory) ? user.rewardHistory : [],
    });
  } catch (err) {
    next(err);
  }
});

commerceRouter.post(
  '/rewards/apply-referral',
  verifyToken,
  verifyBuyer,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({ code: z.string().trim().min(3).max(32) });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Enter a valid referral code.' });
        return;
      }
      const user = req.user!;
      if (user.referredByUserId) {
        res.status(409).json({ error: 'A referral code has already been applied to your account.' });
        return;
      }
      const orders = await db.listOrdersByBuyer(user._id);
      if (orders.some((o) => o.paymentStatus === 'paid')) {
        res.status(400).json({ error: 'Referral codes can only be applied before your first completed order.' });
        return;
      }
      const code = parsed.data.code.toUpperCase();
      const referrer = await db.findUserByReferralCode(code);
      if (!referrer || referrer.status !== 'active') {
        res.status(404).json({ error: 'Referral code not found or inactive.' });
        return;
      }
      const normUserEmail = normalizeEmailForAbuseCheck(user.email);
      if (
        referrer._id === user._id ||
        normalizeEmailForAbuseCheck(referrer.email) === normUserEmail
      ) {
        res.status(400).json({ error: 'You cannot apply your own referral code.' });
        return;
      }
      const allRefs = await db.listReferrals();
      if (
        allRefs.some(
          (r) =>
            r.refereeUserId === user._id ||
            normalizeEmailForAbuseCheck(r.refereeEmail) === normUserEmail
        )
      ) {
        res.status(409).json({ error: 'A referral has already been linked to this account or email.' });
        return;
      }

      const now = new Date().toISOString();
      await db.updateUser(user._id, {
        referredByUserId: referrer._id,
        referredByCode: referrer.referralCode || code,
      });
      const referral = await db.createReferral({
        id: generateId('ref'),
        referrerUserId: referrer._id,
        referrerName: referrer.name,
        referrerEmail: referrer.email,
        refereeUserId: user._id,
        refereeName: user.name,
        refereeEmail: user.email,
        code: referrer.referralCode || code,
        status: 'pending',
        referrerPoints: 0,
        refereePoints: 0,
        createdAt: now,
      });

      res.status(201).json({
        ok: true,
        code: referral.code,
        message: `Referral code ${referral.code} linked! Bonus points unlock automatically after your first paid order.`,
      });
    } catch (err) {
      next(err);
    }
  }
);

commerceRouter.post(
  '/rewards/validate-points',
  promoValidateLimiter,
  verifyToken,
  verifyRoles('buyer', 'seller'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const schema = z.object({
        points: z.number().int().min(0).max(500000),
        postCouponSubtotal: z.number().nonnegative(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Enter a valid points amount.' });
        return;
      }
      const reservedPts = await db.sumPendingRedeemedPoints(req.user!._id);
      const evalRes = calculatePointsRedemption(
        parsed.data.points,
        req.user!.rewardPoints || 0,
        reservedPts,
        parsed.data.postCouponSubtotal
      );
      if (evalRes.error) {
        res.status(400).json({ error: evalRes.error });
        return;
      }
      res.json({
        pointsRedeemed: evalRes.pointsRedeemed,
        pointsDiscountAmount: evalRes.pointsDiscountAmount,
      });
    } catch (err) {
      next(err);
    }
  }
);

