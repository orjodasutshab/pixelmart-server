import { isCloudStorage, uploadPrivateFile, uploadPublicImage } from './cloudStorage.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CouponDoc, OrderDoc, PaymentDoc, ProductDoc, ReviewDoc, UserDoc } from '../models/types.js';

const ROOT_DIR = process.cwd();
export const DATA_DIR = path.resolve(process.env.VERCEL?'/tmp':ROOT_DIR, '.data');
export const PRIVATE_UPLOAD_DIR = path.resolve(process.env.VERCEL?'/tmp':ROOT_DIR, 'private_uploads');
export const PUBLIC_UPLOAD_DIR = path.resolve(process.env.VERCEL?'/tmp':ROOT_DIR, 'public_uploads');

const ALLOWED_PRODUCT_EXTENSIONS = new Set([
  '.zip',
  '.pdf',
  '.fig',
  '.sketch',
  '.psd',
  '.ai',
  '.svg',
  '.pptx',
  '.key',
  '.epub',
  '.tsx',
  '.ts',
  '.js',
  '.json',
  '.txt',
  '.md',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

export const MAX_PRODUCT_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_IMAGE_FILE_BYTES = 4 * 1024 * 1024;

export function ensureStorageDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(PRIVATE_UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(PUBLIC_UPLOAD_DIR, { recursive: true });
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function normalizeEmailForAbuseCheck(email: string): string {
  const lower = (email || '').trim().toLowerCase();
  const atIdx = lower.lastIndexOf('@');
  if (atIdx <= 0) return lower;
  let local = lower.slice(0, atIdx);
  const domain = lower.slice(atIdx + 1);
  // Strip +alias tags across all providers
  const plusIdx = local.indexOf('+');
  if (plusIdx > 0) local = local.slice(0, plusIdx);
  // Collapse Gmail/Googlemail dot-aliasing
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    local = local.replace(/\./g, '');
    return `${local}@gmail.com`;
  }
  return `${local}@${domain}`;
}

export function generateReferralCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `PM-${suffix}`;
}

export function isProductFeaturedActive(product: ProductDoc): boolean {
  if (!product.isFeatured) return false;
  if (!product.featuredUntil) return true;
  const expiry = new Date(product.featuredUntil).getTime();
  if (Number.isNaN(expiry)) return true;
  return expiry > Date.now();
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72) || 'asset';
}

export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizeUrl(raw: unknown, allowArtwork = false): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (allowArtwork && trimmed.startsWith('artwork://')) {
    return /^artwork:\/\/[a-z0-9-]+$/i.test(trimmed) ? trimmed : '';
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

export function detectImageExtension(buffer: Buffer): '.jpg' | '.png' | '.webp' | null {
  if (buffer.length < 12) return null;
  // JPEG
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  // PNG
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return '.png';
  }
  // WebP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return null;
}

export async function savePublicImageBuffer(buffer: Buffer): Promise<{ url: string; fileName: string } | null> {
  const ext = detectImageExtension(buffer);
  if (!ext) return null;
  if (isCloudStorage()) { const url = await uploadPublicImage(buffer); return { url, fileName: url.split('/').pop()! }; }
  ensureStorageDirs();
  const fileName = `img_${crypto.randomBytes(12).toString('hex')}${ext}`;
  const target = resolveConfinedPath(PUBLIC_UPLOAD_DIR, fileName);
  if (!target) return null;
  fs.writeFileSync(target, buffer);
  return { url: `/public-uploads/${fileName}`, fileName };
}

export async function savePrivateProductFile(
  buffer: Buffer,
  originalName: string
): Promise<{ storageKey: string; originalFileName: string; fileSizeLabel: string; fileExt: string } | null> {
  const cleanOriginal = path.basename(originalName || 'digital-asset.zip').replace(/[^a-zA-Z0-9._-]/g, '_');
  const ext = path.extname(cleanOriginal).toLowerCase() || '.zip';
  if (!ALLOWED_PRODUCT_EXTENSIONS.has(ext)) return null;
  const storageKey = `${isCloudStorage() ? 'cld' : 'priv'}_${crypto.randomBytes(16).toString('hex')}${ext}`;
  if (isCloudStorage()) {
    await uploadPrivateFile(buffer, storageKey);
  } else {
    ensureStorageDirs();
    const target = resolveConfinedPath(PRIVATE_UPLOAD_DIR, storageKey);
    if (!target) return null;
    fs.writeFileSync(target, buffer);
  }
  return {
    storageKey,
    originalFileName: cleanOriginal,
    fileSizeLabel: formatByteSize(buffer.length),
    fileExt: ext.replace('.', '').toUpperCase(),
  };
}

export function resolveConfinedPath(baseDir: string, unsafeRelative: string): string | null {
  if (!unsafeRelative || unsafeRelative.includes('\0')) return null;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, unsafeRelative);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) return null;
  // Verify symlink targets cannot escape baseDir when the file already exists
  if (fs.existsSync(resolvedBase) && fs.existsSync(resolvedTarget)) {
    try {
      const realBase = fs.realpathSync(resolvedBase);
      const realTarget = fs.realpathSync(resolvedTarget);
      if (!realTarget.startsWith(realBase + path.sep)) return null;
    } catch {
      return null;
    }
  }
  return resolvedTarget;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function sanitizeUser(user: UserDoc) {
  return {
    id: user._id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    photo: user.photo,
    phone: user.phone,
    bio: user.bio,
    storeName: user.storeName || user.sellerApplication?.storeName || '',
    storeDescription: user.storeDescription || user.sellerApplication?.storeDescription || '',
    isVerifiedSeller: Boolean(user.isVerifiedSeller),
    sellerApplication: user.sellerApplication || null,
    verification: user.verification || null,
    wishlist: Array.isArray(user.wishlist) ? user.wishlist : [],
    referralCode: user.referralCode || '',
    referredByCode: user.referredByCode || '',
    rewardPoints: Number(user.rewardPoints || 0),
    authProvider: user.authProvider || (user.googleId ? (user.passwordHash ? 'both' : 'google') : 'password'),
    hasPassword: Boolean(user.passwordHash),
    emailVerified: Boolean(user.emailVerified),
    lastLoginAt: user.lastLoginAt || '',
    createdAt: user.createdAt,
  };
}

export function sanitizeProduct(product: ProductDoc, seller?: UserDoc | null) {
  return {
    id: product._id,
    sellerId: product.sellerId,
    sellerName: seller?.name || 'Independent Creator',
    sellerStoreName: seller?.storeName || seller?.name || 'Independent Studio',
    sellerVerified: Boolean(seller?.isVerifiedSeller),
    name: product.name,
    slug: product.slug,
    categoryId: product.categoryId,
    categoryName: product.categoryName,
    shortDescription: product.shortDescription,
    fullDescription: product.fullDescription,
    thumbnail: product.thumbnail,
    previewImages: Array.isArray(product.previewImages) ? product.previewImages : [],
    price: product.price,
    discountPrice: product.discountPrice,
    tags: Array.isArray(product.tags) ? product.tags : [],
    fileType: product.fileType,
    fileSize: product.fileSize,
    originalFileName: product.originalFileName,
    hasPrivateFile: Boolean(product.storageKey),
    status: product.status,
    rejectionReason: product.rejectionReason || '',
    isFeatured: isProductFeaturedActive(product),
    featuredUntil: product.featuredUntil || null,
    totalSales: product.totalSales,
    ratingAvg: product.ratingAvg,
    ratingCount: product.ratingCount,
    version: product.version || '1.0.0',
    updateNotes: Array.isArray(product.updateNotes) ? product.updateNotes : [],
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };
}

export function sanitizeOrder(order: OrderDoc, productMap?: Map<string, ProductDoc>) {
  return {
    id: order._id,
    orderNumber: order.orderNumber,
    invoiceNumber: order.invoiceNumber || `INV-${order.orderNumber}`,
    buyerId: order.buyerId,
    buyerName: order.buyerName,
    buyerEmail: order.buyerEmail,
    items: order.items.map((item) => {
      const liveProduct = productMap?.get(item.productId);
      const latestVersion = liveProduct?.version || item.purchasedVersion;
      const hasUpdate = Boolean(
        liveProduct &&
          liveProduct.status === 'approved' &&
          latestVersion !== item.purchasedVersion
      );
      return {
        ...item,
        latestVersion,
        hasUpdate,
        updateNotes: liveProduct?.updateNotes || [],
      };
    }),
    subtotal: order.subtotal,
    couponCode: order.couponCode,
    discountAmount: order.discountAmount,
    pointsRedeemed: order.pointsRedeemed || 0,
    pointsDiscountAmount: order.pointsDiscountAmount || 0,
    pointsEarned: order.pointsEarned || 0,
    totalAmount: order.totalAmount,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus,
    paymentGateway: order.paymentGateway,
    transactionId: order.transactionId || '',
    paidAt: order.paidAt,
    refundedAt: order.refundedAt,
    refundRequest: order.refundRequest || null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export function sanitizePayment(payment: PaymentDoc) {
  return {
    id: payment._id,
    transactionId: payment.transactionId,
    orderId: payment.orderId,
    orderNumber: payment.orderNumber,
    buyerId: payment.buyerId,
    buyerEmail: payment.buyerEmail,
    gateway: payment.gateway,
    gatewayPaymentIntentId: payment.gatewayPaymentIntentId || '',
    stripeRefundId: payment.stripeRefundId || '',
    amount: payment.amount,
    refundedAmount: payment.refundedAmount ?? 0,
    currency: payment.currency,
    status: payment.status,
    validationDetails: payment.validationDetails,
    validatedAt: payment.validatedAt,
    refundedAt: payment.refundedAt,
    createdAt: payment.createdAt,
  };
}

export function sanitizeReview(review: ReviewDoc, productThumbnail?: string) {
  return {
    id: review._id,
    productId: review.productId,
    productName: review.productName,
    productThumbnail: productThumbnail || '',
    sellerId: review.sellerId,
    buyerId: review.buyerId,
    buyerName: review.buyerName,
    buyerPhoto: review.buyerPhoto,
    orderId: review.orderId,
    rating: review.rating,
    comment: review.comment,
    verifiedPurchase: review.verifiedPurchase,
    moderationStatus: review.moderationStatus,
    moderationReason: review.moderationReason || '',
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}

export function sanitizeCoupon(coupon: CouponDoc) {
  const isExpired = new Date(coupon.expiresAt).getTime() < Date.now();
  const usedCount = coupon.usedBy.length;
  return {
    id: coupon.id,
    code: coupon.code,
    type: coupon.type,
    value: coupon.value,
    minOrder: coupon.minOrder,
    maxUses: coupon.maxUses,
    perUserLimit: coupon.perUserLimit ?? 1,
    description: coupon.description || '',
    usedCount,
    remainingUses: Math.max(0, coupon.maxUses - usedCount),
    expiresAt: coupon.expiresAt,
    isExpired,
    active: coupon.active,
    createdAt: coupon.createdAt,
  };
}

export function formatMonthKey(isoDate: string): string {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return '2026-01';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function formatMonthLabel(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  if (!y || !m || m < 1 || m > 12) return monthKey;
  return `${names[m - 1]} ${String(y).slice(-2)}`;
}
