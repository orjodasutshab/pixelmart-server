import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  generateProductRecommendations,
  runAiShoppingAssistant,
  type AiExtractedFilters,
  type AiPreferencesInput,
  type AiViewerContext,
  type RawAiRecommendationResponse,
} from '../services/ai.js';
import type { ProductDoc, UserDoc } from '../models/types.js';
import { optionalAuth, verifyToken, type AuthenticatedRequest } from '../services/auth.js';
import { db } from '../models/db.js';
import { notifyAllAdmins } from '../services/notifications.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  isProductFeaturedActive,
  MAX_IMAGE_FILE_BYTES,
  sanitizeProduct,
  sanitizeReview,
  savePublicImageBuffer,
} from '../services/utils.js';

export const marketplaceRouter = express.Router();

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_FILE_BYTES },
});

const publicUploadLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many uploads from this address. Please try again later.',
});

const aiRecommendLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 20,
  message: 'Too many AI search requests. Please pause briefly and try again.',
});

const contactLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many contact submissions. Please wait a few minutes before sending again.',
});

type HomePayloadData = {
  featured: ReturnType<typeof sanitizeProduct>[];
  trending: ReturnType<typeof sanitizeProduct>[];
  recent: ReturnType<typeof sanitizeProduct>[];
  creators: {
    id: string;
    name: string;
    storeName: string;
    storeDescription: string;
    photo: string;
    bio: string;
    isVerifiedSeller: boolean;
    productCount: number;
    totalSales: number;
    avgRating: number;
    createdAt: string;
  }[];
  reviews: ReturnType<typeof sanitizeReview>[];
  categories: {
    id: string;
    name: string;
    slug: string;
    description: string;
    active: boolean;
    productCount: number;
  }[];
};

const HOME_CACHE_TTL_MS = 10_000;
let homeCache: { data: HomePayloadData; expiresAt: number } | null = null;
let homeInFlight: Promise<HomePayloadData> | null = null;

export function invalidateHomeCache(): void {
  homeCache = null;
}

async function buildHomePayload(): Promise<HomePayloadData> {
  const [categories, users, allApproved, featuredDocs, activeReviews] = await Promise.all([
    db.listCategories(true),
    db.listUsers(),
    db.listApprovedProducts(),
    db.listApprovedProducts({ featured: true, sort: 'sales', limit: 6 }),
    db.listReviews(true),
  ]);

  const userMap = new Map(users.map((u) => [u._id, u]));
  const productMap = new Map(allApproved.map((p) => [p._id, p]));

  const trendingDocs = [...allApproved]
    .sort((a, b) => b.totalSales - a.totalSales)
    .slice(0, 3);
  const recentDocs = [...allApproved]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 3);

  const sellers = users.filter((u) => u.role === 'seller' && u.status === 'active');
  const featuredCreators = sellers
    .map((s) => {
      const sellerProducts = allApproved.filter((p) => p.sellerId === s._id);
      const totalSales = sellerProducts.reduce((sum, p) => sum + p.totalSales, 0);
      const rated = sellerProducts.filter((p) => p.ratingAvg > 0);
      const avgRating = rated.length
        ? Number((rated.reduce((sum, p) => sum + p.ratingAvg, 0) / rated.length).toFixed(1))
        : 0;
      return {
        id: s._id,
        name: s.name,
        storeName: s.storeName || s.name,
        storeDescription: s.storeDescription || '',
        photo: s.photo,
        bio: s.bio,
        isVerifiedSeller: Boolean(s.isVerifiedSeller),
        productCount: sellerProducts.length,
        totalSales,
        avgRating,
        createdAt: s.createdAt,
      };
    })
    .filter((c) => c.productCount > 0)
    .sort((a, b) => b.totalSales - a.totalSales)
    .slice(0, 4);

  const catCounts = new Map<string, number>();
  for (const p of allApproved) {
    catCounts.set(p.categoryId, (catCounts.get(p.categoryId) || 0) + 1);
  }

  const reviews = activeReviews
    .filter((r) => productMap.has(r.productId))
    .slice(0, 4)
    .map((r) => sanitizeReview(r, productMap.get(r.productId)?.thumbnail));

  return {
    featured: featuredDocs.map((p) => sanitizeProduct(p, userMap.get(p.sellerId))),
    trending: trendingDocs.map((p) => sanitizeProduct(p, userMap.get(p.sellerId))),
    recent: recentDocs.map((p) => sanitizeProduct(p, userMap.get(p.sellerId))),
    creators: featuredCreators,
    reviews,
    categories: categories.map((c) => ({
      id: c._id,
      name: c.name,
      slug: c.slug,
      description: c.description,
      active: c.active,
      productCount: catCounts.get(c._id) || 0,
    })),
  };
}

export async function getHomePayload(): Promise<HomePayloadData> {
  const now = Date.now();
  if (homeCache && homeCache.expiresAt > now) {
    return homeCache.data;
  }
  if (!homeInFlight) {
    homeInFlight = buildHomePayload()
      .then((data) => {
        homeCache = { data, expiresAt: Date.now() + HOME_CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        homeInFlight = null;
      });
  }
  return homeInFlight;
}

marketplaceRouter.get('/home', async (_req, res, next) => {
  try {
    const payload = await getHomePayload();
    res.setHeader('Cache-Control', 'public, max-age=5, stale-while-revalidate=30');
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/categories', async (_req, res, next) => {
  try {
    const payload = await getHomePayload();
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.json({ categories: payload.categories });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
    const category = typeof req.query.category === 'string' ? req.query.category.slice(0, 80) : '';
    const tag = typeof req.query.tag === 'string' ? req.query.tag.slice(0, 60) : '';
    const featured = req.query.featured === 'true' || req.query.featured === '1';
    const fileType = typeof req.query.fileType === 'string' ? req.query.fileType.slice(0, 20) : '';
    const parseNonNeg = (raw: unknown): number | undefined => {
      if (raw === undefined || raw === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const minPrice = parseNonNeg(req.query.minPrice);
    const maxPrice = parseNonNeg(req.query.maxPrice);
    const ratingRaw = parseNonNeg(req.query.rating);
    const rating = ratingRaw !== undefined ? Math.min(5, ratingRaw) : undefined;
    const sortRaw = typeof req.query.sort === 'string' ? req.query.sort : 'popular';
    const allowedSorts = new Set(['price_asc', 'price_desc', 'recent', 'popular', 'rating_desc']);
    const sort = (allowedSorts.has(sortRaw) ? sortRaw : 'popular') as
      | 'price_asc'
      | 'price_desc'
      | 'recent'
      | 'popular'
      | 'rating_desc';
    const page = Number(req.query.page) || 1;
    const pageSize = Number(req.query.pageSize) || 6;

    const [result, userMap] = await Promise.all([
      db.queryApprovedProducts({
        q,
        category,
        tag,
        featured,
        minPrice,
        maxPrice,
        rating,
        fileType,
        sort,
        page,
        pageSize,
      }),
      db.getUserMap(),
    ]);

    res.json({
      items: result.items.map((p) => sanitizeProduct(p, userMap.get(p.sellerId))),
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      totalPages: result.totalPages,
      fileTypes: result.fileTypes,
      availableTags: result.availableTags,
      priceBounds: result.priceBounds,
    });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products/suggestions', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
    const [suggestions, userMap] = await Promise.all([
      db.getSearchSuggestions(q),
      db.getUserMap(),
    ]);

    res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
    res.json({
      query: q.trim(),
      products: suggestions.products.map((p) => {
        const clean = sanitizeProduct(p, userMap.get(p.sellerId));
        return {
          id: clean.id,
          name: clean.name,
          categoryId: clean.categoryId,
          categoryName: clean.categoryName,
          thumbnail: clean.thumbnail,
          fileType: clean.fileType,
          price: clean.price,
          discountPrice: clean.discountPrice,
          ratingAvg: clean.ratingAvg,
          sellerStoreName: clean.sellerStoreName,
        };
      }),
      categories: suggestions.categories.map((c) => ({
        id: c._id,
        name: c.name,
        slug: c.slug,
        productCount: c.productCount,
      })),
      tags: suggestions.tags,
      creators: suggestions.creators.map((c) => ({
        id: c._id,
        name: c.name,
        storeName: c.storeName || c.name,
        photo: c.photo,
        isVerifiedSeller: Boolean(c.isVerifiedSeller),
        productCount: c.productCount,
      })),
    });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products/featured', async (req, res, next) => {
  try {
    const limit = Math.min(24, Math.max(1, Math.floor(Number(req.query.limit) || 6)));
    const [docs, userMap] = await Promise.all([
      db.listApprovedProducts({ featured: true, sort: 'sales', limit }),
      db.getUserMap(),
    ]);
    res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
    res.json({ items: docs.map((p) => sanitizeProduct(p, userMap.get(p.sellerId))) });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products/trending', async (req, res, next) => {
  try {
    const limit = Math.min(24, Math.max(1, Math.floor(Number(req.query.limit) || 6)));
    const [docs, userMap] = await Promise.all([
      db.listApprovedProducts({ sort: 'sales', limit }),
      db.getUserMap(),
    ]);
    res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
    res.json({ items: docs.map((p) => sanitizeProduct(p, userMap.get(p.sellerId))) });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products/recent', async (req, res, next) => {
  try {
    const limit = Math.min(24, Math.max(1, Math.floor(Number(req.query.limit) || 6)));
    const [docs, userMap] = await Promise.all([
      db.listApprovedProducts({ sort: 'recent', limit }),
      db.getUserMap(),
    ]);
    res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
    res.json({ items: docs.map((p) => sanitizeProduct(p, userMap.get(p.sellerId))) });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products/compare', async (req, res, next) => {
  try {
    const raw = typeof req.query.ids === 'string' ? req.query.ids : '';
    const ids = Array.from(new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))).slice(0, 3);
    if (ids.length === 0) {
      res.json({ products: [] });
      return;
    }
    const [userMap, docs] = await Promise.all([
      db.getUserMap(),
      db.findProductsByIds(ids),
    ]);
    const docMap = new Map(docs.map((d) => [d._id, d]));
    const products = ids
      .map((id) => docMap.get(id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p && p.status === 'approved'))
      .map((p) => sanitizeProduct(p, userMap.get(p.sellerId)));
    res.json({ products });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products/wishlist', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const ids = req.user!.wishlist || [];
    const [userMap, docs] = await Promise.all([
      db.getUserMap(),
      db.findProductsByIds(ids),
    ]);
    const docMap = new Map(docs.map((d) => [d._id, d]));
    const products = ids
      .map((id) => docMap.get(id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p && p.status === 'approved'))
      .map((p) => sanitizeProduct(p, userMap.get(p.sellerId)));
    res.json({ products });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/products/:id', optionalAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const id = String(req.params.id || '');
    const product = await db.findProductById(id);
    if (!product) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const requester = req.user;
    const canViewUnapproved = Boolean(
      requester && (requester.role === 'admin' || requester._id === product.sellerId)
    );
    if (product.status !== 'approved' && !canViewUnapproved) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const [seller, reviews, relatedDocs, userMap, sellerProducts] = await Promise.all([
      db.findUserById(product.sellerId),
      db.listReviewsByProduct(product._id, true),
      db.listRelatedProducts(product.categoryId, product._id, 3, product.tags || []),
      db.getUserMap(),
      db.listProductsBySeller(product.sellerId),
    ]);

    const approvedSellerCount = sellerProducts.filter((p) => p.status === 'approved').length;

    let canReview = false;
    let eligibleOrderId: string | null = null;
    let hasReviewed = false;
    let hasPurchased = false;

    if (requester) {
      hasReviewed = reviews.some((r) => r.buyerId === requester._id);
      if (product.sellerId !== requester._id && requester.role !== 'admin') {
        const myOrders = await db.listOrdersByBuyer(requester._id);
        const matching = myOrders.find(
          (o) => o.paymentStatus === 'paid' && o.items.some((i) => i.productId === product._id)
        );
        if (matching) {
          hasPurchased = true;
          eligibleOrderId = matching._id;
          canReview = !hasReviewed;
        }
      }
    }

    const related = relatedDocs.map((p) => sanitizeProduct(p, userMap.get(p.sellerId)));

    res.json({
      product: sanitizeProduct(product, seller),
      seller: seller
        ? {
            id: seller._id,
            name: seller.name,
            storeName: seller.storeName || seller.name,
            storeDescription: seller.storeDescription || '',
            photo: seller.photo,
            bio: seller.bio,
            isVerifiedSeller: Boolean(seller.isVerifiedSeller),
            productCount: approvedSellerCount,
          }
        : null,
      reviews: reviews.map((r) => sanitizeReview(r, product.thumbnail)),
      related,
      viewerState: { canReview, eligibleOrderId, hasReviewed, hasPurchased },
    });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/creators', async (_req, res, next) => {
  try {
    const [users, approved] = await Promise.all([db.listUsers(), db.listApprovedProducts()]);
    const creators = users
      .filter((u) => u.role === 'seller' && u.status === 'active')
      .map((s) => {
        const items = approved.filter((p) => p.sellerId === s._id);
        const totalSales = items.reduce((sum, p) => sum + p.totalSales, 0);
        const rated = items.filter((p) => p.ratingAvg > 0);
        const avgRating = rated.length
          ? Number((rated.reduce((sum, p) => sum + p.ratingAvg, 0) / rated.length).toFixed(1))
          : 0;
        return {
          id: s._id,
          name: s.name,
          storeName: s.storeName || s.name,
          storeDescription: s.storeDescription || '',
          photo: s.photo,
          bio: s.bio,
          isVerifiedSeller: Boolean(s.isVerifiedSeller),
          productCount: items.length,
          totalSales,
          avgRating,
          createdAt: s.createdAt,
        };
      })
      .sort((a, b) => b.totalSales - a.totalSales);
    res.json({ creators });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.get('/creators/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id || '');
    const seller = await db.findUserById(id);
    if (!seller || seller.role !== 'seller' || seller.status !== 'active') {
      res.status(404).json({ error: 'Creator profile not found.' });
      return;
    }

    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 100) : '';
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const sortRaw = typeof req.query.sort === 'string' ? req.query.sort : 'popular';

    const [allSellerProducts, sellerReviews] = await Promise.all([
      db.listProductsBySeller(seller._id),
      db.listReviewsBySeller(seller._id, true),
    ]);

    const approvedItems = allSellerProducts.filter((p) => p.status === 'approved');
    const productMap = new Map(approvedItems.map((p) => [p._id, p]));
    const totalSales = approvedItems.reduce((sum, p) => sum + p.totalSales, 0);
    const rated = approvedItems.filter((p) => p.ratingAvg > 0);
    const avgRating = rated.length
      ? Number((rated.reduce((sum, p) => sum + p.ratingAvg, 0) / rated.length).toFixed(1))
      : 0;

    const categoryMap = new Map<string, { id: string; name: string; count: number }>();
    for (const p of approvedItems) {
      const existing = categoryMap.get(p.categoryId);
      if (existing) existing.count += 1;
      else categoryMap.set(p.categoryId, { id: p.categoryId, name: p.categoryName, count: 1 });
    }

    let filtered = approvedItems;
    if (category && category !== 'all') {
      filtered = filtered.filter(
        (p) => p.categoryId === category || p.categoryName.toLowerCase() === category.toLowerCase()
      );
    }
    if (q) {
      filtered = filtered.filter((p) =>
        [p.name, p.shortDescription, p.categoryName, p.fileType, ...p.tags]
          .join(' ')
          .toLowerCase()
          .includes(q)
      );
    }
    filtered = [...filtered].sort((a, b) => {
      const pa = a.discountPrice ?? a.price;
      const pb = b.discountPrice ?? b.price;
      if (sortRaw === 'recent') return b.createdAt.localeCompare(a.createdAt);
      if (sortRaw === 'price_asc') return pa - pb || b.createdAt.localeCompare(a.createdAt);
      if (sortRaw === 'price_desc') return pb - pa || b.createdAt.localeCompare(a.createdAt);
      if (sortRaw === 'rating_desc') return b.ratingAvg - a.ratingAvg || b.totalSales - a.totalSales;
      return b.totalSales - a.totalSales || b.ratingAvg - a.ratingAvg;
    });

    const visibleReviews = sellerReviews
      .filter((r) => productMap.has(r.productId))
      .map((r) => sanitizeReview(r, productMap.get(r.productId)?.thumbnail));

    res.json({
      creator: {
        id: seller._id,
        name: seller.name,
        storeName: seller.storeName || seller.name,
        storeDescription: seller.storeDescription || '',
        photo: seller.photo,
        bio: seller.bio,
        isVerifiedSeller: Boolean(seller.isVerifiedSeller),
        productCount: approvedItems.length,
        totalSales,
        avgRating,
        reviewCount: visibleReviews.length,
        createdAt: seller.createdAt,
      },
      categories: Array.from(categoryMap.values()).sort((a, b) => b.count - a.count),
      products: filtered.map((p) => sanitizeProduct(p, seller)),
      reviews: visibleReviews.slice(0, 12),
    });
  } catch (err) {
    next(err);
  }
});

const aiPreferencesSchema = z
  .object({
    categories: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
    maxPrice: z.number().finite().min(0).max(10000).nullable().optional(),
    fileTypes: z.array(z.string().trim().min(1).max(24)).max(8).optional(),
    goal: z.string().trim().max(180).optional(),
  })
  .optional();

const aiQuerySchema = z.object({
  query: z.string().trim().min(3, 'Please describe what you are looking for (at least 3 characters).').max(400),
  preferences: aiPreferencesSchema,
});

const aiAssistantSchema = z.object({
  message: z.string().trim().min(2, 'Please enter a message (at least 2 characters).').max(500),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        text: z.string().trim().min(1).max(600),
      })
    )
    .max(10)
    .optional(),
  preferences: aiPreferencesSchema,
});

function handleAiRouteError(res: express.Response, err: unknown, label: string): void {
  const error = err as Error & { status?: number };
  const isTimeout =
    error.name?.toLowerCase().includes('timeout') || error.message?.toLowerCase().includes('timed out');
  const status =
    typeof error.status === 'number' && error.status >= 400 && error.status < 600
      ? error.status
      : isTimeout
        ? 504
        : 502;
  console.error(`[PixelMart AI] ${label} error:`, error.message);
  let userMessage = 'Unable to complete the AI request right now. Please try again shortly.';
  if (status === 503) {
    userMessage = error.message;
  } else if (status === 504) {
    userMessage = 'The AI request timed out. Please try again in a moment.';
  } else if (status === 429) {
    userMessage = 'AI quota has been reached temporarily. Please wait a moment and retry.';
  } else if (status === 401 || status === 403) {
    userMessage = 'The AI service is currently unavailable for this project key.';
  }
  res.status(status).json({ error: userMessage });
}

function buildExploreUrlFromFilters(filters: AiExtractedFilters): string {
  const params = new URLSearchParams();
  if (filters.keywords) params.set('q', filters.keywords);
  if (filters.category) params.set('category', filters.category);
  if (typeof filters.minPrice === 'number') params.set('minPrice', String(filters.minPrice));
  if (typeof filters.maxPrice === 'number') params.set('maxPrice', String(filters.maxPrice));
  if (filters.fileType) params.set('fileType', filters.fileType);
  if (typeof filters.minRating === 'number') params.set('rating', String(filters.minRating));
  if (filters.sort) params.set('sort', filters.sort);
  const qs = params.toString();
  return qs ? `/explore?${qs}` : '/explore';
}

function normalizeExtractedFiltersToCatalog(
  filters: AiExtractedFilters,
  approved: ProductDoc[],
  categories: Array<{ _id: string; name: string; slug: string }>
): AiExtractedFilters {
  const next: AiExtractedFilters = { ...filters };
  if (next.category) {
    const raw = next.category.toLowerCase();
    const matchedCat = categories.find(
      (c) => c._id.toLowerCase() === raw || c.slug.toLowerCase() === raw || c.name.toLowerCase() === raw
    );
    if (matchedCat) {
      next.category = matchedCat._id;
    } else {
      delete next.category;
    }
  }
  if (next.fileType) {
    const rawFt = next.fileType.toLowerCase();
    const matchedFt = approved.find((p) => p.fileType.toLowerCase() === rawFt)?.fileType;
    if (matchedFt) {
      next.fileType = matchedFt;
    } else {
      delete next.fileType;
    }
  }
  return next;
}

async function buildViewerContext(
  req: AuthenticatedRequest,
  approved: ProductDoc[]
): Promise<{ viewer: AiViewerContext; purchasedIds: Set<string> }> {
  const purchasedIds = new Set<string>();
  if (!req.user) {
    return {
      viewer: {
        isAuthenticated: false,
        wishlistProductNames: [],
        recentProductNames: [],
        purchasedProductIds: [],
        preferredCategories: [],
      },
      purchasedIds,
    };
  }

  const productMap = new Map(approved.map((p) => [p._id, p]));
  const orders = await db.listOrdersByBuyer(req.user._id);
  for (const order of orders) {
    if (order.paymentStatus === 'paid') {
      for (const item of order.items) {
        purchasedIds.add(item.productId);
      }
    }
  }

  const catCounts = new Map<string, number>();
  const wishlistNames: string[] = [];
  for (const pid of req.user.wishlist || []) {
    const prod = productMap.get(pid);
    if (prod) {
      wishlistNames.push(prod.name);
      catCounts.set(prod.categoryName, (catCounts.get(prod.categoryName) || 0) + 2);
    }
  }

  const recentEntries = Array.isArray(req.user.recentlyViewed) ? req.user.recentlyViewed : [];
  const recentNames: string[] = [];
  for (const entry of recentEntries.slice(0, 8)) {
    const prod = productMap.get(entry.productId);
    if (prod) {
      recentNames.push(prod.name);
      catCounts.set(prod.categoryName, (catCounts.get(prod.categoryName) || 0) + 1);
    }
  }

  for (const pid of purchasedIds) {
    const prod = productMap.get(pid);
    if (prod) {
      catCounts.set(prod.categoryName, (catCounts.get(prod.categoryName) || 0) + 2);
    }
  }

  const preferredCategories = Array.from(catCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name]) => name);

  return {
    viewer: {
      isAuthenticated: true,
      wishlistProductNames: wishlistNames.slice(0, 8),
      recentProductNames: recentNames.slice(0, 8),
      purchasedProductIds: Array.from(purchasedIds),
      preferredCategories,
    },
    purchasedIds,
  };
}

function groundAndSanitizeRecommendations(
  aiResult: RawAiRecommendationResponse,
  approved: ProductDoc[],
  userMap: Map<string, UserDoc>
) {
  const productMap = new Map(approved.map((p) => [p._id, p]));
  const seen = new Set<string>();
  return aiResult.recommendations
    .filter((rec) => productMap.has(rec.productId) && !seen.has(rec.productId) && seen.add(rec.productId))
    .map((rec) => {
      const prod = productMap.get(rec.productId)!;
      return {
        productId: rec.productId,
        reason: rec.reason,
        ...(rec.matchScore !== undefined ? { matchScore: rec.matchScore } : {}),
        product: sanitizeProduct(prod, userMap.get(prod.sellerId)),
      };
    });
}

marketplaceRouter.post('/ai/recommend', aiRecommendLimiter, optionalAuth, async (req: AuthenticatedRequest, res) => {
  const parsed = aiQuerySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid query.' });
    return;
  }

  try {
    const [approved, categories, userMap] = await Promise.all([
      db.listApprovedProducts(),
      db.listCategories(true),
      db.getUserMap(),
    ]);
    if (approved.length === 0) {
      res.json({
        summary: 'There are currently no approved products in the catalog.',
        extractedFilters: {},
        exploreUrl: '/explore',
        recommendations: [],
        followUpPrompts: [],
        appliedPreferences: parsed.data.preferences || null,
      });
      return;
    }

    const { viewer } = await buildViewerContext(req, approved);
    const aiResult = await generateProductRecommendations(
      parsed.data.query,
      approved,
      parsed.data.preferences as AiPreferencesInput | undefined,
      viewer
    );
    const extractedFilters = normalizeExtractedFiltersToCatalog(aiResult.extractedFilters, approved, categories);
    const recommendations = groundAndSanitizeRecommendations(aiResult, approved, userMap);

    res.json({
      summary: aiResult.summary,
      extractedFilters,
      exploreUrl: buildExploreUrlFromFilters(extractedFilters),
      recommendations,
      followUpPrompts: aiResult.followUpPrompts,
      appliedPreferences: parsed.data.preferences || null,
    });
  } catch (err) {
    handleAiRouteError(res, err, 'Recommendation');
  }
});

marketplaceRouter.post('/ai/assistant', aiRecommendLimiter, optionalAuth, async (req: AuthenticatedRequest, res) => {
  const parsed = aiAssistantSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid assistant request.' });
    return;
  }

  try {
    const [approved, categories, userMap] = await Promise.all([
      db.listApprovedProducts(),
      db.listCategories(true),
      db.getUserMap(),
    ]);
    if (approved.length === 0) {
      res.json({
        reply: 'There are currently no approved products available in the PixelMart catalog.',
        extractedFilters: {},
        exploreUrl: '/explore',
        recommendations: [],
        followUpPrompts: [],
        catalogCount: 0,
      });
      return;
    }

    const { viewer } = await buildViewerContext(req, approved);
    const aiResult = await runAiShoppingAssistant({
      message: parsed.data.message,
      catalog: approved,
      history: parsed.data.history,
      preferences: parsed.data.preferences as AiPreferencesInput | undefined,
      viewer,
      maxItems: 6,
    });
    const extractedFilters = normalizeExtractedFiltersToCatalog(aiResult.extractedFilters, approved, categories);
    const recommendations = groundAndSanitizeRecommendations(aiResult, approved, userMap);

    res.json({
      reply: aiResult.summary,
      extractedFilters,
      exploreUrl: buildExploreUrlFromFilters(extractedFilters),
      recommendations,
      followUpPrompts: aiResult.followUpPrompts,
      catalogCount: approved.length,
    });
  } catch (err) {
    handleAiRouteError(res, err, 'Assistant');
  }
});

marketplaceRouter.get('/ai/search', aiRecommendLimiter, optionalAuth, async (req: AuthenticatedRequest, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (q.length < 3 || q.length > 400) {
    res.status(400).json({ error: 'Search query must be between 3 and 400 characters.' });
    return;
  }

  try {
    const [approved, categories, userMap] = await Promise.all([
      db.listApprovedProducts(),
      db.listCategories(true),
      db.getUserMap(),
    ]);
    if (approved.length === 0) {
      res.json({
        query: q,
        summary: 'No approved products are currently listed.',
        extractedFilters: {},
        exploreUrl: '/explore',
        recommendations: [],
        followUpPrompts: [],
        total: 0,
      });
      return;
    }

    const { viewer } = await buildViewerContext(req, approved);
    const aiResult = await runAiShoppingAssistant({
      message: q,
      catalog: approved,
      viewer,
      maxItems: 6,
    });
    const extractedFilters = normalizeExtractedFiltersToCatalog(aiResult.extractedFilters, approved, categories);
    const recommendations = groundAndSanitizeRecommendations(aiResult, approved, userMap);

    res.json({
      query: q,
      summary: aiResult.summary,
      extractedFilters,
      exploreUrl: buildExploreUrlFromFilters(extractedFilters),
      recommendations,
      followUpPrompts: aiResult.followUpPrompts,
      total: recommendations.length,
    });
  } catch (err) {
    handleAiRouteError(res, err, 'Natural language search');
  }
});

// Deterministic catalog-grounded similar products (approved only, no private seller data)
marketplaceRouter.get('/products/:id/similar', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    const targetId = req.params.id;
    const limit = Math.min(8, Math.max(1, Number(req.query.limit) || 4));
    const [approved, userMap] = await Promise.all([db.listApprovedProducts(), db.getUserMap()]);
    const target = approved.find((p) => p._id === targetId || p.slug === targetId);
    if (!target) {
      res.status(404).json({ error: 'Approved product not found.' });
      return;
    }

    const targetPrice = target.discountPrice ?? target.price;
    const targetTags = new Set(target.tags.map((t) => t.toLowerCase()));

    const scored = approved
      .filter((p) => p._id !== target._id)
      .map((cand) => {
        let score = 0;
        const reasons: string[] = [];
        if (cand.categoryId === target.categoryId) {
          score += 3;
          reasons.push(`Same category`);
        }
        const sharedTags = cand.tags.filter((t) => targetTags.has(t.toLowerCase()));
        if (sharedTags.length > 0) {
          score += Math.min(6, sharedTags.length * 2);
          reasons.push(
            sharedTags.length === 1
              ? `Shares tag "${sharedTags[0]}"`
              : `${sharedTags.length} shared tags`
          );
        }
        if (cand.fileType.toLowerCase() === target.fileType.toLowerCase()) {
          score += 1.5;
          reasons.push(`Same ${cand.fileType} format`);
        }
        const candPrice = cand.discountPrice ?? cand.price;
        if (targetPrice > 0 && Math.abs(candPrice - targetPrice) / targetPrice <= 0.4) {
          score += 1.5;
          reasons.push('Similar price');
        }
        score += Math.min(1, cand.ratingAvg / 5) * 0.6;
        score += Math.min(1, cand.totalSales / 500) * 0.4;
        if (reasons.length === 0) {
          reasons.push('Popular alternative');
        }
        return {
          cand,
          score: Math.round(score * 10) / 10,
          reasons: reasons.slice(0, 3),
        };
      })
      .sort(
        (a, b) =>
          b.score - a.score || b.cand.ratingAvg - a.cand.ratingAvg || b.cand.totalSales - a.cand.totalSales
      )
      .slice(0, limit);

    res.json({
      productId: target._id,
      items: scored.map(({ cand, score, reasons }) => ({
        product: sanitizeProduct(cand, userMap.get(cand.sellerId)),
        score,
        reasons,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Deterministic personalized discovery grounded in user history/wishlist/orders + preferences
marketplaceRouter.get('/discovery/personalized', optionalAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const limit = Math.min(12, Math.max(1, Number(req.query.limit) || 6));
    const prefCategories = typeof req.query.categories === 'string'
      ? req.query.categories.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 8)
      : [];
    const prefFileTypes = typeof req.query.fileTypes === 'string'
      ? req.query.fileTypes.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 8)
      : [];
    const maxPriceRaw = typeof req.query.maxPrice === 'string' && req.query.maxPrice.trim() !== ''
      ? Number(req.query.maxPrice)
      : null;
    const maxPrice = maxPriceRaw !== null && Number.isFinite(maxPriceRaw) && maxPriceRaw >= 0 ? maxPriceRaw : null;

    const [approved, categories, userMap] = await Promise.all([
      db.listApprovedProducts(),
      db.listCategories(true),
      db.getUserMap(),
    ]);

    const hasPrefs = prefCategories.length > 0 || prefFileTypes.length > 0 || maxPrice !== null;
    const productMap = new Map(approved.map((p) => [p._id, p]));
    const catWeights = new Map<string, number>();
    const tagWeights = new Map<string, number>();
    const fileTypeWeights = new Map<string, number>();
    const ownedIds = new Set<string>();
    const wishlistIds = new Set<string>();
    let hasUserSignals = false;

    if (req.user) {
      const orders = await db.listOrdersByBuyer(req.user._id);
      for (const order of orders) {
        if (order.paymentStatus === 'paid') {
          for (const item of order.items) {
            ownedIds.add(item.productId);
            const p = productMap.get(item.productId);
            if (p) {
              hasUserSignals = true;
              catWeights.set(p.categoryId, (catWeights.get(p.categoryId) || 0) + 3);
              fileTypeWeights.set(p.fileType.toLowerCase(), (fileTypeWeights.get(p.fileType.toLowerCase()) || 0) + 1.5);
              for (const t of p.tags) {
                const k = t.toLowerCase();
                tagWeights.set(k, (tagWeights.get(k) || 0) + 1.5);
              }
            }
          }
        }
      }

      for (const pid of req.user.wishlist || []) {
        wishlistIds.add(pid);
        const p = productMap.get(pid);
        if (p) {
          hasUserSignals = true;
          catWeights.set(p.categoryId, (catWeights.get(p.categoryId) || 0) + 2.5);
          fileTypeWeights.set(p.fileType.toLowerCase(), (fileTypeWeights.get(p.fileType.toLowerCase()) || 0) + 1);
          for (const t of p.tags) {
            const k = t.toLowerCase();
            tagWeights.set(k, (tagWeights.get(k) || 0) + 1.2);
          }
        }
      }

      const recentEntries = Array.isArray(req.user.recentlyViewed) ? req.user.recentlyViewed : [];
      for (const entry of recentEntries.slice(0, 12)) {
        const p = productMap.get(entry.productId);
        if (p) {
          hasUserSignals = true;
          catWeights.set(p.categoryId, (catWeights.get(p.categoryId) || 0) + 1.5);
          for (const t of p.tags) {
            const k = t.toLowerCase();
            tagWeights.set(k, (tagWeights.get(k) || 0) + 0.8);
          }
        }
      }
    }

    const prefCatIds = new Set<string>();
    for (const raw of prefCategories) {
      const cat = categories.find(
        (c) => c._id.toLowerCase() === raw || c.slug.toLowerCase() === raw || c.name.toLowerCase() === raw
      );
      if (cat) prefCatIds.add(cat._id);
      else prefCatIds.add(raw);
    }

    const mode: 'personalized' | 'preferences' | 'trending' = hasUserSignals
      ? 'personalized'
      : hasPrefs
        ? 'preferences'
        : 'trending';

    const candidates = approved.filter((p) => !ownedIds.has(p._id));
    const scored = candidates
      .map((p) => {
        const effPrice = p.discountPrice ?? p.price;
        let score = 0;
        const reasons: string[] = [];

        if (maxPrice !== null) {
          if (effPrice <= maxPrice) {
            score += 3;
            reasons.push(`Within $${maxPrice} budget`);
          } else {
            score -= 6;
          }
        }

        if (prefCatIds.has(p.categoryId)) {
          score += 5;
          reasons.push(`Matches preferred ${p.categoryName}`);
        }
        if (prefFileTypes.includes(p.fileType.toLowerCase())) {
          score += 3;
          reasons.push(`${p.fileType} format`);
        }

        const catBoost = catWeights.get(p.categoryId) || 0;
        if (catBoost > 0 && !prefCatIds.has(p.categoryId)) {
          score += Math.min(5, catBoost);
          reasons.push(`Matches your interest in ${p.categoryName}`);
        }

        let tagMatchLabel = '';
        let tagBoost = 0;
        for (const t of p.tags) {
          const w = tagWeights.get(t.toLowerCase()) || 0;
          if (w > 0) {
            tagBoost += w;
            if (!tagMatchLabel) tagMatchLabel = t;
          }
        }
        if (tagBoost > 0) {
          score += Math.min(4, tagBoost);
          if (tagMatchLabel) reasons.push(`Similar to "${tagMatchLabel}" items`);
        }

        const ftBoost = fileTypeWeights.get(p.fileType.toLowerCase()) || 0;
        if (ftBoost > 0 && !prefFileTypes.includes(p.fileType.toLowerCase())) {
          score += Math.min(2, ftBoost);
        }

        if (wishlistIds.has(p._id)) {
          score += 1;
          reasons.push('Saved in your wishlist');
        }

        if (isProductFeaturedActive(p)) score += 0.8;
        score += Math.min(1.5, (p.ratingAvg / 5) * 1.5);
        score += Math.min(1.5, (p.totalSales / 400) * 1.5);

        if (reasons.length === 0) {
          if (p.ratingAvg >= 4.7 && p.ratingCount > 0) reasons.push('Top rated on PixelMart');
          else if (isProductFeaturedActive(p)) reasons.push('Featured approved release');
          else reasons.push('Popular across buyers');
        }

        return {
          product: p,
          score: Math.round(score * 10) / 10,
          reason: reasons.slice(0, 2).join(' · '),
        };
      })
      .filter((entry) => (maxPrice !== null ? (entry.product.discountPrice ?? entry.product.price) <= maxPrice : true))
      .sort(
        (a, b) =>
          b.score - a.score || b.product.ratingAvg - a.product.ratingAvg || b.product.totalSales - a.product.totalSales
      )
      .slice(0, limit);

    const catNameById = new Map(categories.map((c) => [c._id, c.name]));
    const topCategories = Array.from(catWeights.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([id]) => catNameById.get(id))
      .filter((n): n is string => Boolean(n));

    const topTags = Array.from(tagWeights.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([t]) => t);

    let summary = 'Top-rated and best-selling approved assets across PixelMart.';
    if (mode === 'personalized' && hasPrefs) {
      summary = 'Tailored from your saved preferences, wishlist, recent views, and past orders.';
    } else if (mode === 'personalized') {
      summary = 'Tailored from your wishlist, recently viewed assets, and purchase history.';
    } else if (mode === 'preferences') {
      summary = 'Filtered and ranked using your selected discovery preferences.';
    }

    res.json({
      mode,
      basis: {
        summary,
        topCategories,
        topTags,
        excludedOwnedCount: ownedIds.size,
      },
      items: scored.map(({ product, score, reason }) => ({
        product: sanitizeProduct(product, userMap.get(product.sellerId)),
        score,
        reason,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Intelligent category-based suggestions (best rated, best selling, best value, newest)
marketplaceRouter.get('/discovery/category-suggestions', async (req, res, next) => {
  try {
    const categoryRaw = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const excludeId = typeof req.query.excludeId === 'string' ? req.query.excludeId.trim() : '';
    const limit = Math.min(6, Math.max(1, Number(req.query.limit) || 4));
    if (!categoryRaw || categoryRaw === 'all') {
      res.status(400).json({ error: 'Please specify a valid category.' });
      return;
    }

    const [approved, categories, userMap] = await Promise.all([
      db.listApprovedProducts(),
      db.listCategories(true),
      db.getUserMap(),
    ]);

    const lower = categoryRaw.toLowerCase();
    const matchedCat = categories.find(
      (c) => c._id.toLowerCase() === lower || c.slug.toLowerCase() === lower || c.name.toLowerCase() === lower
    );

    const pool = approved.filter((p) => {
      if (excludeId && p._id === excludeId) return false;
      if (matchedCat) return p.categoryId === matchedCat._id;
      return p.categoryId.toLowerCase() === lower || p.categoryName.toLowerCase() === lower;
    });

    if (pool.length === 0) {
      res.json({
        category: matchedCat ? { id: matchedCat._id, name: matchedCat.name } : { id: categoryRaw, name: categoryRaw },
        totalInCategory: 0,
        items: [],
      });
      return;
    }

    const prices = pool.map((p) => p.discountPrice ?? p.price).sort((a, b) => a - b);
    const medianPrice = prices[Math.floor(prices.length / 2)] || 0;

    const picks: Array<{ product: ProductDoc; label: string; reason: string }> = [];
    const used = new Set<string>();
    const addPick = (prod: ProductDoc | undefined, label: string, reason: string) => {
      if (!prod || used.has(prod._id)) return;
      used.add(prod._id);
      picks.push({ product: prod, label, reason });
    };

    const topRated = [...pool].sort((a, b) => b.ratingAvg - a.ratingAvg || b.ratingCount - a.ratingCount)[0];
    addPick(
      topRated,
      'Highest Rated',
      topRated.ratingCount > 0
        ? `Rated ${topRated.ratingAvg.toFixed(1)}★ across ${topRated.ratingCount} buyer reviews`
        : 'Featured quality release in this category'
    );

    const bestSeller = [...pool].sort((a, b) => b.totalSales - a.totalSales || b.ratingAvg - a.ratingAvg)[0];
    addPick(bestSeller, 'Most Popular', `${bestSeller.totalSales} verified purchases`);

    const bestValue = [...pool]
      .filter((p) => !used.has(p._id) && (p.discountPrice ?? p.price) <= medianPrice)
      .sort((a, b) => b.ratingAvg - a.ratingAvg || (a.discountPrice ?? a.price) - (b.discountPrice ?? b.price))[0];
    addPick(
      bestValue,
      'Best Value',
      `Strong rating at or below the category median ($${medianPrice.toFixed(0)})`
    );

    const newest = [...pool]
      .filter((p) => !used.has(p._id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    addPick(newest, 'Newest Release', `Recently approved v${newest?.version || '1.0'}`);

    for (const p of [...pool].sort((a, b) => b.totalSales - a.totalSales)) {
      if (picks.length >= limit) break;
      addPick(p, 'Recommended', `${p.fileType} · ${p.totalSales} sales`);
    }

    res.json({
      category: matchedCat ? { id: matchedCat._id, name: matchedCat.name } : { id: categoryRaw, name: pool[0].categoryName },
      totalInCategory: pool.length,
      items: picks.slice(0, limit).map(({ product, label, reason }) => ({
        label,
        reason,
        product: sanitizeProduct(product, userMap.get(product.sellerId)),
      })),
    });
  } catch (err) {
    next(err);
  }
});

const contactSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(160),
  subject: z.string().trim().min(3).max(120),
  message: z.string().trim().min(10).max(2000),
});

marketplaceRouter.post('/contact', contactLimiter, async (req, res, next) => {
  try {
    const parsed = contactSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Please complete all contact fields.' });
      return;
    }
    const { name, email, subject, message } = parsed.data;
    await notifyAllAdmins({
      type: 'support',
      title: `Contact: ${subject}`.slice(0, 120),
      body: `From ${name} <${email}>: ${message}`.slice(0, 360),
      link: '/dashboard/admin/support',
      sendEmail: true,
    });
    res.json({
      ok: true,
      message: 'Thanks for reaching out. Our support team will reply to your email within one business day.',
    });
  } catch (err) {
    next(err);
  }
});

marketplaceRouter.post('/uploads/image', verifyToken, imageUpload.single('file'), async (req, res) => {
  if (!req.file?.buffer) {
    res.status(400).json({ error: 'Please select a PNG, JPG, or WebP image (max 4 MB).' });
    return;
  }
  const saved = await savePublicImageBuffer(req.file.buffer);
  if (!saved) {
    res.status(400).json({ error: 'Unsupported image format. Upload a valid PNG, JPG, or WebP file.' });
    return;
  }
  res.status(201).json({ url: saved.url });
});

marketplaceRouter.post('/uploads/avatar-public', publicUploadLimiter, imageUpload.single('file'), async (req, res) => {
  if (!req.file?.buffer) {
    res.status(400).json({ error: 'Please select a PNG, JPG, or WebP avatar image (max 4 MB).' });
    return;
  }
  if (req.file.buffer.length > 2 * 1024 * 1024) {
    res.status(400).json({ error: 'Avatar image must be 2 MB or smaller.' });
    return;
  }
  const saved = await savePublicImageBuffer(req.file.buffer);
  if (!saved) {
    res.status(400).json({ error: 'Unsupported image format. Upload a valid PNG, JPG, or WebP file.' });
    return;
  }
  res.status(201).json({ url: saved.url });
});
