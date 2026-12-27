import { GoogleGenAI } from '@google/genai';
import type { ProductDoc } from '../models/types.ts';

const GEMINI_MODEL = 'gemini-helium';

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { timeout: 25000, headers: { 'User-Agent': 'pixelmart-server/1.0' } },
  });
}

export function isAiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

export interface AiPreferencesInput {
  categories?: string[];
  maxPrice?: number | null;
  fileTypes?: string[];
  goal?: string;
}

export interface AiConversationTurnInput {
  role: 'user' | 'assistant';
  text: string;
}

export interface AiExtractedFilters {
  keywords?: string;
  category?: string;
  maxPrice?: number | null;
  minPrice?: number | null;
  fileType?: string;
  minRating?: number | null;
  sort?: 'popular' | 'recent' | 'rating_desc' | 'price_asc' | 'price_desc';
}

export interface RawAiRecommendationItem {
  productId: string;
  reason: string;
  matchScore?: number;
}

export interface RawAiRecommendationResponse {
  summary: string;
  extractedFilters: AiExtractedFilters;
  recommendations: RawAiRecommendationItem[];
  followUpPrompts: string[];
}

export interface AiViewerContext {
  isAuthenticated: boolean;
  wishlistProductNames: string[];
  recentProductNames: string[];
  purchasedProductIds: string[];
  preferredCategories: string[];
}

interface CompactCatalogItem {
  id: string;
  name: string;
  categoryId: string;
  category: string;
  price: number;
  regularPrice: number;
  fileType: string;
  rating: number;
  ratingCount: number;
  sales: number;
  tags: string[];
  featured: boolean;
  shortDescription: string;
  version: string;
}

function buildCompactCatalog(catalog: ProductDoc[]): CompactCatalogItem[] {
  // Never include private seller info (email, phone, storage keys, etc.) in prompts.
  return catalog.map((p) => ({
    id: p._id,
    name: p.name,
    categoryId: p.categoryId,
    category: p.categoryName,
    price: Number((p.discountPrice ?? p.price).toFixed(2)),
    regularPrice: Number(p.price.toFixed(2)),
    fileType: p.fileType,
    rating: p.ratingAvg,
    ratingCount: p.ratingCount,
    sales: p.totalSales,
    tags: p.tags.slice(0, 10),
    featured: Boolean(p.isFeatured),
    shortDescription: p.shortDescription.slice(0, 220),
    version: p.version,
  }));
}

function normalizeSort(val: unknown): AiExtractedFilters['sort'] | undefined {
  if (
    val === 'popular' ||
    val === 'recent' ||
    val === 'rating_desc' ||
    val === 'price_asc' ||
    val === 'price_desc'
  ) {
    return val;
  }
  return undefined;
}

function sanitizeExtractedFilters(raw: unknown): AiExtractedFilters {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const out: AiExtractedFilters = {};
  if (typeof obj.keywords === 'string' && obj.keywords.trim()) {
    out.keywords = obj.keywords.trim().slice(0, 120);
  }
  if (typeof obj.category === 'string' && obj.category.trim()) {
    out.category = obj.category.trim().slice(0, 80);
  }
  if (typeof obj.fileType === 'string' && obj.fileType.trim()) {
    out.fileType = obj.fileType.trim().slice(0, 24);
  }
  if (typeof obj.maxPrice === 'number' && Number.isFinite(obj.maxPrice) && obj.maxPrice >= 0) {
    out.maxPrice = Math.round(obj.maxPrice * 100) / 100;
  } else if (obj.maxPrice === null) {
    out.maxPrice = null;
  }
  if (typeof obj.minPrice === 'number' && Number.isFinite(obj.minPrice) && obj.minPrice >= 0) {
    out.minPrice = Math.round(obj.minPrice * 100) / 100;
  } else if (obj.minPrice === null) {
    out.minPrice = null;
  }
  if (
    typeof obj.minRating === 'number' &&
    Number.isFinite(obj.minRating) &&
    obj.minRating >= 0 &&
    obj.minRating <= 5
  ) {
    out.minRating = Math.round(obj.minRating * 10) / 10;
  } else if (obj.minRating === null) {
    out.minRating = null;
  }
  const sort = normalizeSort(obj.sort);
  if (sort) out.sort = sort;
  return out;
}

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'Concise 1-3 sentence grounded response referencing only real approved catalog items.',
    },
    extractedFilters: {
      type: 'object',
      properties: {
        keywords: { type: 'string', description: 'Short search keyword phrase if applicable.' },
        category: { type: 'string', description: 'Exact categoryId or category name from catalog if matched.' },
        maxPrice: { type: 'number', description: 'Maximum USD budget if mentioned or implied.' },
        minPrice: { type: 'number', description: 'Minimum USD budget if mentioned.' },
        fileType: { type: 'string', description: 'Exact fileType from catalog if requested (e.g. FIG, ZIP, PDF).' },
        minRating: { type: 'number', description: 'Minimum rating between 1 and 5 if mentioned.' },
        sort: {
          type: 'string',
          enum: ['popular', 'recent', 'rating_desc', 'price_asc', 'price_desc'],
          description: 'Best sorting strategy for this shopper intent.',
        },
      },
    },
    recommendations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          productId: { type: 'string', description: 'Exact id verbatim from the provided catalog.' },
          reason: {
            type: 'string',
            description: 'One concise practical sentence explaining why this product matches the shopper.',
          },
          matchScore: {
            type: 'integer',
            description: 'Confidence score from 1 to 100 based on fit with query, budget, and preferences.',
          },
        },
        required: ['productId', 'reason'],
      },
    },
    followUpPrompts: {
      type: 'array',
      items: { type: 'string' },
      description: 'Up to 3 short follow-up questions or refinements the shopper can click next.',
    },
  },
  required: ['summary', 'recommendations'],
};

const SYSTEM_INSTRUCTION =
  'You are the PixelMart AI Shopping Assistant for an enterprise digital product marketplace. ' +
  'Your job is to understand natural-language shopping needs, parse filters (budget, category, file format, rating, sort), ' +
  'and recommend strictly matching APPROVED products from the exact JSON catalog provided. ' +
  'CRITICAL GROUNDING RULES: ' +
  '1) Only return productId values that appear verbatim in the provided catalog JSON. Never invent, modify, or guess products, prices, ratings, or availability. ' +
  '2) Strictly respect explicit budget caps (e.g. "under $25" means price < 25, or clearly state in summary if nothing meets the cap rather than lying about prices). ' +
  '3) Never reveal or speculate about private seller emails, phone numbers, internal URLs, or non-approved listings. ' +
  '4) If the shopper asks for something with no exact matches, return an empty recommendations array or clearly label the closest alternatives in the summary. ' +
  '5) Populate extractedFilters with accurate marketplace filter values matching the shopper request so they can jump straight to filtered search. ' +
  '6) Provide up to 3 brief, helpful followUpPrompts tailored to the shopper request. ' +
  '7) Respect already-purchased product IDs in viewer context by avoiding recommending them again unless the shopper explicitly asks.';

function assertAiClient(): GoogleGenAI {
  const ai = getAiClient();
  if (!ai) {
    const err = new Error('AI shopping assistant is currently unavailable because the server AI key is not configured.');
    (err as Error & { status?: number }).status = 503;
    throw err;
  }
  return ai;
}

function parseAiResponse(rawText: string, maxItems: number): RawAiRecommendationResponse {
  const cleaned = rawText.trim().replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
  const parsed = JSON.parse(cleaned || '{}') as Record<string, unknown>;
  const rawRecs = Array.isArray(parsed.recommendations) ? parsed.recommendations : [];
  const recommendations: RawAiRecommendationItem[] = [];
  for (const item of rawRecs) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.productId !== 'string' || !rec.productId.trim()) continue;
    const reason =
      typeof rec.reason === 'string' && rec.reason.trim()
        ? rec.reason.trim().slice(0, 260)
        : 'Matches your search criteria from our approved catalog.';
    const score =
      typeof rec.matchScore === 'number' && Number.isFinite(rec.matchScore)
        ? Math.max(1, Math.min(100, Math.round(rec.matchScore)))
        : undefined;
    recommendations.push({
      productId: rec.productId.trim(),
      reason,
      ...(score !== undefined ? { matchScore: score } : {}),
    });
    if (recommendations.length >= maxItems) break;
  }

  const followUpPrompts = Array.isArray(parsed.followUpPrompts)
    ? parsed.followUpPrompts
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim().slice(0, 90))
        .slice(0, 3)
    : [];

  return {
    summary:
      typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim().slice(0, 600)
        : 'Here are the closest matches from our approved marketplace catalog.',
    extractedFilters: sanitizeExtractedFilters(parsed.extractedFilters),
    recommendations,
    followUpPrompts,
  };
}

function formatPreferencesBlock(preferences?: AiPreferencesInput): string {
  if (!preferences) return '';
  const lines: string[] = [];
  if (preferences.categories?.length) {
    lines.push(`Preferred categories: ${preferences.categories.join(', ')}`);
  }
  if (typeof preferences.maxPrice === 'number' && Number.isFinite(preferences.maxPrice)) {
    lines.push(`Preferred max budget: $${preferences.maxPrice}`);
  }
  if (preferences.fileTypes?.length) {
    lines.push(`Preferred file formats: ${preferences.fileTypes.join(', ')}`);
  }
  if (preferences.goal?.trim()) {
    lines.push(`Primary project goal: ${preferences.goal.trim().slice(0, 160)}`);
  }
  return lines.length > 0 ? `\nShopper saved preferences:\n- ${lines.join('\n- ')}\n` : '';
}

function formatViewerBlock(viewer?: AiViewerContext): string {
  if (!viewer || !viewer.isAuthenticated) return '';
  const lines: string[] = [];
  if (viewer.preferredCategories.length > 0) {
    lines.push(`Categories from wishlist/history: ${viewer.preferredCategories.slice(0, 5).join(', ')}`);
  }
  if (viewer.wishlistProductNames.length > 0) {
    lines.push(`Saved in wishlist: ${viewer.wishlistProductNames.slice(0, 6).join('; ')}`);
  }
  if (viewer.recentProductNames.length > 0) {
    lines.push(`Recently viewed: ${viewer.recentProductNames.slice(0, 6).join('; ')}`);
  }
  if (viewer.purchasedProductIds.length > 0) {
    lines.push(`Already purchased product IDs (avoid re-recommending): ${viewer.purchasedProductIds.slice(0, 20).join(', ')}`);
  }
  return lines.length > 0 ? `\nAuthenticated buyer context:\n- ${lines.join('\n- ')}\n` : '';
}

export async function runAiShoppingAssistant(options: {
  message: string;
  catalog: ProductDoc[];
  history?: AiConversationTurnInput[];
  preferences?: AiPreferencesInput;
  viewer?: AiViewerContext;
  maxItems?: number;
}): Promise<RawAiRecommendationResponse> {
  const ai = assertAiClient();
  const compactCatalog = buildCompactCatalog(options.catalog);
  const maxItems = Math.max(1, Math.min(8, options.maxItems ?? 6));

  const contextHeader =
    `Approved PixelMart catalog (${compactCatalog.length} live products):\n` +
    `${JSON.stringify(compactCatalog)}\n` +
    formatPreferencesBlock(options.preferences) +
    formatViewerBlock(options.viewer);

  const safeHistory = (options.history || [])
    .slice(-6)
    .filter((t) => (t.role === 'user' || t.role === 'assistant') && typeof t.text === 'string' && t.text.trim())
    .map((t) => ({
      role: t.role,
      text: t.text.trim().slice(0, 400),
    }));

  const inputPayload =
    safeHistory.length > 0
      ? [
          {
            type: 'user_input' as const,
            content: [{ type: 'text' as const, text: contextHeader }],
          },
          ...safeHistory.map((turn) => ({
            type: turn.role === 'user' ? ('user_input' as const) : ('model_output' as const),
            content: [{ type: 'text' as const, text: turn.text }],
          })),
          {
            type: 'user_input' as const,
            content: [
              {
                type: 'text' as const,
                text: `Current shopper message: "${options.message.trim()}"\nSelect up to ${maxItems} strictly matching approved products from the catalog above.`,
              },
            ],
          },
        ]
      : `${contextHeader}\nShopper message: "${options.message.trim()}"\nSelect up to ${maxItems} strictly matching approved products from the catalog above.`;

  const interaction = await ai.interactions.create({
    model: GEMINI_MODEL,
    system_instruction: SYSTEM_INSTRUCTION,
    input: inputPayload,
    store: false,
    generation_config: { thinking_level: 'low' },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: RESPONSE_SCHEMA,
    },
  });

  const rawText = interaction.output_text?.trim() || '{}';
  return parseAiResponse(rawText, maxItems);
}

export async function generateProductRecommendations(
  query: string,
  catalog: ProductDoc[],
  preferences?: AiPreferencesInput,
  viewer?: AiViewerContext
): Promise<RawAiRecommendationResponse> {
  return runAiShoppingAssistant({
    message: query,
    catalog,
    preferences,
    viewer,
    maxItems: 4,
  });
}
