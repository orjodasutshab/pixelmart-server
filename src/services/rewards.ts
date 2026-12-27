import { db } from '../models/db.js';
import { createAndPushNotification } from './notifications.js';
import type { OrderDoc, ProductDoc } from '../models/types.js';
import { generateId, normalizeEmailForAbuseCheck, roundMoney } from './utils.js';

export const POINTS_PER_DOLLAR = 100; // 100 points = $1.00 discount
export const EARN_POINTS_PER_DOLLAR = 10; // 10 points earned per $1 spent
export const REFERRER_BONUS_POINTS = 500; // $5.00 credit
export const REFEREE_BONUS_POINTS = 250; // $2.50 credit
export const MAX_POINTS_DISCOUNT_RATIO = 0.5; // Up to 50% of post-coupon subtotal
const MIN_REDEEM_POINTS = 100;

export function calculatePointsRedemption(
  requestedPointsRaw: number,
  availablePoints: number,
  reservedPoints: number,
  postCouponSubtotal: number
): { pointsRedeemed: number; pointsDiscountAmount: number; error?: string } {
  const requested = Math.floor(Number(requestedPointsRaw) || 0);
  if (requested <= 0) {
    return { pointsRedeemed: 0, pointsDiscountAmount: 0 };
  }
  if (requested < MIN_REDEEM_POINTS) {
    return {
      pointsRedeemed: 0,
      pointsDiscountAmount: 0,
      error: `Minimum redemption is ${MIN_REDEEM_POINTS} points ($${(MIN_REDEEM_POINTS / POINTS_PER_DOLLAR).toFixed(2)}).`,
    };
  }
  const spendable = Math.max(0, Math.floor(availablePoints) - Math.max(0, Math.floor(reservedPoints)));
  if (requested > spendable) {
    return {
      pointsRedeemed: 0,
      pointsDiscountAmount: 0,
      error: `You have ${spendable.toLocaleString()} spendable reward points available.`,
    };
  }
  // Cap discount at 50% of post-coupon subtotal AND preserve minimum $0.50 payment charge
  const maxDiscountByRatio = roundMoney(Math.max(0, postCouponSubtotal) * MAX_POINTS_DISCOUNT_RATIO);
  const maxDiscountByMinCharge = roundMoney(Math.max(0, postCouponSubtotal - 0.5));
  const maxDiscountUsd = Math.min(maxDiscountByRatio, maxDiscountByMinCharge);
  const maxPointsAllowed = Math.floor(maxDiscountUsd * POINTS_PER_DOLLAR);

  if (requested > maxPointsAllowed) {
    const allowedUsd = roundMoney(maxPointsAllowed / POINTS_PER_DOLLAR);
    return {
      pointsRedeemed: 0,
      pointsDiscountAmount: 0,
      error: `Up to ${maxPointsAllowed.toLocaleString()} points ($${allowedUsd.toFixed(2)}) can be redeemed on this order.`,
    };
  }

  const pointsDiscountAmount = roundMoney(requested / POINTS_PER_DOLLAR);
  return { pointsRedeemed: requested, pointsDiscountAmount };
}

export async function settleOrderRewards(order: OrderDoc): Promise<void> {
  const now = new Date().toISOString();

  // 1. Deduct redeemed points if used on this order
  const redeemed = Math.max(0, Math.floor(order.pointsRedeemed || 0));
  if (redeemed > 0) {
    await db.grantRewardPoints(order.buyerId, {
      id: generateId('rwd'),
      type: 'order_redeem',
      points: -redeemed,
      description: `Redeemed on order ${order.orderNumber}`,
      referenceId: order._id,
      createdAt: now,
    });
  }

  // 2. Award purchase points based on final paid total (10 pts per $1)
  const earned = Math.max(0, Math.floor(order.totalAmount * EARN_POINTS_PER_DOLLAR));
  if (earned > 0) {
    await db.grantRewardPoints(order.buyerId, {
      id: generateId('rwd'),
      type: 'purchase_earn',
      points: earned,
      description: `Earned from order ${order.orderNumber}`,
      referenceId: order._id,
      createdAt: now,
    });
    await db.updateOrder(order._id, { pointsEarned: earned });
    void createAndPushNotification({
      userId: order.buyerId,
      type: 'reward',
      title: `You earned ${earned} reward points`,
      body: `Order ${order.orderNumber} added ${earned} points ($${(earned / POINTS_PER_DOLLAR).toFixed(2)} value) to your rewards balance.`,
      link: '/dashboard/buyer/rewards',
      sendEmail: false,
    }).catch(() => {});
  }

  // 3. Settle pending referral bonus ONLY on the referred buyer's first verified paid order
  const referrals = await db.listReferrals();
  const pendingRef = referrals.find(
    (r) => r.refereeUserId === order.buyerId && r.status === 'pending'
  );
  if (!pendingRef) return;

  // Anti-abuse check: verify referrer is still active and emails are not duplicates/aliases
  const referrer = await db.findUserById(pendingRef.referrerUserId);
  const normReferrerEmail = normalizeEmailForAbuseCheck(pendingRef.referrerEmail);
  const normRefereeEmail = normalizeEmailForAbuseCheck(order.buyerEmail);
  const alreadyRewardedSameEmail = referrals.some(
    (r) =>
      r.id !== pendingRef.id &&
      r.status === 'rewarded' &&
      normalizeEmailForAbuseCheck(r.refereeEmail) === normRefereeEmail
  );

  if (
    !referrer ||
    referrer.status !== 'active' ||
    normReferrerEmail === normRefereeEmail ||
    alreadyRewardedSameEmail
  ) {
    await db.updateReferral(pendingRef.id, {
      status: 'blocked_duplicate',
      note: 'Blocked automatically by anti-abuse verification.',
    });
    return;
  }

  const updatedRef = await db.updateReferral(pendingRef.id, {
    status: 'rewarded',
    orderId: order._id,
    referrerPoints: REFERRER_BONUS_POINTS,
    refereePoints: REFEREE_BONUS_POINTS,
    rewardedAt: now,
  });
  if (!updatedRef) return;

  await db.grantRewardPoints(pendingRef.referrerUserId, {
    id: generateId('rwd'),
    type: 'referral_referrer',
    points: REFERRER_BONUS_POINTS,
    description: `Referral bonus for inviting ${pendingRef.refereeName}`,
    referenceId: pendingRef.id,
    createdAt: now,
  });
  await db.grantRewardPoints(pendingRef.refereeUserId, {
    id: generateId('rwd'),
    type: 'referral_referee',
    points: REFEREE_BONUS_POINTS,
    description: `Welcome referral bonus from code ${pendingRef.code}`,
    referenceId: pendingRef.id,
    createdAt: now,
  });

  void createAndPushNotification({
    userId: pendingRef.referrerUserId,
    type: 'reward',
    title: `Referral bonus unlocked: +${REFERRER_BONUS_POINTS} pts`,
    body: `${pendingRef.refereeName} completed their first purchase using your code ${pendingRef.code}.`,
    link: '/dashboard/buyer/rewards',
    sendEmail: true,
  }).catch(() => {});

  void createAndPushNotification({
    userId: pendingRef.refereeUserId,
    type: 'reward',
    title: `Welcome referral bonus: +${REFEREE_BONUS_POINTS} pts`,
    body: `Your first purchase unlocked ${REFEREE_BONUS_POINTS} bonus reward points ($${(REFEREE_BONUS_POINTS / POINTS_PER_DOLLAR).toFixed(2)} value).`,
    link: '/dashboard/buyer/rewards',
    sendEmail: false,
  }).catch(() => {});
}

export async function reverseOrderRewards(order: OrderDoc): Promise<void> {
  const now = new Date().toISOString();

  // 1. Restore redeemed points back to the buyer
  const redeemed = Math.max(0, Math.floor(order.pointsRedeemed || 0));
  if (redeemed > 0) {
    await db.grantRewardPoints(order.buyerId, {
      id: generateId('rwd'),
      type: 'order_refund_restore',
      points: redeemed,
      description: `Restored points from refunded order ${order.orderNumber}`,
      referenceId: order._id,
      createdAt: now,
    });
  }

  // 2. Claw back purchase points earned from this order
  const earned = Math.max(0, Math.floor(order.pointsEarned || 0));
  if (earned > 0) {
    await db.grantRewardPoints(order.buyerId, {
      id: generateId('rwd'),
      type: 'order_refund_clawback',
      points: -earned,
      description: `Reversed earned points for refunded order ${order.orderNumber}`,
      referenceId: order._id,
      createdAt: now,
    });
  }

  // 3. Claw back referral rewards if this refunded order unlocked them
  const referrals = await db.listReferrals();
  const linkedRef = referrals.find((r) => r.orderId === order._id && r.status === 'rewarded');
  if (linkedRef) {
    await db.updateReferral(linkedRef.id, {
      status: 'revoked',
      note: `Revoked due to refund of order ${order.orderNumber}.`,
    });
    if (linkedRef.referrerPoints > 0) {
      await db.grantRewardPoints(linkedRef.referrerUserId, {
        id: generateId('rwd'),
        type: 'order_refund_clawback',
        points: -linkedRef.referrerPoints,
        description: `Reversed referral bonus (order ${order.orderNumber} refunded)`,
        referenceId: linkedRef.id,
        createdAt: now,
      });
    }
    if (linkedRef.refereePoints > 0) {
      await db.grantRewardPoints(linkedRef.refereeUserId, {
        id: generateId('rwd'),
        type: 'order_refund_clawback',
        points: -linkedRef.refereePoints,
        description: `Reversed welcome referral bonus (order ${order.orderNumber} refunded)`,
        referenceId: linkedRef.id,
        createdAt: now,
      });
    }
  }
}

export async function notifyEligiblePurchasersOfProductUpdate(
  product: ProductDoc,
  version: string,
  note: string
): Promise<number> {
  const buyerIds = await db.listEligibleBuyerIdsForProduct(product._id);
  if (buyerIds.length === 0) return 0;
  const snippet = note ? `: ${note.slice(0, 120)}` : '.';
  for (const buyerId of buyerIds) {
    void createAndPushNotification({
      userId: buyerId,
      type: 'product_update',
      title: `Update available: ${product.name} v${version}`,
      body: `A new release is ready in your Download Library${snippet}`,
      link: '/dashboard/buyer/downloads',
      sendEmail: true,
    }).catch(() => {});
  }
  return buyerIds.length;
}
