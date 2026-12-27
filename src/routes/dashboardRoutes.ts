import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  verifyAdmin,
  verifyBuyer,
  verifySeller,
  verifyToken,
  type AuthenticatedRequest,
} from '../services/auth.js';
import { db } from '../models/db.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { getServerMetricsSnapshot } from '../services/monitoring.js';
import { createAndPushNotification, notifyAllAdmins } from '../services/notifications.js';
import { notifyEligiblePurchasersOfProductUpdate, reverseOrderRewards } from '../services/rewards.js';
import type { AdminActivityLogDoc, CouponDoc, UserDoc } from '../models/types.js';
import {
  generateId,
  MAX_PRODUCT_FILE_BYTES,
  PRIVATE_UPLOAD_DIR,
  resolveConfinedPath,
  roundMoney,
  sanitizeCoupon,
  sanitizeOrder,
  sanitizePayment,
  sanitizeProduct,
  sanitizeReview,
  sanitizeUrl,
  sanitizeUser,
  savePrivateProductFile,
  savePublicImageBuffer,
  slugify,
} from '../services/utils.js';
import { invalidateHomeCache } from './marketplaceRoutes.js';
import { getStripeClient } from './commerceRoutes.js';

export const dashboardRouter = express.Router();

const productUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PRODUCT_FILE_BYTES },
});

// ==================== BUYER ====================
dashboardRouter.get('/buyer/stats', verifyToken, verifyBuyer, async (req: AuthenticatedRequest, res, next) => {
  try {
    const stats = await db.getBuyerStats(req.user!._id);
    res.json(stats);
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/buyer/downloads', verifyToken, verifyBuyer, async (req: AuthenticatedRequest, res, next) => {
  try {
    const payload = await db.getBuyerDownloadLibrary(req.user!._id);
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/buyer/recently-viewed', verifyToken, verifyBuyer, async (req: AuthenticatedRequest, res, next) => {
  try {
    const entries = Array.isArray(req.user!.recentlyViewed) ? req.user!.recentlyViewed : [];
    const ids = entries.map((e) => e.productId);
    const [docs, userMap] = await Promise.all([
      db.findProductsByIds(ids),
      db.getUserMap(),
    ]);
    const docMap = new Map(docs.map((d) => [d._id, d]));
    const items = entries
      .map((entry) => {
        const doc = docMap.get(entry.productId);
        if (!doc || doc.status !== 'approved') return null;
        return {
          product: sanitizeProduct(doc, userMap.get(doc.sellerId)),
          viewedAt: entry.viewedAt,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.delete('/buyer/recently-viewed', verifyToken, verifyBuyer, async (req: AuthenticatedRequest, res, next) => {
  try {
    await db.updateUser(req.user!._id, { recentlyViewed: [] });
    res.json({ ok: true, items: [] });
  } catch (err) {
    next(err);
  }
});

// ==================== SELLER ====================
dashboardRouter.get('/seller/stats', verifyToken, verifySeller, async (req: AuthenticatedRequest, res, next) => {
  try {
    const months = Number(req.query.months) === 12 ? 12 : 6;
    const stats = await db.getSellerStats(req.user!._id, months);
    res.json(stats);
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/seller/application', verifyToken, verifySeller, async (req: AuthenticatedRequest, res) => {
  const user = req.user!;
  res.json({
    storeName: user.storeName || `${user.name} Studio`,
    storeDescription: user.storeDescription || '',
    isVerifiedSeller: Boolean(user.isVerifiedSeller),
    sellerApplication: user.sellerApplication || null,
    verification: user.verification || null,
  });
});

dashboardRouter.get('/seller/products', verifyToken, verifySeller, async (req: AuthenticatedRequest, res, next) => {
  try {
    const items = await db.listProductsBySeller(req.user!._id);
    res.json({ products: items.map((p) => sanitizeProduct(p, req.user)) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.post(
  '/seller/products',
  verifyToken,
  verifySeller,
  productUpload.fields([
    { name: 'digitalFile', maxCount: 1 },
    { name: 'thumbnailFile', maxCount: 1 },
  ]),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const files = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const digitalFile = files.digitalFile?.[0];
      const thumbnailFile = files.thumbnailFile?.[0];

      const body = req.body as Record<string, string | undefined>;
      const name = (body.name || '').trim();
      const categoryId = (body.categoryId || '').trim();
      const shortDescription = (body.shortDescription || '').trim();
      const fullDescription = (body.fullDescription || '').trim();
      const price = Number(body.price);
      const discountPriceRaw = body.discountPrice !== undefined && body.discountPrice !== '' ? Number(body.discountPrice) : null;
      const tagsRaw = (body.tags || '').trim();
      const fileTypeInput = (body.fileType || '').trim().toUpperCase();
      const fileSizeInput = (body.fileSize || '').trim();
      const previewUrlsRaw = (body.previewImages || '').trim();
      const version = (body.version || '1.0.0').trim().slice(0, 24) || '1.0.0';

      if (name.length < 3 || name.length > 120) {
        res.status(400).json({ error: 'Product name must be between 3 and 120 characters.' });
        return;
      }
      const category = await db.findCategoryById(categoryId);
      if (!category || !category.active) {
        res.status(400).json({ error: 'Please select an active category.' });
        return;
      }
      if (shortDescription.length < 15 || shortDescription.length > 260) {
        res.status(400).json({ error: 'Short description must be between 15 and 260 characters.' });
        return;
      }
      if (fullDescription.length < 40 || fullDescription.length > 6000) {
        res.status(400).json({ error: 'Full description must be between 40 and 6000 characters.' });
        return;
      }
      if (!Number.isFinite(price) || price < 1 || price > 10000) {
        res.status(400).json({ error: 'Regular price must be between $1 and $10,000.' });
        return;
      }
      let discountPrice: number | null = null;
      if (discountPriceRaw !== null) {
        if (!Number.isFinite(discountPriceRaw) || discountPriceRaw < 0.5 || discountPriceRaw >= price) {
          res.status(400).json({ error: 'Discount price must be less than the regular price and at least $0.50.' });
          return;
        }
        discountPrice = roundMoney(discountPriceRaw);
      }

      if (!digitalFile?.buffer) {
        res.status(400).json({ error: 'Please upload the digital product file (ZIP, PDF, FIG, SVG, PPTX, etc., max 25 MB).' });
        return;
      }
      const savedAsset = await savePrivateProductFile(digitalFile.buffer, digitalFile.originalname);
      if (!savedAsset) {
        res.status(400).json({ error: 'Unsupported digital file type. Upload ZIP, PDF, FIG, SKETCH, PSD, AI, SVG, PPTX, KEY, EPUB, JSON, or image assets.' });
        return;
      }

      let thumbnailUrl = sanitizeUrl(body.thumbnailUrl || '', true);
      if (thumbnailFile?.buffer) {
        const savedThumb = await savePublicImageBuffer(thumbnailFile.buffer);
        if (!savedThumb) {
          res.status(400).json({ error: 'Thumbnail must be a valid PNG, JPG, or WebP image.' });
          return;
        }
        thumbnailUrl = savedThumb.url;
      }
      if (!thumbnailUrl) {
        thumbnailUrl = 'artwork://wireframe-commerce';
      }

      const previewImages = previewUrlsRaw
        .split(/[\n,]/)
        .map((s) => sanitizeUrl(s, true))
        .filter(Boolean)
        .slice(0, 6);
      if (previewImages.length === 0) previewImages.push(thumbnailUrl);

      const tags = Array.from(
        new Set(
          tagsRaw
            .split(',')
            .map((t) => t.trim().toLowerCase())
            .filter((t) => t.length >= 2 && t.length <= 28)
        )
      ).slice(0, 12);

      const now = new Date().toISOString();
      const created = await db.createProduct({
        _id: generateId('prod'),
        sellerId: req.user!._id,
        name,
        slug: `${slugify(name)}-${Date.now().toString(36).slice(-4)}`,
        categoryId: category._id,
        categoryName: category.name,
        shortDescription,
        fullDescription,
        thumbnail: thumbnailUrl,
        previewImages,
        price: roundMoney(price),
        discountPrice,
        tags,
        fileType: (fileTypeInput || savedAsset.fileExt).slice(0, 12),
        fileSize: (fileSizeInput || savedAsset.fileSizeLabel).slice(0, 24),
        storageKey: savedAsset.storageKey,
        originalFileName: savedAsset.originalFileName,
        // Always start in pending status; sellers cannot approve their own products.
        status: 'pending',
        isFeatured: false,
        totalSales: 0,
        ratingAvg: 0,
        ratingCount: 0,
        version,
        updateNotes: [],
        createdAt: now,
        updatedAt: now,
      });

      void notifyAllAdmins({
        type: 'product_approval',
        title: `Product pending review: ${created.name}`,
        body: `${req.user!.storeName || req.user!.name} submitted "${created.name}" for approval.`,
        link: '/dashboard/admin/products',
      }).catch(() => {});

      res.status(201).json({ product: sanitizeProduct(created, req.user) });
    } catch (err) {
      next(err);
    }
  }
);

dashboardRouter.patch(
  '/seller/products/:id',
  verifyToken,
  verifySeller,
  productUpload.fields([
    { name: 'digitalFile', maxCount: 1 },
    { name: 'thumbnailFile', maxCount: 1 },
  ]),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const existing = await db.findProductById(String(req.params.id || ''));
      if (!existing || existing.sellerId !== req.user!._id) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }

      const files = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const digitalFile = files.digitalFile?.[0];
      const thumbnailFile = files.thumbnailFile?.[0];
      const body = req.body as Record<string, string | undefined>;

      const patch: Record<string, unknown> = {};
      let requiresReapproval = false;

      if (typeof body.name === 'string' && body.name.trim()) {
        const name = body.name.trim();
        if (name.length < 3 || name.length > 120) {
          res.status(400).json({ error: 'Product name must be between 3 and 120 characters.' });
          return;
        }
        if (name !== existing.name) requiresReapproval = true;
        patch.name = name;
      }
      if (typeof body.categoryId === 'string' && body.categoryId.trim()) {
        const cat = await db.findCategoryById(body.categoryId.trim());
        if (!cat || !cat.active) {
          res.status(400).json({ error: 'Please select an active category.' });
          return;
        }
        if (cat._id !== existing.categoryId) requiresReapproval = true;
        patch.categoryId = cat._id;
        patch.categoryName = cat.name;
      }
      if (body.shortDescription !== undefined) {
        const shortDesc = body.shortDescription.trim();
        if (shortDesc.length < 15 || shortDesc.length > 260) {
          res.status(400).json({ error: 'Short description must be between 15 and 260 characters.' });
          return;
        }
        patch.shortDescription = shortDesc;
      }
      if (body.fullDescription !== undefined) {
        const fullDesc = body.fullDescription.trim();
        if (fullDesc.length < 40 || fullDesc.length > 6000) {
          res.status(400).json({ error: 'Full description must be between 40 and 6000 characters.' });
          return;
        }
        patch.fullDescription = fullDesc;
      }
      if (body.price !== undefined && body.price !== '') {
        const price = Number(body.price);
        if (!Number.isFinite(price) || price < 1 || price > 10000) {
          res.status(400).json({ error: 'Regular price must be between $1 and $10,000.' });
          return;
        }
        patch.price = roundMoney(price);
      }
      if (body.discountPrice !== undefined) {
        if (body.discountPrice === '') {
          patch.discountPrice = null;
        } else {
          const dp = Number(body.discountPrice);
          const effectivePrice = typeof patch.price === 'number' ? patch.price : existing.price;
          if (!Number.isFinite(dp) || dp < 0.5 || dp >= effectivePrice) {
            res.status(400).json({ error: 'Discount price must be less than regular price.' });
            return;
          }
          patch.discountPrice = roundMoney(dp);
        }
      }
      if (typeof body.tags === 'string') {
        patch.tags = Array.from(
          new Set(
            body.tags
              .split(',')
              .map((t) => t.trim().toLowerCase())
              .filter((t) => t.length >= 2 && t.length <= 28)
          )
        ).slice(0, 12);
      }
      if (typeof body.fileType === 'string' && body.fileType.trim()) {
        patch.fileType = body.fileType.trim().toUpperCase().slice(0, 12);
      }
      if (typeof body.fileSize === 'string' && body.fileSize.trim()) {
        patch.fileSize = body.fileSize.trim().slice(0, 24);
      }
      if (typeof body.thumbnailUrl === 'string' && body.thumbnailUrl.trim()) {
        const clean = sanitizeUrl(body.thumbnailUrl, true);
        if (clean) patch.thumbnail = clean;
      }
      if (thumbnailFile?.buffer) {
        const savedThumb = await savePublicImageBuffer(thumbnailFile.buffer);
        if (!savedThumb) {
          res.status(400).json({ error: 'Thumbnail must be a valid PNG, JPG, or WebP image.' });
          return;
        }
        patch.thumbnail = savedThumb.url;
      }
      if (typeof body.previewImages === 'string') {
        const previews = body.previewImages
          .split(/[\n,]/)
          .map((s) => sanitizeUrl(s, true))
          .filter(Boolean)
          .slice(0, 6);
        if (previews.length > 0) patch.previewImages = previews;
      }
      if (digitalFile?.buffer) {
        const savedAsset = await savePrivateProductFile(digitalFile.buffer, digitalFile.originalname);
        if (!savedAsset) {
          res.status(400).json({ error: 'Unsupported digital file type.' });
          return;
        }
        const resolvedSize = body.fileSize?.trim() || savedAsset.fileSizeLabel;
        const resolvedType = body.fileType?.trim().toUpperCase() || savedAsset.fileExt;
        // Stage replacement files for approved products so existing paid buyers never download unapproved files.
        if (existing.status === 'approved' && existing.storageKey) {
          patch.pendingFile = {
            storageKey: savedAsset.storageKey,
            originalFileName: savedAsset.originalFileName,
            fileSize: resolvedSize,
            fileType: resolvedType,
            uploadedAt: new Date().toISOString(),
          };
        } else {
          patch.storageKey = savedAsset.storageKey;
          patch.originalFileName = savedAsset.originalFileName;
          patch.fileSize = resolvedSize;
          patch.fileType = resolvedType;
          patch.pendingFile = null;
        }
        requiresReapproval = true;
      }

      // Optional 5: Product update notification version bump & changelog
      const nextVersion = typeof body.version === 'string' ? body.version.trim().slice(0, 24) : '';
      const updateNote = typeof body.updateNote === 'string' ? body.updateNote.trim().slice(0, 400) : '';
      if (nextVersion && nextVersion !== existing.version) {
        if (!/^[0-9]+(\.[0-9A-Za-z-]+){0,3}$/.test(nextVersion)) {
          res.status(400).json({ error: 'Enter a valid version number (e.g. 1.2.0 or 2.0).' });
          return;
        }
        patch.version = nextVersion;
        patch.updateNotes = [
          {
            version: nextVersion,
            note: updateNote || `Updated to version ${nextVersion}.`,
            updatedAt: new Date().toISOString(),
          },
          ...(existing.updateNotes || []),
        ].slice(0, 15);
      }

      if (body.archive === 'true') {
        patch.status = 'archived';
        patch.isFeatured = false;
      } else if (body.restore === 'true' && existing.status === 'archived') {
        // Restoring an archived listing always routes through Admin review, never direct self-approval.
        patch.status = 'pending';
        patch.rejectionReason = '';
      } else if (existing.status === 'rejected' || (requiresReapproval && existing.status === 'approved')) {
        patch.status = 'pending';
        patch.rejectionReason = '';
      }

      const updated = (await db.updateProduct(existing._id, patch))!;
      invalidateHomeCache();
      if (
        nextVersion &&
        nextVersion !== existing.version &&
        updated.status === 'approved'
      ) {
        void notifyEligiblePurchasersOfProductUpdate(updated, nextVersion, updateNote).catch(() => {});
      }
      res.json({ product: sanitizeProduct(updated, req.user), sentForReview: patch.status === 'pending' });
    } catch (err) {
      next(err);
    }
  }
);

dashboardRouter.delete('/seller/products/:id', verifyToken, verifySeller, async (req: AuthenticatedRequest, res, next) => {
  try {
    const existing = await db.findProductById(String(req.params.id || ''));
    if (!existing || existing.sellerId !== req.user!._id) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    if (existing.totalSales > 0) {
      const archived = (await db.updateProduct(existing._id, { status: 'archived' }))!;
      invalidateHomeCache();
      res.json({ archived: true, product: sanitizeProduct(archived, req.user), message: 'Product has existing purchases and was archived instead of permanently deleted.' });
      return;
    }
    if (existing.storageKey && !existing.storageKey.startsWith('seed_')) {
      const target = resolveConfinedPath(PRIVATE_UPLOAD_DIR, existing.storageKey);
      if (target && fs.existsSync(target)) fs.unlinkSync(target);
    }
    await db.deleteProduct(existing._id);
    invalidateHomeCache();
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.post(
  '/seller/products/:id/versions',
  verifyToken,
  verifySeller,
  productUpload.single('digitalFile'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const existing = await db.findProductById(String(req.params.id || ''));
      if (!existing || existing.sellerId !== req.user!._id) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      const body = req.body as Record<string, string | undefined>;
      const version = (body.version || '').trim().slice(0, 24);
      const note = (body.note || '').trim().slice(0, 400);
      if (!version || !/^[0-9]+(\.[0-9A-Za-z-]+){0,3}$/.test(version)) {
        res.status(400).json({ error: 'Enter a valid version number (e.g. 1.2.0 or 2.0).' });
        return;
      }
      if (note.length < 5) {
        res.status(400).json({ error: 'Release note must be at least 5 characters.' });
        return;
      }

      const patch: Record<string, unknown> = {
        version,
        updateNotes: [
          { version, note, updatedAt: new Date().toISOString() },
          ...(existing.updateNotes || []),
        ].slice(0, 20),
      };

      let sentForReview = false;
      if (req.file?.buffer) {
        const savedAsset = await savePrivateProductFile(req.file.buffer, req.file.originalname);
        if (!savedAsset) {
          res.status(400).json({ error: 'Unsupported digital file type.' });
          return;
        }
        // Replacing the downloadable package requires Admin re-approval for buyer safety.
        if (existing.status === 'approved' && existing.storageKey) {
          patch.pendingFile = {
            storageKey: savedAsset.storageKey,
            originalFileName: savedAsset.originalFileName,
            fileSize: savedAsset.fileSizeLabel,
            fileType: savedAsset.fileExt,
            uploadedAt: new Date().toISOString(),
          };
          patch.status = 'pending';
          patch.rejectionReason = '';
          sentForReview = true;
        } else {
          patch.storageKey = savedAsset.storageKey;
          patch.originalFileName = savedAsset.originalFileName;
          patch.fileSize = savedAsset.fileSizeLabel;
          patch.fileType = savedAsset.fileExt;
          patch.pendingFile = null;
        }
      }

      const updated = (await db.updateProduct(existing._id, patch))!;
      invalidateHomeCache();
      let notifiedBuyersCount = 0;
      if (!sentForReview && updated.status === 'approved') {
        notifiedBuyersCount = await notifyEligiblePurchasersOfProductUpdate(updated, version, note);
      }
      res.status(201).json({
        product: sanitizeProduct(updated, req.user),
        sentForReview,
        notifiedBuyersCount,
      });
    } catch (err) {
      next(err);
    }
  }
);

dashboardRouter.get('/seller/sales', verifyToken, verifySeller, async (req: AuthenticatedRequest, res, next) => {
  try {
    const sellerId = req.user!._id;
    const orders = await db.listPaidOrdersBySeller(sellerId);
    const sales = [];
    for (const order of orders) {
      // Defensive check: strictly include verified paid orders only.
      if (order.paymentStatus !== 'paid') continue;
      for (const item of order.items) {
        if (item.sellerId !== sellerId) continue;
        const grossSale = roundMoney(item.lineTotal);
        const commission = roundMoney(grossSale * 0.1);
        const netEarnings = roundMoney(grossSale - commission);
        sales.push({
          orderId: order._id,
          orderNumber: order.orderNumber,
          buyerName: order.buyerName,
          buyerEmail: order.buyerEmail,
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          grossSale,
          commission,
          netEarnings,
          purchaseDate: order.createdAt,
        });
      }
    }
    res.json({ sales });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/seller/report', verifyToken, verifySeller, async (req: AuthenticatedRequest, res, next) => {
  try {
    const seller = req.user!;
    const months = Number(req.query.months) === 12 ? 12 : 6;
    const [stats, orders] = await Promise.all([
      db.getSellerStats(seller._id, months),
      db.listPaidOrdersBySeller(seller._id),
    ]);
    const sales = [];
    for (const order of orders) {
      if (order.paymentStatus !== 'paid') continue;
      for (const item of order.items) {
        if (item.sellerId !== seller._id) continue;
        const grossSale = roundMoney(item.lineTotal);
        const commission = roundMoney(grossSale * 0.1);
        const netEarnings = roundMoney(grossSale - commission);
        sales.push({
          orderId: order._id,
          orderNumber: order.orderNumber,
          buyerName: order.buyerName,
          buyerEmail: order.buyerEmail,
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          grossSale,
          commission,
          netEarnings,
          purchaseDate: order.createdAt,
        });
      }
    }
    res.json({
      generatedAt: new Date().toISOString(),
      monthsWindow: months,
      commissionRate: 0.1,
      sellerShareRate: 0.9,
      seller: {
        id: seller._id,
        name: seller.name,
        storeName: seller.storeName || `${seller.name} Studio`,
        isVerifiedSeller: Boolean(seller.isVerifiedSeller),
      },
      stats,
      recentSales: sales.slice(0, 100),
    });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/seller/reviews', verifyToken, verifySeller, async (req: AuthenticatedRequest, res, next) => {
  try {
    const productIdFilter = typeof req.query.productId === 'string' ? req.query.productId : '';
    const ratingFilter = req.query.rating ? Number(req.query.rating) : 0;
    const reviews = await db.listReviewsBySeller(req.user!._id, true);
    const mine = reviews
      .filter((r) => !productIdFilter || r.productId === productIdFilter)
      .filter((r) => !ratingFilter || r.rating === ratingFilter)
      .map((r) => sanitizeReview(r));
    res.json({ reviews: mine });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.post('/seller/verification', verifyToken, verifySeller, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      website: z.string().trim().min(4).max(300),
      businessNote: z.string().trim().min(15, 'Provide a brief description of your studio or identity (15+ chars).').max(600),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid verification request.' });
      return;
    }
    const safeWebsite = sanitizeUrl(parsed.data.website);
    if (!safeWebsite) {
      res.status(400).json({ error: 'Website URL must start with https:// or http://.' });
      return;
    }
    const user = req.user!;
    if (user.isVerifiedSeller || user.verification?.status === 'pending') {
      res.status(409).json({ error: 'Verification is already approved or pending review.' });
      return;
    }
    const verification = {
      status: 'pending' as const,
      website: safeWebsite,
      businessNote: parsed.data.businessNote,
      submittedAt: new Date().toISOString(),
    };
    const updated = (await db.updateUser(user._id, { verification }))!;
    res.status(201).json({ user: sanitizeUser(updated) });
  } catch (err) {
    next(err);
  }
});

// ==================== ADMIN ====================
async function logAdminAction(
  admin: UserDoc,
  action: string,
  targetType: AdminActivityLogDoc['targetType'],
  targetId: string,
  summary: string,
  metadata?: Record<string, string | number | boolean | null>
): Promise<void> {
  try {
    await db.appendActivityLog({
      id: generateId('act'),
      adminId: admin._id,
      adminName: admin.name,
      adminEmail: admin.email,
      action,
      targetType,
      targetId,
      summary,
      ...(metadata ? { metadata } : {}),
      createdAt: new Date().toISOString(),
    });
  } catch {
    // Non-fatal: audit log write failures should not crash the already-committed admin operation
  }
}

dashboardRouter.get('/admin/stats', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const months = Number(req.query.months) === 12 ? 12 : 6;
    const stats = await db.getAdminStats(months);
    res.json(stats);
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/admin/users', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const role = typeof req.query.role === 'string' ? req.query.role : '';
    const users = await db.listUsers();
    const filtered = users
      .filter((u) => !role || role === 'all' || u.role === role)
      .filter((u) => !q || u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
      .map((u) => sanitizeUser(u));
    res.json({ users: filtered });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/users/:id/role', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({ role: z.enum(['buyer', 'seller', 'admin']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Role must be buyer, seller, or admin.' });
      return;
    }
    const target = await db.findUserById(String(req.params.id || ''));
    if (!target) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    if (target._id === req.user!._id && parsed.data.role !== 'admin') {
      res.status(400).json({ error: 'You cannot remove your own administrator role.' });
      return;
    }
    if (target.role === 'admin' && parsed.data.role !== 'admin') {
      const activeAdmins = await db.countActiveAdmins();
      if (activeAdmins <= 1 && target.status === 'active') {
        res.status(400).json({ error: 'Cannot demote the only active administrator account.' });
        return;
      }
    }
    const patch: Record<string, unknown> = { role: parsed.data.role };
    if (parsed.data.role !== target.role) {
      patch.tokenVersion = (target.tokenVersion ?? 0) + 1;
    }
    if (parsed.data.role === 'seller' && !target.storeName) {
      patch.storeName = target.sellerApplication?.storeName || `${target.name} Studio`;
    }
    const updated = (await db.updateUser(target._id, patch))!;
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      'user.role_updated',
      'user',
      target._id,
      `Changed ${target.name}'s role from ${target.role} to ${parsed.data.role}.`,
      { previousRole: target.role, nextRole: parsed.data.role }
    );
    res.json({ user: sanitizeUser(updated) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/users/:id/status', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({ status: z.enum(['active', 'blocked']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Status must be active or blocked.' });
      return;
    }
    const target = await db.findUserById(String(req.params.id || ''));
    if (!target) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    if (target._id === req.user!._id && parsed.data.status === 'blocked') {
      res.status(400).json({ error: 'You cannot block your own administrator account.' });
      return;
    }
    if (target.role === 'admin' && parsed.data.status === 'blocked') {
      const activeAdmins = await db.countActiveAdmins();
      if (activeAdmins <= 1 && target.status === 'active') {
        res.status(400).json({ error: 'Cannot block the only active administrator account.' });
        return;
      }
    }
    const patch: Record<string, unknown> = { status: parsed.data.status };
    if (parsed.data.status !== target.status) {
      patch.tokenVersion = (target.tokenVersion ?? 0) + 1;
    }
    const updated = (await db.updateUser(target._id, patch))!;
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      parsed.data.status === 'blocked' ? 'user.blocked' : 'user.unblocked',
      'user',
      target._id,
      `${parsed.data.status === 'blocked' ? 'Blocked' : 'Unblocked'} account for ${target.name} (${target.email}).`,
      { previousStatus: target.status, nextStatus: parsed.data.status }
    );
    res.json({ user: sanitizeUser(updated) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/admin/seller-applications', verifyToken, verifyAdmin, async (_req, res, next) => {
  try {
    const users = await db.listUsers();
    const applications = users
      .filter((u) => Boolean(u.sellerApplication))
      .map((u) => sanitizeUser(u))
      .sort((a, b) => (b.sellerApplication?.submittedAt || '').localeCompare(a.sellerApplication?.submittedAt || ''));
    const verifications = users
      .filter((u) => Boolean(u.verification))
      .map((u) => sanitizeUser(u))
      .sort((a, b) => (b.verification?.submittedAt || '').localeCompare(a.verification?.submittedAt || ''));
    res.json({ applications, verifications });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/seller-applications/:userId', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      decision: z.enum(['approve', 'reject']),
      rejectionReason: z.string().trim().max(400).optional().default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid decision.' });
      return;
    }
    const user = await db.findUserById(String(req.params.userId || ''));
    if (!user || !user.sellerApplication) {
      res.status(404).json({ error: 'Seller application not found.' });
      return;
    }
    if (parsed.data.decision === 'reject' && parsed.data.rejectionReason.length < 5) {
      res.status(400).json({ error: 'Please provide a brief rejection reason.' });
      return;
    }
    const now = new Date().toISOString();
    const nextApp = {
      ...user.sellerApplication,
      status: parsed.data.decision === 'approve' ? ('approved' as const) : ('rejected' as const),
      reviewedAt: now,
      rejectionReason: parsed.data.decision === 'reject' ? parsed.data.rejectionReason : '',
    };
    const patch: Record<string, unknown> = { sellerApplication: nextApp };
    if (parsed.data.decision === 'approve') {
      patch.role = 'seller';
      patch.storeName = user.sellerApplication.storeName;
      patch.storeDescription = user.sellerApplication.storeDescription;
      patch.tokenVersion = (user.tokenVersion ?? 0) + 1;
    }
    const updated = (await db.updateUser(user._id, patch))!;
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      parsed.data.decision === 'approve' ? 'seller_app.approved' : 'seller_app.rejected',
      'seller_application',
      user._id,
      `${parsed.data.decision === 'approve' ? 'Approved' : 'Rejected'} seller application for "${user.sellerApplication.storeName}" (${user.email}).`,
      parsed.data.decision === 'reject' ? { reason: parsed.data.rejectionReason } : undefined
    );
    void createAndPushNotification({
      userId: user._id,
      type: 'seller_application',
      title:
        parsed.data.decision === 'approve'
          ? 'Your seller application was approved!'
          : 'Update on your seller application',
      body:
        parsed.data.decision === 'approve'
          ? `Congratulations! "${user.sellerApplication.storeName}" is now an approved PixelMart Seller Studio. Sign in again to access your studio.`
          : `Your application for "${user.sellerApplication.storeName}" was not approved. Reason: ${parsed.data.rejectionReason}`,
      link: parsed.data.decision === 'approve' ? '/dashboard/seller' : '/become-a-seller',
      sendEmail: true,
    }).catch(() => {});
    res.json({ user: sanitizeUser(updated) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/verifications/:userId', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      decision: z.enum(['approve', 'reject']),
      rejectionReason: z.string().trim().max(400).optional().default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid decision.' });
      return;
    }
    const user = await db.findUserById(String(req.params.userId || ''));
    if (!user || !user.verification) {
      res.status(404).json({ error: 'Verification request not found.' });
      return;
    }
    if (parsed.data.decision === 'reject' && parsed.data.rejectionReason.length < 5) {
      res.status(400).json({ error: 'Please provide a brief rejection reason (at least 5 characters).' });
      return;
    }
    const now = new Date().toISOString();
    const nextVer = {
      ...user.verification,
      status: parsed.data.decision === 'approve' ? ('approved' as const) : ('rejected' as const),
      reviewedAt: now,
      rejectionReason: parsed.data.decision === 'reject' ? parsed.data.rejectionReason : '',
    };
    const updated = (await db.updateUser(user._id, {
      verification: nextVer,
      isVerifiedSeller: parsed.data.decision === 'approve',
    }))!;
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      parsed.data.decision === 'approve' ? 'verification.approved' : 'verification.rejected',
      'verification',
      user._id,
      `${parsed.data.decision === 'approve' ? 'Granted verified badge to' : 'Rejected verification for'} ${user.storeName || user.name}.`,
      parsed.data.decision === 'reject' ? { reason: parsed.data.rejectionReason } : undefined
    );
    void createAndPushNotification({
      userId: user._id,
      type: 'seller_application',
      title:
        parsed.data.decision === 'approve'
          ? 'Verified Seller badge granted'
          : 'Seller verification update',
      body:
        parsed.data.decision === 'approve'
          ? `Your store "${user.storeName || user.name}" is now a Verified PixelMart Seller.`
          : `Your verification request was declined. Reason: ${parsed.data.rejectionReason}`,
      link: '/dashboard/seller/profile',
      sendEmail: true,
    }).catch(() => {});
    res.json({ user: sanitizeUser(updated) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/admin/products', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const [products, userMap] = await Promise.all([db.listAllProducts(), db.getUserMap()]);
    const filtered = products
      .filter((p) => !status || status === 'all' || p.status === status)
      .map((p) => sanitizeProduct(p, userMap.get(p.sellerId)));
    res.json({ products: filtered });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/products/:id/status', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      status: z.enum(['approved', 'rejected', 'archived', 'pending']),
      rejectionReason: z.string().trim().max(500).optional().default(''),
      isFeatured: z.boolean().optional(),
      featuredUntil: z.string().nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid status payload.' });
      return;
    }
    if (parsed.data.status === 'rejected' && parsed.data.rejectionReason.length < 6) {
      res.status(400).json({ error: 'A rejection reason (at least 6 characters) is required when rejecting a product.' });
      return;
    }
    const existing = await db.findProductById(String(req.params.id || ''));
    if (!existing) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    const patch: Record<string, unknown> = {
      status: parsed.data.status,
      rejectionReason: parsed.data.status === 'rejected' ? parsed.data.rejectionReason : '',
    };
    if (parsed.data.status === 'approved' && existing.pendingFile) {
      patch.storageKey = existing.pendingFile.storageKey;
      patch.originalFileName = existing.pendingFile.originalFileName;
      patch.fileSize = existing.pendingFile.fileSize;
      patch.fileType = existing.pendingFile.fileType;
      patch.pendingFile = null;
    }
    if (typeof parsed.data.isFeatured === 'boolean') {
      patch.isFeatured = parsed.data.isFeatured;
      if (!parsed.data.isFeatured) patch.featuredUntil = null;
    }
    if (parsed.data.featuredUntil !== undefined) {
      if (parsed.data.featuredUntil === null || parsed.data.featuredUntil === '') {
        patch.featuredUntil = null;
      } else {
        const dt = new Date(parsed.data.featuredUntil);
        if (Number.isNaN(dt.getTime())) {
          res.status(400).json({ error: 'Invalid featured expiry date.' });
          return;
        }
        patch.featuredUntil = dt.toISOString();
      }
    }
    const updated = (await db.updateProduct(existing._id, patch))!;
    const seller = await db.findUserById(updated.sellerId);
    invalidateHomeCache();
    const isFeaturedToggleOnly =
      typeof parsed.data.isFeatured === 'boolean' &&
      (parsed.data.isFeatured !== existing.isFeatured || parsed.data.featuredUntil !== undefined) &&
      parsed.data.status === existing.status;
    await logAdminAction(
      req.user!,
      isFeaturedToggleOnly
        ? parsed.data.isFeatured
          ? 'product.featured'
          : 'product.unfeatured'
        : `product.${parsed.data.status}`,
      'product',
      existing._id,
      isFeaturedToggleOnly
        ? `${parsed.data.isFeatured ? 'Featured' : 'Unfeatured'} product "${existing.name}"${
            updated.featuredUntil ? ` until ${updated.featuredUntil.slice(0, 10)}` : ''
          }.`
        : `Updated product "${existing.name}" status from ${existing.status} to ${parsed.data.status}.`,
      parsed.data.status === 'rejected' ? { reason: parsed.data.rejectionReason } : undefined
    );
    if (!isFeaturedToggleOnly && parsed.data.status !== existing.status) {
      const statusLabel = parsed.data.status;
      void createAndPushNotification({
        userId: updated.sellerId,
        type: 'product_approval',
        title: `Product "${updated.name}" ${statusLabel}`,
        body:
          statusLabel === 'approved'
            ? `Great news! "${updated.name}" is now live in the PixelMart marketplace.`
            : statusLabel === 'rejected'
              ? `"${updated.name}" requires updates before approval. Reason: ${parsed.data.rejectionReason}`
              : `"${updated.name}" status was updated to ${statusLabel}.`,
        link: '/dashboard/seller/products',
        sendEmail: statusLabel === 'approved' || statusLabel === 'rejected',
      }).catch(() => {});

      // Notify eligible purchasers when an updated version of an already-purchased product is approved
      if (statusLabel === 'approved' && existing.status === 'pending' && updated.totalSales > 0) {
        const latestNote = updated.updateNotes?.[0]?.note || 'A verified update is now ready to download.';
        void notifyEligiblePurchasersOfProductUpdate(updated, updated.version, latestNote).catch(() => {});
      }
    }
    res.json({ product: sanitizeProduct(updated, seller) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.delete('/admin/products/:id', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const existing = await db.findProductById(String(req.params.id || ''));
    if (!existing) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    if (existing.totalSales > 0) {
      const archived = (await db.updateProduct(existing._id, { status: 'archived', isFeatured: false }))!;
      invalidateHomeCache();
      await logAdminAction(
        req.user!,
        'product.archived',
        'product',
        existing._id,
        `Archived "${existing.name}" instead of deleting because it has ${existing.totalSales} paid sale(s).`
      );
      res.json({
        archived: true,
        product: sanitizeProduct(archived),
        message: 'Product has existing purchases and was archived to preserve buyer downloads.',
      });
      return;
    }
    if (existing.storageKey && !existing.storageKey.startsWith('seed_')) {
      const target = resolveConfinedPath(PRIVATE_UPLOAD_DIR, existing.storageKey);
      if (target && fs.existsSync(target)) fs.unlinkSync(target);
    }
    await db.deleteProduct(existing._id);
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      'product.deleted',
      'product',
      existing._id,
      `Deleted product "${existing.name}".`
    );
    res.json({ ok: true, deleted: true });
  } catch (err) {
    next(err);
  }
});

// Note: Admins can monitor orders only; they cannot manually mark unverified orders as paid.
dashboardRouter.get('/admin/orders', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const [orders, products] = await Promise.all([db.listOrders(), db.listAllProducts()]);
    const prodMap = new Map(products.map((p) => [p._id, p]));
    const filtered = orders
      .filter((o) => !status || status === 'all' || o.orderStatus === status)
      .filter(
        (o) =>
          !q ||
          o.orderNumber.toLowerCase().includes(q) ||
          o._id.toLowerCase().includes(q) ||
          o.buyerEmail.toLowerCase().includes(q)
      )
      .map((o) => sanitizeOrder(o, prodMap));
    res.json({ orders: filtered });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/admin/payments', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const payments = await db.listPayments();
    const filtered = payments
      .filter((p) => !status || status === 'all' || p.status === status)
      .filter((p) => !q || p.transactionId.toLowerCase().includes(q) || p.orderNumber.toLowerCase().includes(q))
      .map((p) => sanitizePayment(p));
    res.json({ payments: filtered });
  } catch (err) {
    next(err);
  }
});

// ---------- ADMIN REFUND WORKFLOW ----------
dashboardRouter.get('/admin/refunds', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const statusParam = typeof req.query.status === 'string' ? req.query.status : 'all';
    const validStatus =
      statusParam === 'pending' || statusParam === 'approved' || statusParam === 'rejected'
        ? statusParam
        : undefined;
    const [orders, products] = await Promise.all([
      db.listOrdersWithRefundRequests(validStatus),
      db.listAllProducts(),
    ]);
    const prodMap = new Map(products.map((p) => [p._id, p]));
    const refunds = await Promise.all(
      orders.map(async (order) => {
        const payment = await db.findPaymentByOrderId(order._id);
        return {
          order: sanitizeOrder(order, prodMap),
          payment: payment ? sanitizePayment(payment) : null,
        };
      })
    );
    res.json({ refunds });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/refunds/:orderId', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      decision: z.enum(['approve', 'reject']),
      adminNote: z.string().trim().max(400).optional().default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid refund decision.' });
      return;
    }

    const orderId = String(req.params.orderId || '');
    const order = await db.findOrderById(orderId);
    if (!order || !order.refundRequest) {
      res.status(404).json({ error: 'Refund request not found.' });
      return;
    }
    if (order.refundRequest.status !== 'pending') {
      res.status(409).json({ error: `This refund request has already been ${order.refundRequest.status}.` });
      return;
    }

    const now = new Date().toISOString();
    if (parsed.data.decision === 'reject') {
      if (parsed.data.adminNote.length < 5) {
        res.status(400).json({ error: 'Please enter a rejection note (at least 5 characters) visible to the buyer.' });
        return;
      }
      const nextRefundReq = {
        ...order.refundRequest,
        status: 'rejected' as const,
        reviewedAt: now,
        reviewedBy: req.user!.name,
        adminNote: parsed.data.adminNote,
      };
      const updated = (await db.updateOrder(order._id, { refundRequest: nextRefundReq }))!;
      const payment = await db.findPaymentByOrderId(order._id);
      await logAdminAction(
        req.user!,
        'refund.rejected',
        'refund',
        order._id,
        `Rejected refund request for order ${order.orderNumber} (${order.buyerEmail}).`,
        { reason: parsed.data.adminNote }
      );
      void createAndPushNotification({
        userId: order.buyerId,
        type: 'order_status',
        title: `Refund update for ${order.orderNumber}`,
        body: `Your refund request was declined. Note: ${parsed.data.adminNote}`,
        link: '/dashboard/buyer/purchases',
        sendEmail: true,
      }).catch(() => {});
      res.json({
        order: sanitizeOrder(updated),
        payment: payment ? sanitizePayment(payment) : null,
      });
      return;
    }

    // Approve refund: only paid orders can be refunded
    if (order.paymentStatus !== 'paid') {
      res.status(409).json({ error: 'Only verified paid orders can be refunded.' });
      return;
    }

    const payment = await db.findPaymentByOrderId(order._id);
    if (!payment) {
      res.status(404).json({ error: 'Payment record for this order was not found.' });
      return;
    }

    let refundRef = `sbx_refund_${crypto.randomBytes(5).toString('hex')}`;
    let refundNote = `Approved by admin ${req.user!.name} in server-signed sandbox mode.`;

    if (payment.gateway === 'stripe') {
      const stripe = getStripeClient();
      if (!stripe) {
        res.status(503).json({
          error: 'Stripe is not configured on the server. Set STRIPE_SECRET_KEY to issue live Stripe refunds.',
        });
        return;
      }
      if (!payment.gatewayPaymentIntentId) {
        res.status(409).json({
          error: 'No Stripe PaymentIntent ID is attached to this payment. Reconcile in the Stripe Dashboard.',
        });
        return;
      }
      const stripeRefund = await stripe.refunds.create(
        {
          payment_intent: payment.gatewayPaymentIntentId,
          reason: 'requested_by_customer',
          metadata: { orderId: order._id, orderNumber: order.orderNumber },
        },
        { idempotencyKey: `refund_${order._id}` }
      );
      if (stripeRefund.status !== 'succeeded' && stripeRefund.status !== 'pending') {
        res.status(400).json({ error: `Stripe refund could not be completed (status: ${stripeRefund.status}).` });
        return;
      }
      refundRef = stripeRefund.id;
      refundNote = `Stripe refund ${stripeRefund.id} (${stripeRefund.status}) issued by admin ${req.user!.name}.`;
    }

    const nextRefundReq = {
      ...order.refundRequest,
      status: 'approved' as const,
      reviewedAt: now,
      reviewedBy: req.user!.name,
      adminNote: parsed.data.adminNote || 'Refund approved and processed.',
      refundReference: refundRef,
    };

    const { order: updatedOrder, transitioned } = await db.markOrderRefundedIfPaid(order._id, nextRefundReq);
    if (!updatedOrder) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    const updatedPayment = await db.updatePayment(payment._id, {
      status: 'refunded',
      stripeRefundId: refundRef,
      refundedAmount: roundMoney(order.totalAmount),
      refundedAt: now,
      validationDetails: {
        ...payment.validationDetails,
        reference: refundRef,
        note: refundNote,
      },
    });

    if (transitioned) {
      await reverseOrderRewards(order);
      for (const item of order.items) {
        await db.decrementProductSales(item.productId, item.quantity);
      }
      invalidateHomeCache();
      await logAdminAction(
        req.user!,
        'refund.approved',
        'refund',
        order._id,
        `Approved refund of $${roundMoney(order.totalAmount).toFixed(2)} for order ${order.orderNumber} (${order.buyerEmail}). Ref: ${refundRef}.`,
        {
          amount: roundMoney(order.totalAmount),
          refundReference: refundRef,
          gateway: payment.gateway,
        }
      );
      void createAndPushNotification({
        userId: order.buyerId,
        type: 'order_status',
        title: `Refund approved: ${order.orderNumber}`,
        body: `Your refund of $${roundMoney(order.totalAmount).toFixed(2)} has been approved. Ref: ${refundRef}.`,
        link: '/dashboard/buyer/purchases',
        sendEmail: true,
      }).catch(() => {});
    }

    res.json({
      order: sanitizeOrder(updatedOrder),
      payment: updatedPayment ? sanitizePayment(updatedPayment) : null,
      idempotent: !transitioned,
    });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.get('/admin/reviews', verifyToken, verifyAdmin, async (_req, res, next) => {
  try {
    const reviews = await db.listReviews(false);
    res.json({ reviews: reviews.map((r) => sanitizeReview(r)) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/reviews/:id/remove', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      reason: z.string().trim().min(5, 'A moderation reason (at least 5 characters) is required.').max(400),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Moderation reason required.' });
      return;
    }
    const review = await db.findReviewById(String(req.params.id || ''));
    if (!review) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }
    const updated = (await db.updateReview(review._id, {
      moderationStatus: 'removed',
      moderationReason: parsed.data.reason,
    }))!;
    await db.recalculateProductRating(review.productId);
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      'review.removed',
      'review',
      review._id,
      `Removed review by ${review.buyerName} on "${review.productName}".`,
      { reason: parsed.data.reason }
    );
    res.json({ review: sanitizeReview(updated) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/reviews/:id/restore', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const review = await db.findReviewById(String(req.params.id || ''));
    if (!review) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }
    const updated = (await db.updateReview(review._id, {
      moderationStatus: 'active',
      moderationReason: '',
    }))!;
    await db.recalculateProductRating(review.productId);
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      'review.restored',
      'review',
      review._id,
      `Restored review by ${review.buyerName} on "${review.productName}".`
    );
    res.json({ review: sanitizeReview(updated) });
  } catch (err) {
    next(err);
  }
});

// ---------- ADMIN CATEGORY MANAGEMENT ----------
dashboardRouter.get('/admin/categories', verifyToken, verifyAdmin, async (_req, res, next) => {
  try {
    const [categories, counts] = await Promise.all([
      db.listCategories(false),
      db.countProductsByCategory(),
    ]);
    res.json({
      categories: categories.map((c) => {
        const entry = counts.get(c._id) || { total: 0, approved: 0 };
        return {
          id: c._id,
          name: c.name,
          slug: c.slug,
          description: c.description,
          active: c.active,
          createdAt: c.createdAt,
          productCount: entry.total,
          approvedCount: entry.approved,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.post('/admin/categories', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      name: z.string().trim().min(2, 'Category name must be at least 2 characters.').max(60),
      description: z.string().trim().max(240).optional().default(''),
      active: z.boolean().optional().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid category.' });
      return;
    }
    const slug = slugify(parsed.data.name);
    if (!slug) {
      res.status(400).json({ error: 'Category name must include letters or numbers.' });
      return;
    }
    const existingSlug = await db.findCategoryBySlug(slug);
    if (existingSlug) {
      res.status(409).json({ error: 'A category with this name already exists.' });
      return;
    }
    const created = await db.createCategory({
      name: parsed.data.name,
      slug,
      description: parsed.data.description,
      active: parsed.data.active,
    });
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      'category.created',
      'category',
      created._id,
      `Created category "${created.name}" (${created.active ? 'active' : 'inactive'}).`
    );
    res.status(201).json({
      category: {
        id: created._id,
        name: created.name,
        slug: created.slug,
        description: created.description,
        active: created.active,
        createdAt: created.createdAt,
        productCount: 0,
        approvedCount: 0,
      },
    });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/categories/:id', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const id = String(req.params.id || '');
    const existing = await db.findCategoryById(id);
    if (!existing) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }
    const schema = z.object({
      name: z.string().trim().min(2).max(60).optional(),
      description: z.string().trim().max(240).optional(),
      active: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid category update.' });
      return;
    }
    const patch: { name?: string; slug?: string; description?: string; active?: boolean } = {};
    if (typeof parsed.data.name === 'string') {
      const nextSlug = slugify(parsed.data.name);
      if (!nextSlug) {
        res.status(400).json({ error: 'Category name must include letters or numbers.' });
        return;
      }
      const conflict = await db.findCategoryBySlug(nextSlug);
      if (conflict && conflict._id !== id) {
        res.status(409).json({ error: 'Another category already uses this name.' });
        return;
      }
      patch.name = parsed.data.name;
      patch.slug = nextSlug;
    }
    if (typeof parsed.data.description === 'string') {
      patch.description = parsed.data.description;
    }
    if (typeof parsed.data.active === 'boolean') {
      patch.active = parsed.data.active;
    }
    const updated = await db.updateCategory(id, patch);
    if (!updated) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }
    const counts = await db.countProductsByCategory();
    const entry = counts.get(id) || { total: 0, approved: 0 };
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      'category.updated',
      'category',
      id,
      `Updated category "${updated.name}"${existing.name !== updated.name ? ` (renamed from "${existing.name}")` : ''}${existing.active !== updated.active ? ` · set ${updated.active ? 'active' : 'inactive'}` : ''}.`
    );
    res.json({
      category: {
        id: updated._id,
        name: updated.name,
        slug: updated.slug,
        description: updated.description,
        active: updated.active,
        createdAt: updated.createdAt,
        productCount: entry.total,
        approvedCount: entry.approved,
      },
    });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.delete('/admin/categories/:id', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const id = String(req.params.id || '');
    const existing = await db.findCategoryById(id);
    if (!existing) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }
    const counts = await db.countProductsByCategory();
    const productCount = counts.get(id)?.total ?? 0;
    if (productCount > 0) {
      res.status(409).json({
        error: `Cannot delete "${existing.name}" because ${productCount} product(s) belong to it. Deactivate it instead.`,
      });
      return;
    }
    await db.deleteCategory(id);
    invalidateHomeCache();
    await logAdminAction(
      req.user!,
      'category.deleted',
      'category',
      id,
      `Deleted empty category "${existing.name}".`
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------- ADMIN COUPONS (EMBEDDED IN CATEGORIES CONFIG DOC) ----------
dashboardRouter.get('/admin/coupons', verifyToken, verifyAdmin, async (_req, res, next) => {
  try {
    const coupons = await db.listCoupons();
    res.json({ coupons: coupons.map(sanitizeCoupon) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.post('/admin/coupons', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      code: z.string().trim().min(3).max(24).regex(/^[A-Za-z0-9_-]+$/, 'Code may only contain letters, numbers, dashes, or underscores.'),
      type: z.enum(['percent', 'fixed']),
      value: z.number().positive(),
      minOrder: z.number().nonnegative().default(0),
      maxUses: z.number().int().min(1).max(100000),
      perUserLimit: z.number().int().min(1).max(10).optional().default(1),
      description: z.string().trim().max(160).optional().default(''),
      expiresAt: z.string().min(4),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid coupon.' });
      return;
    }
    if (parsed.data.type === 'percent' && parsed.data.value > 90) {
      res.status(400).json({ error: 'Percentage discount cannot exceed 90%.' });
      return;
    }
    if (parsed.data.type === 'fixed' && parsed.data.value > 500) {
      res.status(400).json({ error: 'Fixed discount cannot exceed $500.' });
      return;
    }
    const expiry = new Date(parsed.data.expiresAt);
    if (Number.isNaN(expiry.getTime())) {
      res.status(400).json({ error: 'Invalid expiry date.' });
      return;
    }
    const code = parsed.data.code.toUpperCase();
    const coupons = await db.listCoupons();
    if (coupons.some((c) => c.code.toUpperCase() === code)) {
      res.status(409).json({ error: 'A coupon with this code already exists.' });
      return;
    }
    const nextCoupon: CouponDoc = {
      id: generateId('cpn'),
      code,
      type: parsed.data.type,
      value: roundMoney(parsed.data.value),
      minOrder: roundMoney(parsed.data.minOrder),
      maxUses: parsed.data.maxUses,
      perUserLimit: parsed.data.perUserLimit,
      description: parsed.data.description,
      usedBy: [],
      usedByEmails: [],
      expiresAt: expiry.toISOString(),
      active: true,
      createdAt: new Date().toISOString(),
    };
    await db.saveCoupons([nextCoupon, ...coupons]);
    await logAdminAction(
      req.user!,
      'coupon.created',
      'coupon',
      nextCoupon.id,
      `Created coupon ${nextCoupon.code} (${nextCoupon.type === 'percent' ? `${nextCoupon.value}%` : `$${nextCoupon.value}`}).`
    );
    res.status(201).json({ coupon: sanitizeCoupon(nextCoupon) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/coupons/:id', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const id = String(req.params.id || '');
    const schema = z.object({
      active: z.boolean().optional(),
      type: z.enum(['percent', 'fixed']).optional(),
      value: z.number().positive().optional(),
      minOrder: z.number().nonnegative().optional(),
      maxUses: z.number().int().min(1).max(100000).optional(),
      perUserLimit: z.number().int().min(1).max(10).optional(),
      description: z.string().trim().max(160).optional(),
      expiresAt: z.string().min(4).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid coupon update.' });
      return;
    }
    const coupons = await db.listCoupons();
    const idx = coupons.findIndex((c) => c.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Coupon not found.' });
      return;
    }
    const current = coupons[idx];
    const nextType = parsed.data.type ?? current.type;
    const nextValue = parsed.data.value ?? current.value;
    if (nextType === 'percent' && nextValue > 90) {
      res.status(400).json({ error: 'Percentage discount cannot exceed 90%.' });
      return;
    }
    if (nextType === 'fixed' && nextValue > 500) {
      res.status(400).json({ error: 'Fixed discount cannot exceed $500.' });
      return;
    }
    let nextExpiry = current.expiresAt;
    if (parsed.data.expiresAt) {
      const dt = new Date(parsed.data.expiresAt);
      if (Number.isNaN(dt.getTime())) {
        res.status(400).json({ error: 'Invalid expiry date.' });
        return;
      }
      nextExpiry = dt.toISOString();
    }
    coupons[idx] = {
      ...current,
      active: parsed.data.active ?? current.active,
      type: nextType,
      value: roundMoney(nextValue),
      minOrder: parsed.data.minOrder !== undefined ? roundMoney(parsed.data.minOrder) : current.minOrder,
      maxUses: parsed.data.maxUses ?? current.maxUses,
      perUserLimit: parsed.data.perUserLimit ?? current.perUserLimit ?? 1,
      description: parsed.data.description !== undefined ? parsed.data.description : current.description || '',
      expiresAt: nextExpiry,
    };
    await db.saveCoupons(coupons);
    const isToggleOnly =
      parsed.data.active !== undefined &&
      Object.keys(req.body || {}).length === 1;
    await logAdminAction(
      req.user!,
      isToggleOnly ? (coupons[idx].active ? 'coupon.enabled' : 'coupon.disabled') : 'coupon.updated',
      'coupon',
      id,
      isToggleOnly
        ? `${coupons[idx].active ? 'Enabled' : 'Disabled'} coupon ${coupons[idx].code}.`
        : `Updated coupon ${coupons[idx].code}.`
    );
    res.json({ coupon: sanitizeCoupon(coupons[idx]) });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.delete('/admin/coupons/:id', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const id = String(req.params.id || '');
    const coupons = await db.listCoupons();
    const target = coupons.find((c) => c.id === id);
    if (!target) {
      res.status(404).json({ error: 'Coupon not found.' });
      return;
    }
    const next = coupons.filter((c) => c.id !== id);
    await db.saveCoupons(next);
    await logAdminAction(
      req.user!,
      'coupon.deleted',
      'coupon',
      id,
      `Deleted coupon ${target.code}.`
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------- ADMIN REFERRALS TRACKING ----------
dashboardRouter.get('/admin/referrals', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const all = await db.listReferrals();
    const referrals = status && status !== 'all' ? all.filter((r) => r.status === status) : all;
    const rewarded = all.filter((r) => r.status === 'rewarded');
    res.json({
      stats: {
        total: all.length,
        pending: all.filter((r) => r.status === 'pending').length,
        rewarded: rewarded.length,
        blocked: all.filter((r) => r.status === 'blocked_duplicate' || r.status === 'revoked').length,
        totalPointsIssued: rewarded.reduce((s, r) => s + r.referrerPoints + r.refereePoints, 0),
      },
      referrals,
    });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.patch('/admin/referrals/:id', verifyToken, verifyAdmin, async (req: AuthenticatedRequest, res, next) => {
  try {
    const schema = z.object({
      status: z.enum(['revoked', 'blocked_duplicate']),
      note: z.string().trim().max(300).optional().default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid referral action.' });
      return;
    }
    const id = String(req.params.id || '');
    const all = await db.listReferrals();
    const target = all.find((r) => r.id === id);
    if (!target) {
      res.status(404).json({ error: 'Referral record not found.' });
      return;
    }
    if (target.status === 'rewarded') {
      res.status(409).json({ error: 'Rewarded referrals are tied to paid orders and are reversed automatically on refund.' });
      return;
    }
    const updated = await db.updateReferral(id, {
      status: parsed.data.status,
      note: parsed.data.note || 'Flagged by administrator.',
    });
    await logAdminAction(
      req.user!,
      `referral.${parsed.data.status}`,
      'referral',
      id,
      `Marked referral ${target.code} (${target.refereeEmail}) as ${parsed.data.status}.`
    );
    res.json({ referral: updated });
  } catch (err) {
    next(err);
  }
});

// ---------- ADMIN ACTIVITY LOGS (EMBEDDED IN CATEGORIES CONFIG DOC) ----------
dashboardRouter.get('/admin/activity-logs', verifyToken, verifyAdmin, async (req, res, next) => {
  try {
    const targetType = typeof req.query.targetType === 'string' ? req.query.targetType.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const parsedLimit = Number(req.query.limit);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(300, Math.floor(parsedLimit)) : 200;
    const logs = await db.listActivityLogs(300);
    const filtered = logs
      .filter((entry) => !targetType || targetType === 'all' || entry.targetType === targetType)
      .filter(
        (entry) =>
          !q ||
          entry.summary.toLowerCase().includes(q) ||
          entry.action.toLowerCase().includes(q) ||
          entry.adminName.toLowerCase().includes(q) ||
          entry.adminEmail.toLowerCase().includes(q) ||
          entry.targetId.toLowerCase().includes(q)
      )
      .slice(0, limit);
    res.json({ logs: filtered, total: logs.length });
  } catch (err) {
    next(err);
  }
});

// ---------- ADMIN SYSTEM MONITORING & BACKUPS ----------
const backupLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many backup operations requested. Please wait a few minutes.',
});

dashboardRouter.get('/admin/system/health', verifyToken, verifyAdmin, async (_req, res, next) => {
  try {
    const [collectionCounts, backups] = await Promise.all([
      db.getCollectionCounts(),
      Promise.resolve(db.listServerBackups()),
    ]);
    const metrics = getServerMetricsSnapshot(db.getMode());
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...metrics,
      collections: collectionCounts,
      backups,
    });
  } catch (err) {
    next(err);
  }
});

dashboardRouter.post(
  '/admin/system/backup',
  verifyToken,
  verifyAdmin,
  backupLimiter,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const backup = await db.createServerBackup();
      await logAdminAction(
        req.user!,
        'system.backup_created',
        'system',
        backup.fileName,
        `Created rotated server backup snapshot (${backup.fileName}, ${backup.bytes} bytes).`,
        { sha256Prefix: backup.sha256.slice(0, 12), bytes: backup.bytes }
      );
      res.status(201).json({ backup, backups: db.listServerBackups() });
    } catch (err) {
      next(err);
    }
  }
);

dashboardRouter.get(
  '/admin/system/backup/download',
  verifyToken,
  verifyAdmin,
  backupLimiter,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const snapshot = await db.buildBackupSnapshot({ redactCredentials: true });
      const fileName = `pixelmart-backup-${snapshot.meta.exportedAt.slice(0, 10)}.json`;
      await logAdminAction(
        req.user!,
        'system.backup_downloaded',
        'system',
        fileName,
        `Downloaded sanitized 6-collection backup snapshot (credentials redacted).`,
        { sha256Prefix: snapshot.meta.sha256.slice(0, 12) }
      );
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(JSON.stringify(snapshot, null, 2));
    } catch (err) {
      next(err);
    }
  }
);
