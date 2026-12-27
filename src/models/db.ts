import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MongoClient, type Collection, type Db } from 'mongodb';
import { buildSeedStore, ensureSeedPrivateFiles, PLATFORM_CONFIG_ID } from '../services/seed.js';
import type {
  AdminActivityLogDoc,
  CategoryDoc,
  ConversationDoc,
  CouponDoc,
  EmailNotificationDoc,
  MessageDoc,
  NotificationDoc,
  OrderDoc,
  PaymentDoc,
  ProductDoc,
  ProductQueryParams,
  ReferralRecordDoc,
  ReviewDoc,
  RewardTransactionDoc,
  SixCollectionStore,
  SupportReplyDoc,
  SupportTicketDoc,
  SupportTicketStatus,
  UserDoc,
} from './types.js';
import {
  DATA_DIR,
  ensureStorageDirs,
  escapeRegex,
  formatMonthKey,
  formatMonthLabel,
  generateId,
  generateReferralCode,
  isProductFeaturedActive,
  normalizeEmailForAbuseCheck,
  roundMoney,
  sanitizeOrder,
  sanitizeProduct,
} from '../services/utils.js';

const STORE_FILE = path.resolve(DATA_DIR, 'pixelmart.json');
const BACKUP_DIR = path.resolve(DATA_DIR, 'backups');
const MAX_RETAINED_BACKUPS = 5;

class MarketplaceDatabase {
  private mode: 'mongodb' | 'embedded' = 'embedded';
  private mongoClient: MongoClient | null = null;
  private mongoDb: Db | null = null;
  private store: SixCollectionStore = buildSeedStore();
  private initialized = false;
  private bootstrapLock = false;

  getMode(): 'mongodb' | 'embedded' {
    return this.mode;
  }

  async close(): Promise<void> {
    if (this.mongoClient) {
      await this.mongoClient.close().catch(() => {});
      this.mongoClient = null;
      this.mongoDb = null;
    }
  }

  acquireBootstrapLock(): boolean {
    if (this.bootstrapLock) return false;
    this.bootstrapLock = true;
    return true;
  }

  releaseBootstrapLock(): void {
    this.bootstrapLock = false;
  }

  private col<T extends { _id: string }>(name: keyof SixCollectionStore): Collection<T> {
    if (!this.mongoDb) throw new Error('MongoDB not connected');
    return this.mongoDb.collection<T>(name);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    ensureStorageDirs();

    const uri = process.env.MONGODB_URI?.trim();
    const requireMongo = process.env.NODE_ENV === 'production';
    if (!uri && requireMongo) throw new Error('MONGODB_URI is required in production.');
    if (uri) {
      try {
        const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
        await client.connect();
        const dbName = process.env.MONGODB_DB_NAME?.trim() || 'pixelmart';
        this.mongoClient = client;
        this.mongoDb = client.db(dbName);
        this.mode = 'mongodb';
        await this.ensureMongoIndexes();
        await this.seedMongoIfEmpty();
        ensureSeedPrivateFiles(buildSeedStore());
        this.initialized = true;
        console.log(`[PixelMart DB] Connected to MongoDB (${dbName}) with 6-collection schema & indexes.`);
        return;
      } catch (err) {
        if (requireMongo) throw err;
        console.warn('[PixelMart DB] MongoDB connection unavailable, falling back to embedded persistent store:', (err as Error).message);
      }
    }

    // Embedded atomic JSON persistent store (exact same 6 collections)
    if (fs.existsSync(STORE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) as Partial<SixCollectionStore>;
        const seed = buildSeedStore();
        this.store = {
          users: Array.isArray(parsed.users) ? parsed.users : seed.users,
          categories: Array.isArray(parsed.categories) && parsed.categories.length > 0 ? parsed.categories : seed.categories,
          products: Array.isArray(parsed.products) ? parsed.products : seed.products,
          orders: Array.isArray(parsed.orders) ? parsed.orders : seed.orders,
          payments: Array.isArray(parsed.payments) ? parsed.payments : seed.payments,
          reviews: Array.isArray(parsed.reviews) ? parsed.reviews : seed.reviews,
        };
      } catch {
        this.store = buildSeedStore();
        this.persistEmbedded();
      }
    } else {
      this.store = buildSeedStore();
      this.persistEmbedded();
    }

    ensureSeedPrivateFiles(this.store);
    this.initialized = true;
    console.log('[PixelMart DB] Ready with embedded persistent 6-collection store.');
  }

  private persistEmbedded(): void {
    if (this.mode !== 'embedded') return;
    ensureStorageDirs();
    const tmp = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), 'utf8');
    fs.renameSync(tmp, STORE_FILE);
  }

  private async ensureMongoIndexes(): Promise<void> {
    await Promise.all([
      // Users
      this.col<UserDoc>('users').createIndex({ email: 1 }, { unique: true }),
      this.col<UserDoc>('users').createIndex({ role: 1, status: 1 }),
      this.col<UserDoc>('users').createIndex({ referralCode: 1 }, { sparse: true }),
      this.col<UserDoc>('users').createIndex({ 'sellerApplication.status': 1 }, { sparse: true }),
      this.col<UserDoc>('users').createIndex({ 'verification.status': 1 }, { sparse: true }),
      this.col<UserDoc>('users').createIndex({ createdAt: -1 }),
      // Categories
      this.col<CategoryDoc>('categories').createIndex({ slug: 1 }, { unique: true }),
      this.col<CategoryDoc>('categories').createIndex({ isConfig: 1, active: 1 }),
      // Products
      this.col<ProductDoc>('products').createIndex({ status: 1, categoryId: 1, price: 1 }),
      this.col<ProductDoc>('products').createIndex({ sellerId: 1, status: 1 }),
      this.col<ProductDoc>('products').createIndex({ status: 1, totalSales: -1 }),
      this.col<ProductDoc>('products').createIndex({ status: 1, ratingAvg: -1, totalSales: -1 }),
      this.col<ProductDoc>('products').createIndex({ status: 1, createdAt: -1 }),
      this.col<ProductDoc>('products').createIndex({ status: 1, updatedAt: -1 }),
      this.col<ProductDoc>('products').createIndex({ status: 1, isFeatured: 1, featuredUntil: 1 }),
      this.col<ProductDoc>('products').createIndex({ status: 1, fileType: 1 }),
      this.col<ProductDoc>('products').createIndex({ status: 1, price: 1 }),
      this.col<ProductDoc>('products').createIndex({ tags: 1 }),
      // Orders
      this.col<OrderDoc>('orders').createIndex({ orderNumber: 1 }, { unique: true }),
      this.col<OrderDoc>('orders').createIndex({ buyerId: 1, createdAt: -1 }),
      this.col<OrderDoc>('orders').createIndex({ buyerId: 1, idempotencyKey: 1 }, { sparse: true }),
      this.col<OrderDoc>('orders').createIndex({ 'items.sellerId': 1, paymentStatus: 1 }),
      this.col<OrderDoc>('orders').createIndex({ 'items.productId': 1, paymentStatus: 1 }),
      this.col<OrderDoc>('orders').createIndex({ paymentStatus: 1, createdAt: -1 }),
      this.col<OrderDoc>('orders').createIndex({ couponCode: 1, paymentStatus: 1 }, { sparse: true }),
      this.col<OrderDoc>('orders').createIndex({ 'refundRequest.status': 1 }, { sparse: true }),
      // Payments
      this.col<PaymentDoc>('payments').createIndex({ transactionId: 1 }, { unique: true }),
      this.col<PaymentDoc>('payments').createIndex({ orderId: 1 }),
      this.col<PaymentDoc>('payments').createIndex({ status: 1, createdAt: -1 }),
      this.col<PaymentDoc>('payments').createIndex({ gatewaySessionId: 1 }, { sparse: true }),
      this.col<PaymentDoc>('payments').createIndex({ gatewayPaymentIntentId: 1 }, { sparse: true }),
      // Reviews
      this.col<ReviewDoc>('reviews').createIndex({ productId: 1, moderationStatus: 1 }),
      this.col<ReviewDoc>('reviews').createIndex({ buyerId: 1, productId: 1 }),
      this.col<ReviewDoc>('reviews').createIndex({ sellerId: 1 }),
      this.col<ReviewDoc>('reviews').createIndex({ moderationStatus: 1, createdAt: -1 }),
    ]);
  }

  private async seedMongoIfEmpty(): Promise<void> {
    const count = await this.col<CategoryDoc>('categories').countDocuments();
    if (count > 0) return;
    const seed = buildSeedStore();
    if (seed.categories.length) await this.col<CategoryDoc>('categories').insertMany(seed.categories);
    if (seed.users.length) await this.col<UserDoc>('users').insertMany(seed.users);
    if (seed.products.length) await this.col<ProductDoc>('products').insertMany(seed.products);
    if (seed.orders.length) await this.col<OrderDoc>('orders').insertMany(seed.orders);
    if (seed.payments.length) await this.col<PaymentDoc>('payments').insertMany(seed.payments);
    if (seed.reviews.length) await this.col<ReviewDoc>('reviews').insertMany(seed.reviews);
  }

  // ---------- USERS ----------
  async listUsers(): Promise<UserDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<UserDoc>('users').find({}).sort({ createdAt: -1 }).toArray();
    }
    return [...this.store.users].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async findUserById(id: string): Promise<UserDoc | null> {
    if (typeof id !== 'string') return null;
    if (this.mode === 'mongodb') return this.col<UserDoc>('users').findOne({ _id: id });
    return this.store.users.find((u) => u._id === id) || null;
  }

  async findUserByEmail(email: string): Promise<UserDoc | null> {
    if (typeof email !== 'string') return null;
    const norm = email.trim().toLowerCase();
    if (this.mode === 'mongodb') return this.col<UserDoc>('users').findOne({ email: norm });
    return this.store.users.find((u) => u.email.toLowerCase() === norm) || null;
  }

  async hasClaimedAdmin(): Promise<boolean> {
    if (this.mode === 'mongodb') {
      const c = await this.col<UserDoc>('users').countDocuments({ role: 'admin', passwordHash: { $ne: null } });
      return c > 0;
    }
    return this.store.users.some((u) => u.role === 'admin' && Boolean(u.passwordHash));
  }

  async countActiveAdmins(): Promise<number> {
    if (this.mode === 'mongodb') {
      return this.col<UserDoc>('users').countDocuments({ role: 'admin', status: 'active' });
    }
    return this.store.users.filter((u) => u.role === 'admin' && u.status === 'active').length;
  }

  async createUser(doc: UserDoc): Promise<UserDoc> {
    if (this.mode === 'mongodb') {
      await this.col<UserDoc>('users').insertOne(doc);
      return doc;
    }
    this.store.users.push(doc);
    this.persistEmbedded();
    return doc;
  }

  async updateUser(id: string, patch: Partial<UserDoc>): Promise<UserDoc | null> {
    const updatedAt = new Date().toISOString();
    if (this.mode === 'mongodb') {
      const res = await this.col<UserDoc>('users').findOneAndUpdate(
        { _id: id },
        { $set: { ...patch, updatedAt } },
        { returnDocument: 'after' }
      );
      return res;
    }
    const idx = this.store.users.findIndex((u) => u._id === id);
    if (idx === -1) return null;
    this.store.users[idx] = { ...this.store.users[idx], ...patch, updatedAt };
    this.persistEmbedded();
    return this.store.users[idx];
  }

  async getUserMap(): Promise<Map<string, UserDoc>> {
    const users = await this.listUsers();
    return new Map(users.map((u) => [u._id, u]));
  }

  async addToWishlistAtomic(userId: string, productId: string): Promise<{ wishlist: string[]; alreadySaved: boolean }> {
    const existingUser = await this.findUserById(userId);
    const current = Array.isArray(existingUser?.wishlist) ? existingUser.wishlist : [];
    const alreadySaved = current.includes(productId);
    if (this.mode === 'mongodb') {
      const updated = await this.col<UserDoc>('users').findOneAndUpdate(
        { _id: userId },
        { $addToSet: { wishlist: productId }, $set: { updatedAt: new Date().toISOString() } },
        { returnDocument: 'after' }
      );
      return { wishlist: Array.isArray(updated?.wishlist) ? updated.wishlist : current, alreadySaved };
    }
    const nextWishlist = alreadySaved ? Array.from(new Set(current)) : Array.from(new Set([...current, productId]));
    const updated = await this.updateUser(userId, { wishlist: nextWishlist });
    return { wishlist: updated?.wishlist || nextWishlist, alreadySaved };
  }

  async removeFromWishlistAtomic(userId: string, productId: string): Promise<string[]> {
    if (this.mode === 'mongodb') {
      const updated = await this.col<UserDoc>('users').findOneAndUpdate(
        { _id: userId },
        { $pull: { wishlist: productId }, $set: { updatedAt: new Date().toISOString() } },
        { returnDocument: 'after' }
      );
      return Array.isArray(updated?.wishlist) ? updated.wishlist : [];
    }
    const existingUser = await this.findUserById(userId);
    const nextWishlist = (existingUser?.wishlist || []).filter((id) => id !== productId);
    const updated = await this.updateUser(userId, { wishlist: nextWishlist });
    return updated?.wishlist || nextWishlist;
  }

  async recordRecentlyViewed(userId: string, productId: string): Promise<void> {
    const user = await this.findUserById(userId);
    if (!user) return;
    const now = new Date().toISOString();
    const prev = Array.isArray(user.recentlyViewed) ? user.recentlyViewed : [];
    const next = [{ productId, viewedAt: now }, ...prev.filter((e) => e.productId !== productId)].slice(0, 12);
    await this.updateUser(userId, { recentlyViewed: next });
  }

  // ---------- CATEGORIES & EMBEDDED COUPONS ----------
  async listCategories(activeOnly = true): Promise<CategoryDoc[]> {
    if (this.mode === 'mongodb') {
      const filter: Record<string, unknown> = { isConfig: { $ne: true } };
      if (activeOnly) filter.active = true;
      return this.col<CategoryDoc>('categories').find(filter).sort({ name: 1 }).toArray();
    }
    return this.store.categories
      .filter((c) => !c.isConfig && (!activeOnly || c.active))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async findCategoryById(id: string): Promise<CategoryDoc | null> {
    if (this.mode === 'mongodb') {
      return this.col<CategoryDoc>('categories').findOne({ _id: id, isConfig: { $ne: true } });
    }
    return this.store.categories.find((c) => c._id === id && !c.isConfig) || null;
  }

  async listCoupons(): Promise<CouponDoc[]> {
    if (this.mode === 'mongodb') {
      const cfg = await this.col<CategoryDoc>('categories').findOne({ _id: PLATFORM_CONFIG_ID });
      return Array.isArray(cfg?.coupons) ? cfg.coupons : [];
    }
    const cfg = this.store.categories.find((c) => c._id === PLATFORM_CONFIG_ID);
    return Array.isArray(cfg?.coupons) ? [...cfg.coupons] : [];
  }

  async saveCoupons(coupons: CouponDoc[]): Promise<void> {
    if (this.mode === 'mongodb') {
      await this.col<CategoryDoc>('categories').updateOne(
        { _id: PLATFORM_CONFIG_ID },
        {
          $set: { coupons },
          $setOnInsert: {
            name: 'Platform Configuration',
            slug: '_platform-config',
            description: 'Internal platform configuration document.',
            active: false,
            isConfig: true,
            createdAt: new Date().toISOString(),
          },
        },
        { upsert: true }
      );
      return;
    }
    const idx = this.store.categories.findIndex((c) => c._id === PLATFORM_CONFIG_ID);
    if (idx >= 0) {
      this.store.categories[idx] = { ...this.store.categories[idx], coupons };
    } else {
      this.store.categories.push({
        _id: PLATFORM_CONFIG_ID,
        name: 'Platform Configuration',
        slug: '_platform-config',
        description: 'Internal platform configuration document.',
        active: false,
        isConfig: true,
        coupons,
        createdAt: new Date().toISOString(),
      });
    }
    this.persistEmbedded();
  }

  async findCategoryBySlug(slug: string): Promise<CategoryDoc | null> {
    const normalized = slug.trim().toLowerCase();
    if (!normalized) return null;
    if (this.mode === 'mongodb') {
      return this.col<CategoryDoc>('categories').findOne({ slug: normalized, isConfig: { $ne: true } });
    }
    return this.store.categories.find((c) => !c.isConfig && c.slug.toLowerCase() === normalized) || null;
  }

  async createCategory(data: {
    name: string;
    slug: string;
    description: string;
    active: boolean;
  }): Promise<CategoryDoc> {
    const doc: CategoryDoc = {
      _id: generateId('cat'),
      name: data.name,
      slug: data.slug,
      description: data.description,
      active: data.active,
      createdAt: new Date().toISOString(),
    };
    if (this.mode === 'mongodb') {
      await this.col<CategoryDoc>('categories').insertOne(doc);
      return doc;
    }
    this.store.categories.push(doc);
    this.persistEmbedded();
    return doc;
  }

  async updateCategory(
    id: string,
    patch: { name?: string; slug?: string; description?: string; active?: boolean }
  ): Promise<CategoryDoc | null> {
    const existing = await this.findCategoryById(id);
    if (!existing) return null;
    const nextFields: Partial<CategoryDoc> = {};
    if (typeof patch.name === 'string') nextFields.name = patch.name;
    if (typeof patch.slug === 'string') nextFields.slug = patch.slug;
    if (typeof patch.description === 'string') nextFields.description = patch.description;
    if (typeof patch.active === 'boolean') nextFields.active = patch.active;

    if (this.mode === 'mongodb') {
      const updated = await this.col<CategoryDoc>('categories').findOneAndUpdate(
        { _id: id, isConfig: { $ne: true } },
        { $set: nextFields },
        { returnDocument: 'after' }
      );
      if (!updated) return null;
      if (typeof nextFields.name === 'string' && nextFields.name !== existing.name) {
        await this.col<ProductDoc>('products').updateMany(
          { categoryId: id },
          { $set: { categoryName: nextFields.name, updatedAt: new Date().toISOString() } }
        );
      }
      return updated;
    }

    const idx = this.store.categories.findIndex((c) => c._id === id && !c.isConfig);
    if (idx === -1) return null;
    const updated: CategoryDoc = { ...this.store.categories[idx], ...nextFields };
    this.store.categories[idx] = updated;
    if (typeof nextFields.name === 'string' && nextFields.name !== existing.name) {
      const now = new Date().toISOString();
      for (const p of this.store.products) {
        if (p.categoryId === id) {
          p.categoryName = nextFields.name;
          p.updatedAt = now;
        }
      }
    }
    this.persistEmbedded();
    return updated;
  }

  async deleteCategory(id: string): Promise<boolean> {
    if (this.mode === 'mongodb') {
      const res = await this.col<CategoryDoc>('categories').deleteOne({ _id: id, isConfig: { $ne: true } });
      return res.deletedCount > 0;
    }
    const idx = this.store.categories.findIndex((c) => c._id === id && !c.isConfig);
    if (idx === -1) return false;
    this.store.categories.splice(idx, 1);
    this.persistEmbedded();
    return true;
  }

  async countProductsByCategory(): Promise<Map<string, { total: number; approved: number }>> {
    const map = new Map<string, { total: number; approved: number }>();
    const products = await this.listAllProducts();
    for (const p of products) {
      const entry = map.get(p.categoryId) || { total: 0, approved: 0 };
      entry.total += 1;
      if (p.status === 'approved') entry.approved += 1;
      map.set(p.categoryId, entry);
    }
    return map;
  }

  async listActivityLogs(limit = 300): Promise<AdminActivityLogDoc[]> {
    const cap = Math.max(1, Math.min(300, limit));
    if (this.mode === 'mongodb') {
      const cfg = await this.col<CategoryDoc>('categories').findOne({ _id: PLATFORM_CONFIG_ID });
      const logs = Array.isArray(cfg?.activityLogs) ? cfg.activityLogs : [];
      return logs.slice(0, cap);
    }
    const cfg = this.store.categories.find((c) => c._id === PLATFORM_CONFIG_ID);
    const logs = Array.isArray(cfg?.activityLogs) ? cfg.activityLogs : [];
    return logs.slice(0, cap);
  }

  async appendActivityLog(entry: AdminActivityLogDoc): Promise<void> {
    if (this.mode === 'mongodb') {
      await this.col<CategoryDoc>('categories').updateOne(
        { _id: PLATFORM_CONFIG_ID },
        {
          $push: {
            activityLogs: {
              $each: [entry],
              $position: 0,
              $slice: 300,
            },
          },
          $setOnInsert: {
            name: 'Platform Configuration',
            slug: '_platform-config',
            description: 'Internal platform configuration document.',
            active: false,
            isConfig: true,
            coupons: [],
            createdAt: new Date().toISOString(),
          },
        },
        { upsert: true }
      );
      return;
    }

    const idx = this.store.categories.findIndex((c) => c._id === PLATFORM_CONFIG_ID);
    if (idx >= 0) {
      const current = Array.isArray(this.store.categories[idx].activityLogs)
        ? this.store.categories[idx].activityLogs!
        : [];
      this.store.categories[idx] = {
        ...this.store.categories[idx],
        activityLogs: [entry, ...current].slice(0, 300),
      };
    } else {
      this.store.categories.push({
        _id: PLATFORM_CONFIG_ID,
        name: 'Platform Configuration',
        slug: '_platform-config',
        description: 'Internal platform configuration document.',
        active: false,
        isConfig: true,
        coupons: [],
        activityLogs: [entry],
        createdAt: new Date().toISOString(),
      });
    }
    this.persistEmbedded();
  }

  // ---- Phase 09 Communication Store (embedded inside __config__ document in categories collection) ----

  private async getPlatformConfigDoc(): Promise<CategoryDoc | null> {
    if (this.mode === 'mongodb') {
      return this.col<CategoryDoc>('categories').findOne({ _id: PLATFORM_CONFIG_ID });
    }
    return this.store.categories.find((c) => c._id === PLATFORM_CONFIG_ID) || null;
  }

  private async setPlatformConfigField<K extends keyof CategoryDoc>(
    field: K,
    value: CategoryDoc[K]
  ): Promise<void> {
    if (this.mode === 'mongodb') {
      await this.col<CategoryDoc>('categories').updateOne(
        { _id: PLATFORM_CONFIG_ID },
        {
          $set: { [field]: value } as Partial<CategoryDoc>,
          $setOnInsert: {
            name: 'Platform Configuration',
            slug: '_platform-config',
            description: 'Internal platform configuration document.',
            active: false,
            isConfig: true,
            coupons: [],
            createdAt: new Date().toISOString(),
          },
        },
        { upsert: true }
      );
      return;
    }

    const idx = this.store.categories.findIndex((c) => c._id === PLATFORM_CONFIG_ID);
    if (idx >= 0) {
      this.store.categories[idx] = { ...this.store.categories[idx], [field]: value };
    } else {
      this.store.categories.push({
        _id: PLATFORM_CONFIG_ID,
        name: 'Platform Configuration',
        slug: '_platform-config',
        description: 'Internal platform configuration document.',
        active: false,
        isConfig: true,
        coupons: [],
        createdAt: new Date().toISOString(),
        [field]: value,
      });
    }
    this.persistEmbedded();
  }

  async listConversationsForUser(userId: string): Promise<ConversationDoc[]> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.conversations) ? cfg.conversations : [];
    return list
      .filter((c) => c.participantIds.includes(userId))
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  }

  async findConversationById(id: string): Promise<ConversationDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.conversations) ? cfg.conversations : [];
    return list.find((c) => c.id === id) || null;
  }

  async findConversationBetween(
    buyerId: string,
    sellerId: string,
    productId?: string
  ): Promise<ConversationDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.conversations) ? cfg.conversations : [];
    return (
      list.find(
        (c) =>
          c.buyerId === buyerId &&
          c.sellerId === sellerId &&
          ((c.productId || '') === (productId || ''))
      ) || null
    );
  }

  async createConversation(doc: ConversationDoc): Promise<ConversationDoc> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.conversations) ? [...cfg.conversations] : [];
    current.unshift(doc);
    await this.setPlatformConfigField('conversations', current.slice(0, 500));
    return doc;
  }

  async appendMessageToConversation(
    conversationId: string,
    message: MessageDoc
  ): Promise<ConversationDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.conversations) ? [...cfg.conversations] : [];
    const idx = current.findIndex((c) => c.id === conversationId);
    if (idx < 0) return null;
    const conv = current[idx];
    const next: ConversationDoc = {
      ...conv,
      messages: [...conv.messages, message].slice(-500),
      lastReadAt: { ...conv.lastReadAt, [message.senderId]: message.createdAt },
      lastMessageAt: message.createdAt,
      updatedAt: message.createdAt,
    };
    current[idx] = next;
    await this.setPlatformConfigField('conversations', current);
    return next;
  }

  async markConversationRead(
    conversationId: string,
    userId: string,
    timestamp = new Date().toISOString()
  ): Promise<ConversationDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.conversations) ? [...cfg.conversations] : [];
    const idx = current.findIndex((c) => c.id === conversationId);
    if (idx < 0) return null;
    const conv = current[idx];
    const next: ConversationDoc = {
      ...conv,
      lastReadAt: { ...conv.lastReadAt, [userId]: timestamp },
      updatedAt: conv.updatedAt,
    };
    current[idx] = next;
    await this.setPlatformConfigField('conversations', current);
    return next;
  }

  async findMessageAttachment(
    attachmentId: string
  ): Promise<{ conversation: ConversationDoc; attachment: ConversationDoc['messages'][number]['attachments'][number] } | null> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.conversations) ? cfg.conversations : [];
    for (const conv of list) {
      for (const msg of conv.messages) {
        const att = msg.attachments.find((a) => a.id === attachmentId);
        if (att) return { conversation: conv, attachment: att };
      }
    }
    return null;
  }

  async listNotificationsForUser(userId: string, limit = 50): Promise<NotificationDoc[]> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.notifications) ? cfg.notifications : [];
    return list
      .filter((n) => n.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  async appendNotification(entry: NotificationDoc): Promise<void> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.notifications) ? cfg.notifications : [];
    await this.setPlatformConfigField('notifications', [entry, ...current].slice(0, 800));
  }

  async markNotificationRead(id: string, userId: string): Promise<NotificationDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.notifications) ? [...cfg.notifications] : [];
    const idx = current.findIndex((n) => n.id === id && n.userId === userId);
    if (idx < 0) return null;
    const updated = { ...current[idx], read: true };
    current[idx] = updated;
    await this.setPlatformConfigField('notifications', current);
    return updated;
  }

  async markAllNotificationsRead(userId: string): Promise<number> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.notifications) ? [...cfg.notifications] : [];
    let count = 0;
    const next = current.map((n) => {
      if (n.userId === userId && !n.read) {
        count += 1;
        return { ...n, read: true };
      }
      return n;
    });
    if (count > 0) {
      await this.setPlatformConfigField('notifications', next);
    }
    return count;
  }

  async listSupportTickets(filter?: { userId?: string; status?: string }): Promise<SupportTicketDoc[]> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.supportTickets) ? cfg.supportTickets : [];
    return list
      .filter((t) => (!filter?.userId || t.userId === filter.userId))
      .filter((t) => (!filter?.status || filter.status === 'all' || t.status === filter.status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async findSupportTicketById(id: string): Promise<SupportTicketDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.supportTickets) ? cfg.supportTickets : [];
    return list.find((t) => t.id === id) || null;
  }

  async createSupportTicket(ticket: SupportTicketDoc): Promise<SupportTicketDoc> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.supportTickets) ? [...cfg.supportTickets] : [];
    current.unshift(ticket);
    await this.setPlatformConfigField('supportTickets', current.slice(0, 400));
    return ticket;
  }

  async appendSupportReply(
    ticketId: string,
    reply: SupportReplyDoc,
    isAdminReply: boolean
  ): Promise<SupportTicketDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.supportTickets) ? [...cfg.supportTickets] : [];
    const idx = current.findIndex((t) => t.id === ticketId);
    if (idx < 0) return null;
    const t = current[idx];
    const nextStatus: SupportTicketStatus =
      isAdminReply && t.status === 'open' ? 'in_progress' : t.status;
    const next: SupportTicketDoc = {
      ...t,
      status: nextStatus,
      messages: [...t.messages, reply].slice(-300),
      lastReadByAdminAt: isAdminReply ? reply.createdAt : t.lastReadByAdminAt,
      lastReadByUserAt: isAdminReply ? t.lastReadByUserAt : reply.createdAt,
      assignedAdminId: isAdminReply ? reply.senderId : t.assignedAdminId,
      updatedAt: reply.createdAt,
    };
    current[idx] = next;
    await this.setPlatformConfigField('supportTickets', current);
    return next;
  }

  async updateSupportTicket(
    ticketId: string,
    patch: Partial<Pick<SupportTicketDoc, 'status' | 'lastReadByAdminAt' | 'lastReadByUserAt' | 'assignedAdminId' | 'updatedAt'>>
  ): Promise<SupportTicketDoc | null> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.supportTickets) ? [...cfg.supportTickets] : [];
    const idx = current.findIndex((t) => t.id === ticketId);
    if (idx < 0) return null;
    const next: SupportTicketDoc = {
      ...current[idx],
      ...patch,
    };
    current[idx] = next;
    await this.setPlatformConfigField('supportTickets', current);
    return next;
  }

  async findSupportAttachment(
    attachmentId: string
  ): Promise<{ ticket: SupportTicketDoc; attachment: SupportTicketDoc['messages'][number]['attachments'][number] } | null> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.supportTickets) ? cfg.supportTickets : [];
    for (const ticket of list) {
      for (const msg of ticket.messages) {
        const att = msg.attachments.find((a) => a.id === attachmentId);
        if (att) return { ticket, attachment: att };
      }
    }
    return null;
  }

  async listEmailLogs(limit = 100): Promise<EmailNotificationDoc[]> {
    const cfg = await this.getPlatformConfigDoc();
    const list = Array.isArray(cfg?.emailLogs) ? cfg.emailLogs : [];
    return list.slice(0, Math.max(1, Math.min(200, limit)));
  }

  async appendEmailLog(entry: EmailNotificationDoc): Promise<void> {
    const cfg = await this.getPlatformConfigDoc();
    const current = Array.isArray(cfg?.emailLogs) ? cfg.emailLogs : [];
    await this.setPlatformConfigField('emailLogs', [entry, ...current].slice(0, 200));
  }

  /**
   * Atomically records a buyer's coupon redemption if the coupon is still active,
   * unexpired, under maxUses, and under perUserLimit for both account ID and canonical email.
   */
  async recordCouponRedemption(codeRaw: string, buyerId: string, buyerEmail?: string): Promise<boolean> {
    const code = codeRaw.trim().toUpperCase();
    if (!code) return false;
    const normEmail = buyerEmail ? normalizeEmailForAbuseCheck(buyerEmail) : '';

    if (this.mode === 'mongodb') {
      const cfg = await this.col<CategoryDoc>('categories').findOne({ _id: PLATFORM_CONFIG_ID });
      const coupons = Array.isArray(cfg?.coupons) ? [...cfg.coupons] : [];
      const idx = coupons.findIndex((c) => c.code.toUpperCase() === code);
      if (idx === -1) return false;
      const coupon = coupons[idx];
      if (!coupon.active) return false;
      if (new Date(coupon.expiresAt).getTime() < Date.now()) return false;
      if (coupon.usedBy.length >= coupon.maxUses) return false;
      const perUserLimit = coupon.perUserLimit ?? 1;
      const userUses = coupon.usedBy.filter((id) => id === buyerId).length;
      const emailUses = normEmail
        ? (coupon.usedByEmails || []).filter((e) => e === normEmail).length
        : 0;
      if (userUses >= perUserLimit || emailUses >= perUserLimit) return false;

      coupon.usedBy = [...coupon.usedBy, buyerId];
      if (normEmail) {
        coupon.usedByEmails = [...(coupon.usedByEmails || []), normEmail];
      }
      coupons[idx] = coupon;
      await this.setPlatformConfigField('coupons', coupons);
      return true;
    }

    const cfg = this.store.categories.find((c) => c._id === PLATFORM_CONFIG_ID);
    const coupon = cfg?.coupons?.find((c) => c.code.toUpperCase() === code);
    if (!coupon || !coupon.active) return false;
    if (new Date(coupon.expiresAt).getTime() < Date.now()) return false;
    if (coupon.usedBy.length >= coupon.maxUses) return false;
    const perUserLimit = coupon.perUserLimit ?? 1;
    const userUses = coupon.usedBy.filter((id) => id === buyerId).length;
    const emailUses = normEmail
      ? (coupon.usedByEmails || []).filter((e) => e === normEmail).length
      : 0;
    if (userUses >= perUserLimit || emailUses >= perUserLimit) return false;
    coupon.usedBy.push(buyerId);
    if (normEmail) {
      coupon.usedByEmails = [...(coupon.usedByEmails || []), normEmail];
    }
    this.persistEmbedded();
    return true;
  }

  // ---------- REFERRALS, REWARDS & ANTI-ABUSE HELPERS ----------
  async findUserByReferralCode(codeRaw: string): Promise<UserDoc | null> {
    const code = (codeRaw || '').trim().toUpperCase();
    if (!code) return null;
    if (this.mode === 'mongodb') {
      return this.col<UserDoc>('users').findOne({ referralCode: code });
    }
    return this.store.users.find((u) => (u.referralCode || '').toUpperCase() === code) || null;
  }

  async ensureUserReferralCode(userId: string): Promise<string> {
    const user = await this.findUserById(userId);
    if (!user) return '';
    if (user.referralCode) return user.referralCode;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateReferralCode();
      const exists = await this.findUserByReferralCode(candidate);
      if (!exists) {
        await this.updateUser(userId, { referralCode: candidate });
        return candidate;
      }
    }
    const fallback = `PM-${userId.slice(-6).toUpperCase()}`;
    await this.updateUser(userId, { referralCode: fallback });
    return fallback;
  }

  async grantRewardPoints(userId: string, tx: RewardTransactionDoc): Promise<number> {
    const user = await this.findUserById(userId);
    if (!user) return 0;
    const currentPoints = Math.max(0, Math.floor(user.rewardPoints || 0));
    const nextBalance = Math.max(0, currentPoints + Math.round(tx.points));
    const nextHistory = [tx, ...(Array.isArray(user.rewardHistory) ? user.rewardHistory : [])].slice(0, 120);
    await this.updateUser(userId, {
      rewardPoints: nextBalance,
      rewardHistory: nextHistory,
    });
    return nextBalance;
  }

  async listReferrals(filter?: { referrerUserId?: string; status?: string }): Promise<ReferralRecordDoc[]> {
    const cfg = await this.getPlatformConfigDoc();
    let list = Array.isArray(cfg?.referrals) ? [...cfg.referrals] : [];
    if (filter?.referrerUserId) {
      list = list.filter((r) => r.referrerUserId === filter.referrerUserId);
    }
    if (filter?.status && filter.status !== 'all') {
      list = list.filter((r) => r.status === filter.status);
    }
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveReferrals(referrals: ReferralRecordDoc[]): Promise<void> {
    await this.setPlatformConfigField('referrals', referrals.slice(0, 1000));
  }

  async createReferral(referral: ReferralRecordDoc): Promise<ReferralRecordDoc> {
    const current = await this.listReferrals();
    await this.saveReferrals([referral, ...current]);
    return referral;
  }

  async updateReferral(
    id: string,
    patch: Partial<ReferralRecordDoc>
  ): Promise<ReferralRecordDoc | null> {
    const current = await this.listReferrals();
    const idx = current.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const updated: ReferralRecordDoc = { ...current[idx], ...patch };
    current[idx] = updated;
    await this.saveReferrals(current);
    return updated;
  }

  async countOpenPendingCouponUses(
    codeRaw: string,
    buyerId: string,
    normalizedEmail: string,
    excludeIdempotencyKey?: string
  ): Promise<number> {
    const code = codeRaw.trim().toUpperCase();
    const cutoffIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    if (this.mode === 'mongodb') {
      const filter: Record<string, unknown> = {
        paymentStatus: 'pending',
        couponCode: code,
        createdAt: { $gte: cutoffIso },
      };
      if (excludeIdempotencyKey) filter.idempotencyKey = { $ne: excludeIdempotencyKey };
      const rows = await this.col<OrderDoc>('orders')
        .find(filter)
        .project<{ buyerId: string; buyerEmail: string }>({ buyerId: 1, buyerEmail: 1 })
        .toArray();
      return rows.filter(
        (o) =>
          o.buyerId === buyerId ||
          normalizeEmailForAbuseCheck(o.buyerEmail) === normalizedEmail
      ).length;
    }
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    return this.store.orders.filter((o) => {
      if (o.paymentStatus !== 'pending') return false;
      if ((o.couponCode || '').toUpperCase() !== code) return false;
      if (excludeIdempotencyKey && o.idempotencyKey === excludeIdempotencyKey) return false;
      if (new Date(o.createdAt).getTime() < cutoff) return false;
      return (
        o.buyerId === buyerId ||
        normalizeEmailForAbuseCheck(o.buyerEmail) === normalizedEmail
      );
    }).length;
  }

  async sumPendingRedeemedPoints(buyerId: string, excludeIdempotencyKey?: string): Promise<number> {
    const cutoffIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    if (this.mode === 'mongodb') {
      const match: Record<string, unknown> = {
        buyerId,
        paymentStatus: 'pending',
        createdAt: { $gte: cutoffIso },
      };
      if (excludeIdempotencyKey) match.idempotencyKey = { $ne: excludeIdempotencyKey };
      const agg = await this.col<OrderDoc>('orders')
        .aggregate([
          { $match: match },
          { $group: { _id: null, total: { $sum: { $ifNull: ['$pointsRedeemed', 0] } } } },
        ])
        .toArray();
      return Math.max(0, Math.floor(Number(agg[0]?.total || 0)));
    }
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    return this.store.orders.reduce((sum, o) => {
      if (o.buyerId !== buyerId || o.paymentStatus !== 'pending') return sum;
      if (excludeIdempotencyKey && o.idempotencyKey === excludeIdempotencyKey) return sum;
      if (new Date(o.createdAt).getTime() < cutoff) return sum;
      return sum + Math.max(0, Math.floor(o.pointsRedeemed || 0));
    }, 0);
  }

  async listEligibleBuyerIdsForProduct(productId: string): Promise<string[]> {
    if (this.mode === 'mongodb') {
      const ids = await this.col<OrderDoc>('orders').distinct('buyerId', {
        paymentStatus: 'paid',
        'items.productId': productId,
      });
      return ids.filter((id): id is string => typeof id === 'string');
    }
    const buyers = new Set<string>();
    for (const o of this.store.orders) {
      if (o.paymentStatus !== 'paid') continue;
      if (o.items.some((i) => i.productId === productId)) {
        buyers.add(o.buyerId);
      }
    }
    return Array.from(buyers);
  }

  // ---------- PRODUCTS ----------
  async listAllProducts(): Promise<ProductDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<ProductDoc>('products').find({}).sort({ createdAt: -1 }).toArray();
    }
    return [...this.store.products].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listApprovedProducts(options?: { featured?: boolean; sort?: 'sales' | 'recent'; limit?: number }): Promise<ProductDoc[]> {
    if (this.mode === 'mongodb') {
      const filter: Record<string, unknown> = { status: 'approved' };
      if (options?.featured) {
        const nowIso = new Date().toISOString();
        filter.isFeatured = true;
        filter.$or = [{ featuredUntil: null }, { featuredUntil: { $exists: false } }, { featuredUntil: { $gt: nowIso } }];
      }
      const sortSpec: Record<string, 1 | -1> =
        options?.sort === 'sales' ? { totalSales: -1, createdAt: -1 } : { createdAt: -1 };
      let cursor = this.col<ProductDoc>('products').find(filter).sort(sortSpec);
      if (options?.limit) cursor = cursor.limit(options.limit);
      return cursor.toArray();
    }
    let items = this.store.products.filter((p) => p.status === 'approved');
    if (options?.featured) items = items.filter((p) => isProductFeaturedActive(p));
    if (options?.sort === 'sales') {
      items.sort((a, b) => b.totalSales - a.totalSales || b.createdAt.localeCompare(a.createdAt));
    } else {
      items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    return options?.limit ? items.slice(0, options.limit) : items;
  }

  async queryApprovedProducts(params: ProductQueryParams): Promise<{
    items: ProductDoc[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    fileTypes: string[];
    availableTags: Array<{ tag: string; count: number }>;
    priceBounds: { min: number; max: number };
  }> {
    const page = Math.max(1, Math.floor(Number(params.page) || 1));
    const pageSize = Math.min(24, Math.max(1, Math.floor(Number(params.pageSize) || 6)));
    const rawQuery = (params.q || '').trim();
    const tokens = rawQuery
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .slice(0, 6);
    const tagFilter = (params.tag || '').trim().toLowerCase();

    if (this.mode === 'mongodb') {
      const andClauses: Record<string, unknown>[] = [{ status: 'approved' }];

      if (params.featured) {
        const nowIso = new Date().toISOString();
        andClauses.push({
          isFeatured: true,
          $or: [{ featuredUntil: null }, { featuredUntil: { $exists: false } }, { featuredUntil: { $gt: nowIso } }],
        });
      }
      if (params.category && params.category !== 'all') {
        const cat = await this.col<CategoryDoc>('categories').findOne({
          isConfig: { $ne: true },
          $or: [{ _id: params.category }, { slug: params.category }],
        });
        const catOr: Record<string, unknown>[] = [
          { categoryId: params.category },
          { categoryName: new RegExp(`^${escapeRegex(params.category)}$`, 'i') },
        ];
        if (cat) catOr.push({ categoryId: cat._id });
        andClauses.push({ $or: catOr });
      }
      if (params.fileType && params.fileType !== 'all') {
        andClauses.push({ fileType: params.fileType.toUpperCase() });
      }
      if (tagFilter) {
        andClauses.push({ tags: new RegExp(`^${escapeRegex(tagFilter)}$`, 'i') });
      }
      if (typeof params.rating === 'number' && !Number.isNaN(params.rating) && params.rating > 0) {
        andClauses.push({ ratingAvg: { $gte: params.rating } });
      }
      if (tokens.length > 0) {
        for (const token of tokens) {
          const rx = new RegExp(escapeRegex(token), 'i');
          const matchingSellers = await this.col<UserDoc>('users')
            .find({
              role: 'seller',
              status: 'active',
              $or: [{ name: rx }, { storeName: rx }],
            })
            .project({ _id: 1 })
            .toArray();
          const sellerIds = matchingSellers.map((s) => String(s._id));
          const tokenOr: Record<string, unknown>[] = [
            { name: rx },
            { shortDescription: rx },
            { fullDescription: rx },
            { tags: rx },
            { categoryName: rx },
            { fileType: rx },
          ];
          if (sellerIds.length > 0) {
            tokenOr.push({ sellerId: { $in: sellerIds } });
          }
          andClauses.push({ $or: tokenOr });
        }
      }

      const match = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

      const pipeline: Record<string, unknown>[] = [
        { $match: match },
        { $addFields: { effectivePrice: { $ifNull: ['$discountPrice', '$price'] } } },
      ];
      const priceCond: Record<string, number> = {};
      if (typeof params.minPrice === 'number' && !Number.isNaN(params.minPrice) && params.minPrice >= 0) {
        priceCond.$gte = params.minPrice;
      }
      if (typeof params.maxPrice === 'number' && !Number.isNaN(params.maxPrice) && params.maxPrice >= 0) {
        priceCond.$lte = params.maxPrice;
      }
      if (Object.keys(priceCond).length > 0) {
        pipeline.push({ $match: { effectivePrice: priceCond } });
      }

      const sortMap: Record<string, Record<string, 1 | -1>> = {
        price_asc: { effectivePrice: 1, createdAt: -1 },
        price_desc: { effectivePrice: -1, createdAt: -1 },
        recent: { createdAt: -1 },
        rating_desc: { ratingAvg: -1, ratingCount: -1, totalSales: -1 },
        popular: { totalSales: -1, ratingAvg: -1 },
      };
      const sortStage = sortMap[params.sort || 'popular'] || sortMap.popular;

      const countPipeline = [...pipeline, { $count: 'total' }];
      const [countRes, facetRows] = await Promise.all([
        this.col<ProductDoc>('products').aggregate(countPipeline).toArray(),
        this.col<ProductDoc>('products')
          .aggregate([
            { $match: { status: 'approved' } },
            { $addFields: { effectivePrice: { $ifNull: ['$discountPrice', '$price'] } } },
            {
              $facet: {
                priceBounds: [
                  { $group: { _id: null, min: { $min: '$effectivePrice' }, max: { $max: '$effectivePrice' } } },
                ],
                fileTypes: [{ $group: { _id: '$fileType' } }, { $sort: { _id: 1 } }],
                tags: [
                  { $unwind: '$tags' },
                  { $group: { _id: { $toLower: '$tags' }, label: { $first: '$tags' }, count: { $sum: 1 } } },
                  { $sort: { count: -1, label: 1 } },
                  { $limit: 14 },
                ],
              },
            },
          ])
          .toArray(),
      ]);

      const total = Number(countRes?.[0]?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const safePage = Math.min(page, totalPages);

      const items = (await this.col<ProductDoc>('products')
        .aggregate([
          ...pipeline,
          { $sort: sortStage },
          { $skip: (safePage - 1) * pageSize },
          { $limit: pageSize },
          { $project: { effectivePrice: 0 } },
        ])
        .toArray()) as ProductDoc[];

      const facetDoc = facetRows?.[0] as
        | {
            priceBounds?: Array<{ min: number; max: number }>;
            fileTypes?: Array<{ _id: string }>;
            tags?: Array<{ label: string; count: number }>;
          }
        | undefined;

      return {
        items,
        total,
        page: safePage,
        pageSize,
        totalPages,
        fileTypes: (facetDoc?.fileTypes || []).map((f) => String(f._id)).filter(Boolean),
        availableTags: (facetDoc?.tags || []).map((t) => ({ tag: String(t.label), count: Number(t.count) })),
        priceBounds: {
          min: Math.floor(Number(facetDoc?.priceBounds?.[0]?.min ?? 0)),
          max: Math.ceil(Number(facetDoc?.priceBounds?.[0]?.max ?? 0)),
        },
      };
    }

    const approved = this.store.products.filter((p) => p.status === 'approved');
    const fileTypes = Array.from(new Set(approved.map((p) => p.fileType))).sort();
    const tagCountMap = new Map<string, { label: string; count: number }>();
    let minBound = approved.length > 0 ? Infinity : 0;
    let maxBound = 0;

    for (const p of approved) {
      const eff = p.discountPrice ?? p.price;
      if (eff < minBound) minBound = eff;
      if (eff > maxBound) maxBound = eff;
      for (const rawTag of p.tags) {
        const key = rawTag.toLowerCase();
        const prev = tagCountMap.get(key);
        if (prev) prev.count += 1;
        else tagCountMap.set(key, { label: rawTag, count: 1 });
      }
    }
    const availableTags = Array.from(tagCountMap.values())
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 14)
      .map((t) => ({ tag: t.label, count: t.count }));

    const userMap = new Map(this.store.users.map((u) => [u._id, u]));

    let filtered = approved;
    if (params.featured) {
      filtered = filtered.filter((p) => isProductFeaturedActive(p));
    }
    if (tokens.length > 0) {
      filtered = filtered.filter((p) => {
        const seller = userMap.get(p.sellerId);
        const haystack = [
          p.name,
          p.shortDescription,
          p.fullDescription,
          p.categoryName,
          p.fileType,
          ...p.tags,
          seller?.name || '',
          seller?.storeName || '',
        ]
          .join(' ')
          .toLowerCase();
        return tokens.every((tok) => haystack.includes(tok));
      });
    }
    if (params.category && params.category !== 'all') {
      const cat = this.store.categories.find(
        (c) => !c.isConfig && (c.slug === params.category || c._id === params.category)
      );
      filtered = filtered.filter(
        (p) =>
          p.categoryId === params.category ||
          p.categoryId === cat?._id ||
          p.categoryName.toLowerCase() === params.category!.toLowerCase()
      );
    }
    if (tagFilter) {
      filtered = filtered.filter((p) => p.tags.some((t) => t.toLowerCase() === tagFilter));
    }
    if (params.fileType && params.fileType !== 'all') {
      filtered = filtered.filter((p) => p.fileType.toUpperCase() === params.fileType!.toUpperCase());
    }
    if (typeof params.minPrice === 'number' && !Number.isNaN(params.minPrice) && params.minPrice >= 0) {
      filtered = filtered.filter((p) => (p.discountPrice ?? p.price) >= params.minPrice!);
    }
    if (typeof params.maxPrice === 'number' && !Number.isNaN(params.maxPrice) && params.maxPrice >= 0) {
      filtered = filtered.filter((p) => (p.discountPrice ?? p.price) <= params.maxPrice!);
    }
    if (typeof params.rating === 'number' && !Number.isNaN(params.rating) && params.rating > 0) {
      filtered = filtered.filter((p) => p.ratingAvg >= params.rating!);
    }

    const sortKey = params.sort || 'popular';
    filtered = [...filtered].sort((a, b) => {
      const pa = a.discountPrice ?? a.price;
      const pb = b.discountPrice ?? b.price;
      if (sortKey === 'price_asc') return pa - pb || b.createdAt.localeCompare(a.createdAt);
      if (sortKey === 'price_desc') return pb - pa || b.createdAt.localeCompare(a.createdAt);
      if (sortKey === 'recent') return b.createdAt.localeCompare(a.createdAt);
      if (sortKey === 'rating_desc') {
        return b.ratingAvg - a.ratingAvg || b.ratingCount - a.ratingCount || b.totalSales - a.totalSales;
      }
      return b.totalSales - a.totalSales || b.ratingAvg - a.ratingAvg;
    });

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const items = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

    return {
      items,
      total,
      page: safePage,
      pageSize,
      totalPages,
      fileTypes,
      availableTags,
      priceBounds: {
        min: minBound === Infinity ? 0 : Math.floor(minBound),
        max: Math.ceil(maxBound),
      },
    };
  }

  async getSearchSuggestions(rawQuery: string): Promise<{
    products: ProductDoc[];
    categories: Array<CategoryDoc & { productCount: number }>;
    tags: Array<{ tag: string; count: number }>;
    creators: Array<UserDoc & { productCount: number }>;
  }> {
    const q = rawQuery.trim().toLowerCase();
    const [approved, categories, users] = await Promise.all([
      this.listApprovedProducts({ sort: 'sales' }),
      this.listCategories(true),
      this.listUsers(),
    ]);

    const catCounts = new Map<string, number>();
    const tagMap = new Map<string, { label: string; count: number }>();
    const sellerCounts = new Map<string, number>();

    for (const p of approved) {
      catCounts.set(p.categoryId, (catCounts.get(p.categoryId) || 0) + 1);
      sellerCounts.set(p.sellerId, (sellerCounts.get(p.sellerId) || 0) + 1);
      for (const rawTag of p.tags) {
        const key = rawTag.toLowerCase();
        const prev = tagMap.get(key);
        if (prev) prev.count += 1;
        else tagMap.set(key, { label: rawTag, count: 1 });
      }
    }

    const sellers = users.filter((u) => u.role === 'seller' && u.status === 'active' && (sellerCounts.get(u._id) || 0) > 0);
    const sellerMap = new Map(sellers.map((s) => [s._id, s]));

    if (!q) {
      return {
        products: approved.slice(0, 4),
        categories: categories
          .map((c) => ({ ...c, productCount: catCounts.get(c._id) || 0 }))
          .filter((c) => c.productCount > 0)
          .sort((a, b) => b.productCount - a.productCount)
          .slice(0, 4),
        tags: Array.from(tagMap.values())
          .sort((a, b) => b.count - a.count)
          .slice(0, 5)
          .map((t) => ({ tag: t.label, count: t.count })),
        creators: [],
      };
    }

    const scoredProducts = approved
      .map((p) => {
        const seller = sellerMap.get(p.sellerId);
        const nameLow = p.name.toLowerCase();
        const catLow = p.categoryName.toLowerCase();
        const fileLow = p.fileType.toLowerCase();
        const tagMatch = p.tags.some((t) => t.toLowerCase().includes(q));
        const descMatch = p.shortDescription.toLowerCase().includes(q);
        const sellerMatch = Boolean(
          seller && (seller.name.toLowerCase().includes(q) || (seller.storeName || '').toLowerCase().includes(q))
        );

        let score = 0;
        if (nameLow.startsWith(q)) score += 100;
        else if (nameLow.includes(q)) score += 60;
        if (tagMatch) score += 40;
        if (catLow.includes(q)) score += 30;
        if (fileLow === q || fileLow.includes(q)) score += 25;
        if (sellerMatch) score += 20;
        if (descMatch) score += 10;
        return { p, score };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || b.p.totalSales - a.p.totalSales)
      .slice(0, 5)
      .map((row) => row.p);

    const matchedCategories = categories
      .filter((c) => c.name.toLowerCase().includes(q) || c.slug.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .map((c) => ({ ...c, productCount: catCounts.get(c._id) || 0 }))
      .slice(0, 4);

    const matchedTags = Array.from(tagMap.values())
      .filter((t) => t.label.toLowerCase().includes(q))
      .sort((a, b) => {
        const aPrefix = a.label.toLowerCase().startsWith(q) ? 1 : 0;
        const bPrefix = b.label.toLowerCase().startsWith(q) ? 1 : 0;
        return bPrefix - aPrefix || b.count - a.count;
      })
      .slice(0, 5)
      .map((t) => ({ tag: t.label, count: t.count }));

    const matchedCreators = sellers
      .filter((s) => s.name.toLowerCase().includes(q) || (s.storeName || '').toLowerCase().includes(q))
      .map((s) => Object.assign({}, s, { productCount: sellerCounts.get(s._id) || 0 }))
      .slice(0, 3);

    return {
      products: scoredProducts,
      categories: matchedCategories,
      tags: matchedTags,
      creators: matchedCreators,
    };
  }

  async findProductById(id: string): Promise<ProductDoc | null> {
    if (typeof id !== 'string') return null;
    if (this.mode === 'mongodb') return this.col<ProductDoc>('products').findOne({ _id: id });
    return this.store.products.find((p) => p._id === id) || null;
  }

  async findProductsByIds(ids: string[]): Promise<ProductDoc[]> {
    const unique = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)));
    if (unique.length === 0) return [];
    if (this.mode === 'mongodb') {
      return this.col<ProductDoc>('products').find({ _id: { $in: unique } }).toArray();
    }
    const idSet = new Set(unique);
    return this.store.products.filter((p) => idSet.has(p._id));
  }

  async listRelatedProducts(categoryId: string, excludeId: string, limit = 3, sourceTags: string[] = []): Promise<ProductDoc[]> {
    const tagSet = new Set(sourceTags.map((t) => t.toLowerCase()));
    const candidates =
      this.mode === 'mongodb'
        ? await this.col<ProductDoc>('products')
            .find({ status: 'approved', _id: { $ne: excludeId } })
            .toArray()
        : this.store.products.filter((p) => p.status === 'approved' && p._id !== excludeId);

    return candidates
      .map((p) => {
        const sameCategory = p.categoryId === categoryId ? 1 : 0;
        const tagOverlap = p.tags.reduce((acc, t) => acc + (tagSet.has(t.toLowerCase()) ? 1 : 0), 0);
        const relevance = sameCategory * 3 + tagOverlap * 2;
        return { p, relevance };
      })
      .filter((row) => row.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance || b.p.totalSales - a.p.totalSales || b.p.ratingAvg - a.p.ratingAvg)
      .slice(0, limit)
      .map((row) => row.p);
  }

  async listProductsBySeller(sellerId: string): Promise<ProductDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<ProductDoc>('products').find({ sellerId }).sort({ createdAt: -1 }).toArray();
    }
    return this.store.products.filter((p) => p.sellerId === sellerId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async createProduct(doc: ProductDoc): Promise<ProductDoc> {
    if (this.mode === 'mongodb') {
      await this.col<ProductDoc>('products').insertOne(doc);
      return doc;
    }
    this.store.products.push(doc);
    this.persistEmbedded();
    return doc;
  }

  async updateProduct(id: string, patch: Partial<ProductDoc>): Promise<ProductDoc | null> {
    const updatedAt = new Date().toISOString();
    if (this.mode === 'mongodb') {
      return this.col<ProductDoc>('products').findOneAndUpdate(
        { _id: id },
        { $set: { ...patch, updatedAt } },
        { returnDocument: 'after' }
      );
    }
    const idx = this.store.products.findIndex((p) => p._id === id);
    if (idx === -1) return null;
    this.store.products[idx] = { ...this.store.products[idx], ...patch, updatedAt };
    this.persistEmbedded();
    return this.store.products[idx];
  }

  async incrementProductSales(id: string, qty: number): Promise<void> {
    if (this.mode === 'mongodb') {
      await this.col<ProductDoc>('products').updateOne({ _id: id }, { $inc: { totalSales: qty } });
      return;
    }
    const prod = this.store.products.find((p) => p._id === id);
    if (prod) {
      prod.totalSales += qty;
      this.persistEmbedded();
    }
  }

  async decrementProductSales(id: string, qty: number): Promise<void> {
    if (qty <= 0) return;
    if (this.mode === 'mongodb') {
      const existing = await this.findProductById(id);
      if (!existing) return;
      const next = Math.max(0, (existing.totalSales || 0) - qty);
      await this.col<ProductDoc>('products').updateOne({ _id: id }, { $set: { totalSales: next } });
      return;
    }
    const prod = this.store.products.find((p) => p._id === id);
    if (prod) {
      prod.totalSales = Math.max(0, (prod.totalSales || 0) - qty);
      this.persistEmbedded();
    }
  }

  async deleteProduct(id: string): Promise<boolean> {
    if (this.mode === 'mongodb') {
      const res = await this.col<ProductDoc>('products').deleteOne({ _id: id });
      return res.deletedCount > 0;
    }
    const before = this.store.products.length;
    this.store.products = this.store.products.filter((p) => p._id !== id);
    if (this.store.products.length !== before) {
      this.persistEmbedded();
      return true;
    }
    return false;
  }

  async recalculateProductRating(productId: string): Promise<void> {
    const activeReviews = await this.listReviewsByProduct(productId, true);
    const count = activeReviews.length;
    const avg = count > 0 ? roundMoney(activeReviews.reduce((s, r) => s + r.rating, 0) / count) : 0;
    await this.updateProduct(productId, { ratingAvg: Number(avg.toFixed(1)), ratingCount: count });
  }

  // ---------- ORDERS ----------
  async listOrders(): Promise<OrderDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<OrderDoc>('orders').find({}).sort({ createdAt: -1 }).toArray();
    }
    return [...this.store.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listOrdersByBuyer(buyerId: string): Promise<OrderDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<OrderDoc>('orders').find({ buyerId }).sort({ createdAt: -1 }).toArray();
    }
    return this.store.orders.filter((o) => o.buyerId === buyerId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listPaidOrdersBySeller(sellerId: string): Promise<OrderDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<OrderDoc>('orders')
        .find({ paymentStatus: 'paid', 'items.sellerId': sellerId })
        .sort({ createdAt: -1 })
        .toArray();
    }
    return this.store.orders
      .filter((o) => o.paymentStatus === 'paid' && o.items.some((i) => i.sellerId === sellerId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async findOrderById(id: string): Promise<OrderDoc | null> {
    if (typeof id !== 'string') return null;
    if (this.mode === 'mongodb') return this.col<OrderDoc>('orders').findOne({ _id: id });
    return this.store.orders.find((o) => o._id === id) || null;
  }

  async findOrderByIdempotencyKey(buyerId: string, idempotencyKey: string): Promise<OrderDoc | null> {
    if (!buyerId || !idempotencyKey) return null;
    if (this.mode === 'mongodb') {
      return this.col<OrderDoc>('orders').findOne({ buyerId, idempotencyKey });
    }
    return this.store.orders.find((o) => o.buyerId === buyerId && o.idempotencyKey === idempotencyKey) || null;
  }

  async listOrdersWithRefundRequests(status?: string): Promise<OrderDoc[]> {
    const valid = status === 'pending' || status === 'approved' || status === 'rejected';
    if (this.mode === 'mongodb') {
      const filter: Record<string, unknown> = valid
        ? { 'refundRequest.status': status }
        : { refundRequest: { $ne: null } };
      return this.col<OrderDoc>('orders').find(filter).sort({ 'refundRequest.requestedAt': -1, updatedAt: -1 }).toArray();
    }
    return this.store.orders
      .filter((o) => Boolean(o.refundRequest) && (!valid || o.refundRequest?.status === status))
      .sort((a, b) => (b.refundRequest?.requestedAt || '').localeCompare(a.refundRequest?.requestedAt || ''));
  }

  async createOrder(doc: OrderDoc): Promise<OrderDoc> {
    if (this.mode === 'mongodb') {
      await this.col<OrderDoc>('orders').insertOne(doc);
      return doc;
    }
    this.store.orders.push(doc);
    this.persistEmbedded();
    return doc;
  }

  async updateOrder(id: string, patch: Partial<OrderDoc>): Promise<OrderDoc | null> {
    const updatedAt = new Date().toISOString();
    if (this.mode === 'mongodb') {
      return this.col<OrderDoc>('orders').findOneAndUpdate(
        { _id: id },
        { $set: { ...patch, updatedAt } },
        { returnDocument: 'after' }
      );
    }
    const idx = this.store.orders.findIndex((o) => o._id === id);
    if (idx === -1) return null;
    this.store.orders[idx] = { ...this.store.orders[idx], ...patch, updatedAt };
    this.persistEmbedded();
    return this.store.orders[idx];
  }

  /**
   * Atomically transitions a pending order to paid/completed exactly once.
   * Returns `{ order, transitioned: true }` only for the caller that won the transition,
   * preventing duplicate sales increments or duplicate coupon redemptions.
   */
  async markOrderPaidIfPending(id: string): Promise<{ order: OrderDoc | null; transitioned: boolean }> {
    const updatedAt = new Date().toISOString();
    if (this.mode === 'mongodb') {
      const updated = await this.col<OrderDoc>('orders').findOneAndUpdate(
        { _id: id, paymentStatus: 'pending' },
        { $set: { paymentStatus: 'paid', orderStatus: 'completed', paidAt: updatedAt, updatedAt } },
        { returnDocument: 'after' }
      );
      if (updated) return { order: updated, transitioned: true };
      const existing = await this.findOrderById(id);
      return { order: existing, transitioned: false };
    }
    const idx = this.store.orders.findIndex((o) => o._id === id);
    if (idx === -1) return { order: null, transitioned: false };
    if (this.store.orders[idx].paymentStatus !== 'pending') {
      return { order: this.store.orders[idx], transitioned: false };
    }
    this.store.orders[idx] = {
      ...this.store.orders[idx],
      paymentStatus: 'paid',
      orderStatus: 'completed',
      paidAt: updatedAt,
      updatedAt,
    };
    this.persistEmbedded();
    return { order: this.store.orders[idx], transitioned: true };
  }

  /**
   * Atomically transitions a paid order to refunded exactly once.
   */
  async markOrderRefundedIfPaid(
    id: string,
    refundRequestPatch?: OrderDoc['refundRequest']
  ): Promise<{ order: OrderDoc | null; transitioned: boolean }> {
    const updatedAt = new Date().toISOString();
    const setFields: Partial<OrderDoc> = {
      paymentStatus: 'refunded',
      orderStatus: 'refunded',
      refundedAt: updatedAt,
      updatedAt,
    };
    if (refundRequestPatch) {
      setFields.refundRequest = refundRequestPatch;
    }
    if (this.mode === 'mongodb') {
      const updated = await this.col<OrderDoc>('orders').findOneAndUpdate(
        { _id: id, paymentStatus: 'paid' },
        { $set: setFields },
        { returnDocument: 'after' }
      );
      if (updated) return { order: updated, transitioned: true };
      const existing = await this.findOrderById(id);
      return { order: existing, transitioned: false };
    }
    const idx = this.store.orders.findIndex((o) => o._id === id);
    if (idx === -1) return { order: null, transitioned: false };
    if (this.store.orders[idx].paymentStatus !== 'paid') {
      return { order: this.store.orders[idx], transitioned: false };
    }
    this.store.orders[idx] = { ...this.store.orders[idx], ...setFields };
    this.persistEmbedded();
    return { order: this.store.orders[idx], transitioned: true };
  }

  // ---------- PAYMENTS ----------
  async listPayments(): Promise<PaymentDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<PaymentDoc>('payments').find({}).sort({ createdAt: -1 }).toArray();
    }
    return [...this.store.payments].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listPaymentsByBuyer(buyerId: string): Promise<PaymentDoc[]> {
    if (this.mode === 'mongodb') {
      return this.col<PaymentDoc>('payments').find({ buyerId }).sort({ createdAt: -1 }).toArray();
    }
    return this.store.payments.filter((p) => p.buyerId === buyerId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async findPaymentById(id: string): Promise<PaymentDoc | null> {
    if (this.mode === 'mongodb') return this.col<PaymentDoc>('payments').findOne({ _id: id });
    return this.store.payments.find((p) => p._id === id) || null;
  }

  async findPaymentByOrderId(orderId: string): Promise<PaymentDoc | null> {
    if (typeof orderId !== 'string') return null;
    if (this.mode === 'mongodb') return this.col<PaymentDoc>('payments').findOne({ orderId });
    return this.store.payments.find((p) => p.orderId === orderId) || null;
  }

  async findPaymentBySessionId(sessionId: string): Promise<PaymentDoc | null> {
    if (this.mode === 'mongodb') return this.col<PaymentDoc>('payments').findOne({ gatewaySessionId: sessionId });
    return this.store.payments.find((p) => p.gatewaySessionId === sessionId) || null;
  }

  async findPaymentByPaymentIntentId(paymentIntentId: string): Promise<PaymentDoc | null> {
    if (!paymentIntentId) return null;
    if (this.mode === 'mongodb') return this.col<PaymentDoc>('payments').findOne({ gatewayPaymentIntentId: paymentIntentId });
    return this.store.payments.find((p) => p.gatewayPaymentIntentId === paymentIntentId) || null;
  }

  async recordWebhookEvent(paymentId: string, eventId: string): Promise<boolean> {
    if (!paymentId || !eventId) return false;
    if (this.mode === 'mongodb') {
      const res = await this.col<PaymentDoc>('payments').updateOne(
        { _id: paymentId, processedWebhookEvents: { $ne: eventId } },
        { $push: { processedWebhookEvents: { $each: [eventId], $position: 0, $slice: 20 } } }
      );
      return res.modifiedCount > 0;
    }
    const pay = this.store.payments.find((p) => p._id === paymentId);
    if (!pay) return false;
    const prev = Array.isArray(pay.processedWebhookEvents) ? pay.processedWebhookEvents : [];
    if (prev.includes(eventId)) return false;
    pay.processedWebhookEvents = [eventId, ...prev].slice(0, 20);
    this.persistEmbedded();
    return true;
  }

  async createPayment(doc: PaymentDoc): Promise<PaymentDoc> {
    if (this.mode === 'mongodb') {
      await this.col<PaymentDoc>('payments').insertOne(doc);
      return doc;
    }
    this.store.payments.push(doc);
    this.persistEmbedded();
    return doc;
  }

  async updatePayment(id: string, patch: Partial<PaymentDoc>): Promise<PaymentDoc | null> {
    if (this.mode === 'mongodb') {
      return this.col<PaymentDoc>('payments').findOneAndUpdate(
        { _id: id },
        { $set: patch },
        { returnDocument: 'after' }
      );
    }
    const idx = this.store.payments.findIndex((p) => p._id === id);
    if (idx === -1) return null;
    this.store.payments[idx] = { ...this.store.payments[idx], ...patch };
    this.persistEmbedded();
    return this.store.payments[idx];
  }

  // ---------- REVIEWS ----------
  async listReviews(activeOnly = false): Promise<ReviewDoc[]> {
    if (this.mode === 'mongodb') {
      const filter = activeOnly ? { moderationStatus: 'active' as const } : {};
      return this.col<ReviewDoc>('reviews').find(filter).sort({ createdAt: -1 }).toArray();
    }
    return this.store.reviews
      .filter((r) => !activeOnly || r.moderationStatus === 'active')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listReviewsByProduct(productId: string, activeOnly = true): Promise<ReviewDoc[]> {
    if (this.mode === 'mongodb') {
      const filter: Record<string, unknown> = { productId };
      if (activeOnly) filter.moderationStatus = 'active';
      return this.col<ReviewDoc>('reviews').find(filter).sort({ createdAt: -1 }).toArray();
    }
    return this.store.reviews
      .filter((r) => r.productId === productId && (!activeOnly || r.moderationStatus === 'active'))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listReviewsByBuyer(buyerId: string, activeOnly = false): Promise<ReviewDoc[]> {
    if (this.mode === 'mongodb') {
      const filter: Record<string, unknown> = { buyerId };
      if (activeOnly) filter.moderationStatus = 'active';
      return this.col<ReviewDoc>('reviews').find(filter).sort({ createdAt: -1 }).toArray();
    }
    return this.store.reviews
      .filter((r) => r.buyerId === buyerId && (!activeOnly || r.moderationStatus === 'active'))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listReviewsBySeller(sellerId: string, activeOnly = true): Promise<ReviewDoc[]> {
    if (this.mode === 'mongodb') {
      const filter: Record<string, unknown> = { sellerId };
      if (activeOnly) filter.moderationStatus = 'active';
      return this.col<ReviewDoc>('reviews').find(filter).sort({ createdAt: -1 }).toArray();
    }
    return this.store.reviews
      .filter((r) => r.sellerId === sellerId && (!activeOnly || r.moderationStatus === 'active'))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async findReviewById(id: string): Promise<ReviewDoc | null> {
    if (this.mode === 'mongodb') return this.col<ReviewDoc>('reviews').findOne({ _id: id });
    return this.store.reviews.find((r) => r._id === id) || null;
  }

  async createReview(doc: ReviewDoc): Promise<ReviewDoc> {
    if (this.mode === 'mongodb') {
      await this.col<ReviewDoc>('reviews').insertOne(doc);
      return doc;
    }
    this.store.reviews.push(doc);
    this.persistEmbedded();
    return doc;
  }

  async updateReview(id: string, patch: Partial<ReviewDoc>): Promise<ReviewDoc | null> {
    const updatedAt = new Date().toISOString();
    if (this.mode === 'mongodb') {
      return this.col<ReviewDoc>('reviews').findOneAndUpdate(
        { _id: id },
        { $set: { ...patch, updatedAt } },
        { returnDocument: 'after' }
      );
    }
    const idx = this.store.reviews.findIndex((r) => r._id === id);
    if (idx === -1) return null;
    this.store.reviews[idx] = { ...this.store.reviews[idx], ...patch, updatedAt };
    this.persistEmbedded();
    return this.store.reviews[idx];
  }

  async deleteReview(id: string): Promise<boolean> {
    if (this.mode === 'mongodb') {
      const res = await this.col<ReviewDoc>('reviews').deleteOne({ _id: id });
      return res.deletedCount > 0;
    }
    const before = this.store.reviews.length;
    this.store.reviews = this.store.reviews.filter((r) => r._id !== id);
    if (this.store.reviews.length !== before) {
      this.persistEmbedded();
      return true;
    }
    return false;
  }

  // ---------- AGGREGATION PIPELINES (DASHBOARD STATS) ----------
  async getBuyerStats(buyerId: string) {
    const [orders, myReviews] = await Promise.all([
      this.listOrdersByBuyer(buyerId),
      this.listReviewsByBuyer(buyerId, true),
    ]);
    const referencedIds = orders.flatMap((o) => o.items.map((i) => i.productId));
    const referencedProducts = await this.findProductsByIds(referencedIds);
    const productMap = new Map(referencedProducts.map((p) => [p._id, p]));
    const paidOrders = orders.filter((o) => o.paymentStatus === 'paid');
    const reviewedProductIds = new Set(myReviews.map((r) => r.productId));

    const totalSpent = roundMoney(paidOrders.reduce((s, o) => s + o.totalAmount, 0));
    const uniqueDownloadable = new Set<string>();
    const recentDownloads: Array<{
      orderId: string;
      orderNumber: string;
      productId: string;
      productName: string;
      fileType: string;
      fileSize: string;
      downloadCount: number;
      lastDownloadedAt: string;
    }> = [];
    const eligibleMap = new Map<string, { productId: string; productName: string; orderId: string; thumbnail: string }>();

    for (const order of paidOrders) {
      for (const item of order.items) {
        uniqueDownloadable.add(item.productId);
        if (item.lastDownloadedAt) {
          recentDownloads.push({
            orderId: order._id,
            orderNumber: order.orderNumber,
            productId: item.productId,
            productName: item.productName,
            fileType: item.fileType,
            fileSize: item.fileSize,
            downloadCount: item.downloadCount,
            lastDownloadedAt: item.lastDownloadedAt,
          });
        }
        const live = productMap.get(item.productId);
        if (!reviewedProductIds.has(item.productId) && !eligibleMap.has(item.productId) && live && live.sellerId !== buyerId) {
          eligibleMap.set(item.productId, {
            productId: item.productId,
            productName: item.productName,
            orderId: order._id,
            thumbnail: item.thumbnail,
          });
        }
      }
    }

    recentDownloads.sort((a, b) => b.lastDownloadedAt.localeCompare(a.lastDownloadedAt));

    const user = await this.findUserById(buyerId);
    const wishlistCount = Array.isArray(user?.wishlist) ? new Set(user.wishlist).size : 0;
    let totalDownloadsCount = 0;
    let updatesAvailableCount = 0;
    const countedUpdateProducts = new Set<string>();
    for (const order of paidOrders) {
      for (const item of order.items) {
        totalDownloadsCount += item.downloadCount || 0;
        const live = productMap.get(item.productId);
        if (
          live &&
          live.status === 'approved' &&
          live.version !== item.purchasedVersion &&
          !countedUpdateProducts.has(item.productId)
        ) {
          countedUpdateProducts.add(item.productId);
          updatesAvailableCount += 1;
        }
      }
    }

    return {
      totalPurchases: paidOrders.length,
      totalSpent,
      downloadableProducts: uniqueDownloadable.size,
      totalDownloadsCount,
      updatesAvailableCount,
      wishlistCount,
      totalReviews: myReviews.length,
      recentOrders: orders.slice(0, 5).map((o) => sanitizeOrder(o, productMap)),
      recentDownloads: recentDownloads.slice(0, 5),
      eligibleReviewProducts: Array.from(eligibleMap.values()),
    };
  }

  async getBuyerDownloadLibrary(buyerId: string) {
    const orders = await this.listOrdersByBuyer(buyerId);
    const paidOrders = orders.filter((o) => o.paymentStatus === 'paid');
    const productIds = paidOrders.flatMap((o) => o.items.map((i) => i.productId));
    const [products, userMap] = await Promise.all([
      this.findProductsByIds(productIds),
      this.getUserMap(),
    ]);
    const productMap = new Map(products.map((p) => [p._id, p]));

    const libraryMap = new Map<
      string,
      {
        orderId: string;
        orderNumber: string;
        purchaseDate: string;
        productId: string;
        productName: string;
        thumbnail: string;
        sellerId: string;
        sellerName: string;
        categoryName: string;
        fileType: string;
        fileSize: string;
        purchasedVersion: string;
        latestVersion: string;
        hasUpdate: boolean;
        hasFile: boolean;
        downloadCount: number;
        lastDownloadedAt?: string;
        updateNotes: Array<{ version: string; note: string; updatedAt: string }>;
      }
    >();

    const history: Array<{
      id: string;
      orderId: string;
      orderNumber: string;
      productId: string;
      productName: string;
      thumbnail: string;
      fileType: string;
      fileSize: string;
      version: string;
      downloadedAt: string;
    }> = [];

    for (const order of paidOrders) {
      for (const item of order.items) {
        const live = productMap.get(item.productId);
        const seller = live ? userMap.get(live.sellerId) : undefined;
        const latestVersion = live?.version || item.purchasedVersion;
        const hasUpdate = Boolean(
          live && live.status === 'approved' && latestVersion !== item.purchasedVersion
        );
        const existing = libraryMap.get(item.productId);

        if (!existing) {
          libraryMap.set(item.productId, {
            orderId: order._id,
            orderNumber: order.orderNumber,
            purchaseDate: order.createdAt,
            productId: item.productId,
            productName: live?.name || item.productName,
            thumbnail: live?.thumbnail || item.thumbnail,
            sellerId: item.sellerId,
            sellerName: seller?.storeName || seller?.name || item.sellerName,
            categoryName: live?.categoryName || 'Digital Asset',
            fileType: live?.fileType || item.fileType,
            fileSize: live?.fileSize || item.fileSize,
            purchasedVersion: item.purchasedVersion,
            latestVersion,
            hasUpdate,
            hasFile: Boolean(live?.storageKey),
            downloadCount: item.downloadCount || 0,
            lastDownloadedAt: item.lastDownloadedAt,
            updateNotes: Array.isArray(live?.updateNotes) ? live.updateNotes : [],
          });
        } else {
          existing.downloadCount += item.downloadCount || 0;
          if (item.lastDownloadedAt && (!existing.lastDownloadedAt || item.lastDownloadedAt > existing.lastDownloadedAt)) {
            existing.lastDownloadedAt = item.lastDownloadedAt;
          }
          if (hasUpdate) existing.hasUpdate = true;
        }

        const entries = Array.isArray(item.downloadHistory) ? item.downloadHistory : [];
        if (entries.length > 0) {
          for (let idx = 0; idx < entries.length; idx++) {
            const ev = entries[idx];
            history.push({
              id: `${order._id}-${item.productId}-${ev.downloadedAt}-${idx}`,
              orderId: order._id,
              orderNumber: order.orderNumber,
              productId: item.productId,
              productName: live?.name || item.productName,
              thumbnail: live?.thumbnail || item.thumbnail,
              fileType: live?.fileType || item.fileType,
              fileSize: live?.fileSize || item.fileSize,
              version: ev.version,
              downloadedAt: ev.downloadedAt,
            });
          }
        } else if (item.lastDownloadedAt) {
          history.push({
            id: `${order._id}-${item.productId}-${item.lastDownloadedAt}`,
            orderId: order._id,
            orderNumber: order.orderNumber,
            productId: item.productId,
            productName: live?.name || item.productName,
            thumbnail: live?.thumbnail || item.thumbnail,
            fileType: live?.fileType || item.fileType,
            fileSize: live?.fileSize || item.fileSize,
            version: item.purchasedVersion,
            downloadedAt: item.lastDownloadedAt,
          });
        }
      }
    }

    history.sort((a, b) => b.downloadedAt.localeCompare(a.downloadedAt));
    const library = Array.from(libraryMap.values()).sort((a, b) => {
      if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
      return b.purchaseDate.localeCompare(a.purchaseDate);
    });

    const updates = library
      .flatMap((entry) =>
        entry.updateNotes.map((note) => ({
          productId: entry.productId,
          productName: entry.productName,
          thumbnail: entry.thumbnail,
          orderId: entry.orderId,
          orderNumber: entry.orderNumber,
          purchasedVersion: entry.purchasedVersion,
          latestVersion: entry.latestVersion,
          hasUpdate: entry.hasUpdate,
          version: note.version,
          note: note.note,
          updatedAt: note.updatedAt,
        }))
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return {
      library,
      history: history.slice(0, 100),
      updates,
    };
  }

  async getSellerStats(sellerId: string, months = 6) {
    const windowMonths = months === 12 ? 12 : 6;
    const seller = await this.findUserById(sellerId);
    const products = await this.listProductsBySeller(sellerId);

    const statusCounts = { approved: 0, pending: 0, rejected: 0, archived: 0 };
    for (const p of products) {
      if (p.status === 'approved') statusCounts.approved++;
      else if (p.status === 'pending') statusCounts.pending++;
      else if (p.status === 'rejected') statusCounts.rejected++;
      else if (p.status === 'archived') statusCounts.archived++;
    }

    let totalSales = 0;
    let grossSales = 0;
    let platformCommission = 0;
    let estimatedEarnings = 0;
    let pendingOrdersCount = 0;
    let refundedOrdersCount = 0;
    let refundedAmount = 0;
    const paidOrderIds = new Set<string>();
    const monthlyMap = new Map<
      string,
      { orders: Set<string>; sales: number; gross: number; commission: number; earnings: number }
    >();
    const prodPerfMap = new Map<
      string,
      { unitsSold: number; grossRevenue: number; commission: number; netEarnings: number; lastSoldAt?: string }
    >();

    if (this.mode === 'mongodb') {
      const [paidOrders, pendingAgg, refundedOrders] = await Promise.all([
        this.col<OrderDoc>('orders')
          .find({ paymentStatus: 'paid', 'items.sellerId': sellerId })
          .sort({ createdAt: -1 })
          .toArray(),
        this.col<OrderDoc>('orders').countDocuments({
          paymentStatus: { $in: ['pending'] },
          'items.sellerId': sellerId,
        }),
        this.col<OrderDoc>('orders')
          .find({ paymentStatus: 'refunded', 'items.sellerId': sellerId })
          .toArray(),
      ]);
      pendingOrdersCount = pendingAgg;
      refundedOrdersCount = refundedOrders.length;
      for (const ro of refundedOrders) {
        for (const item of ro.items) {
          if (item.sellerId === sellerId) refundedAmount += item.lineTotal;
        }
      }

      for (const order of paidOrders) {
        const mKey = formatMonthKey(order.createdAt);
        for (const item of order.items) {
          if (item.sellerId !== sellerId) continue;
          paidOrderIds.add(order._id);
          const itemGross = roundMoney(item.lineTotal);
          const itemComm = roundMoney(itemGross * 0.1);
          const itemNet = roundMoney(itemGross - itemComm);
          totalSales += item.quantity;
          grossSales += itemGross;
          platformCommission += itemComm;
          estimatedEarnings += itemNet;

          const prevM = monthlyMap.get(mKey) || {
            orders: new Set<string>(),
            sales: 0,
            gross: 0,
            commission: 0,
            earnings: 0,
          };
          prevM.orders.add(order._id);
          prevM.sales += item.quantity;
          prevM.gross = roundMoney(prevM.gross + itemGross);
          prevM.commission = roundMoney(prevM.commission + itemComm);
          prevM.earnings = roundMoney(prevM.earnings + itemNet);
          monthlyMap.set(mKey, prevM);

          const prevP = prodPerfMap.get(item.productId) || {
            unitsSold: 0,
            grossRevenue: 0,
            commission: 0,
            netEarnings: 0,
          };
          prevP.unitsSold += item.quantity;
          prevP.grossRevenue = roundMoney(prevP.grossRevenue + itemGross);
          prevP.commission = roundMoney(prevP.commission + itemComm);
          prevP.netEarnings = roundMoney(prevP.netEarnings + itemNet);
          if (!prevP.lastSoldAt || order.createdAt > prevP.lastSoldAt) {
            prevP.lastSoldAt = order.createdAt;
          }
          prodPerfMap.set(item.productId, prevP);
        }
      }
    } else {
      for (const order of this.store.orders) {
        const hasSellerItem = order.items.some((i) => i.sellerId === sellerId);
        if (!hasSellerItem) continue;
        if (order.paymentStatus === 'pending') {
          pendingOrdersCount++;
          continue;
        }
        if (order.paymentStatus === 'refunded') {
          refundedOrdersCount++;
          for (const item of order.items) {
            if (item.sellerId === sellerId) refundedAmount += item.lineTotal;
          }
          continue;
        }
        if (order.paymentStatus !== 'paid') continue;

        const mKey = formatMonthKey(order.createdAt);
        for (const item of order.items) {
          if (item.sellerId !== sellerId) continue;
          paidOrderIds.add(order._id);
          const itemGross = roundMoney(item.lineTotal);
          const itemComm = roundMoney(itemGross * 0.1);
          const itemNet = roundMoney(itemGross - itemComm);
          totalSales += item.quantity;
          grossSales += itemGross;
          platformCommission += itemComm;
          estimatedEarnings += itemNet;

          const prevM = monthlyMap.get(mKey) || {
            orders: new Set<string>(),
            sales: 0,
            gross: 0,
            commission: 0,
            earnings: 0,
          };
          prevM.orders.add(order._id);
          prevM.sales += item.quantity;
          prevM.gross = roundMoney(prevM.gross + itemGross);
          prevM.commission = roundMoney(prevM.commission + itemComm);
          prevM.earnings = roundMoney(prevM.earnings + itemNet);
          monthlyMap.set(mKey, prevM);

          const prevP = prodPerfMap.get(item.productId) || {
            unitsSold: 0,
            grossRevenue: 0,
            commission: 0,
            netEarnings: 0,
          };
          prevP.unitsSold += item.quantity;
          prevP.grossRevenue = roundMoney(prevP.grossRevenue + itemGross);
          prevP.commission = roundMoney(prevP.commission + itemComm);
          prevP.netEarnings = roundMoney(prevP.netEarnings + itemNet);
          if (!prevP.lastSoldAt || order.createdAt > prevP.lastSoldAt) {
            prevP.lastSoldAt = order.createdAt;
          }
          prodPerfMap.set(item.productId, prevP);
        }
      }
    }

    const activeReviews = await this.listReviewsBySeller(sellerId, true);
    const averageRating =
      activeReviews.length > 0
        ? Number((activeReviews.reduce((s, r) => s + r.rating, 0) / activeReviews.length).toFixed(1))
        : 0;

    const ratingDistribution: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    const reviewCountByProduct = new Map<string, number>();
    for (const r of activeReviews) {
      const bucket = Math.min(5, Math.max(1, Math.round(r.rating)));
      ratingDistribution[bucket] = (ratingDistribution[bucket] || 0) + 1;
      reviewCountByProduct.set(r.productId, (reviewCountByProduct.get(r.productId) || 0) + 1);
    }

    const roundedGross = roundMoney(grossSales);
    const roundedComm = roundMoney(platformCommission);
    const roundedEarnings = roundMoney(estimatedEarnings);
    const paidOrdersCount = paidOrderIds.size;
    const averageOrderValue = paidOrdersCount > 0 ? roundMoney(roundedGross / paidOrdersCount) : 0;

    const monthlySeries = buildRecentMonthKeys(windowMonths).map((key) => {
      const row = monthlyMap.get(key);
      return {
        month: formatMonthLabel(key),
        monthKey: key,
        orders: row ? row.orders.size : 0,
        sales: row?.sales || 0,
        gross: row?.gross || 0,
        commission: row?.commission || 0,
        earnings: row?.earnings || 0,
      };
    });

    const productPerformance = products
      .map((p) => {
        const perf = prodPerfMap.get(p._id);
        const grossRevenue = perf?.grossRevenue || 0;
        const revenueShare = roundedGross > 0 ? Number(((grossRevenue / roundedGross) * 100).toFixed(1)) : 0;
        return {
          productId: p._id,
          name: p.name,
          categoryName: p.categoryName,
          status: p.status,
          version: p.version,
          price: p.discountPrice ?? p.price,
          unitsSold: perf?.unitsSold || 0,
          grossRevenue,
          commission: perf?.commission || 0,
          netEarnings: perf?.netEarnings || 0,
          revenueShare,
          ratingAvg: p.ratingAvg,
          reviewCount: reviewCountByProduct.get(p._id) ?? p.ratingCount,
          lastSoldAt: perf?.lastSoldAt,
        };
      })
      .sort((a, b) => b.grossRevenue - a.grossRevenue || b.unitsSold - a.unitsSold);

    const bestSelling = [...products]
      .sort((a, b) => b.totalSales - a.totalSales)
      .slice(0, 5)
      .map((p) => sanitizeProduct(p, seller));

    return {
      totalProducts: products.length,
      approvedProducts: statusCounts.approved,
      pendingProducts: statusCounts.pending,
      rejectedProducts: statusCounts.rejected,
      archivedProducts: statusCounts.archived,
      totalSales,
      paidOrdersCount,
      pendingOrdersCount,
      refundedOrdersCount,
      refundedAmount: roundMoney(refundedAmount),
      grossSales: roundedGross,
      platformCommission: roundedComm,
      estimatedEarnings: roundedEarnings,
      averageOrderValue,
      commissionRate: 0.1,
      sellerShareRate: 0.9,
      averageRating,
      totalReviews: activeReviews.length,
      ratingDistribution,
      monthsWindow: windowMonths,
      monthlySeries,
      productPerformance,
      bestSelling,
    };
  }

  async getAdminStats(months = 6) {
    const windowMonths = months === 12 ? 12 : 6;
    const monthKeys = buildRecentMonthKeys(windowMonths);

    if (this.mode === 'mongodb') {
      const [
        userAgg,
        blockedUsers,
        activeAdmins,
        prodAgg,
        orderAgg,
        catAgg,
        userMonthAgg,
        pendingSellerApps,
        pendingVerifications,
        reviewAgg,
      ] = await Promise.all([
        this.col<UserDoc>('users').aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]).toArray(),
        this.col<UserDoc>('users').countDocuments({ status: 'blocked' }),
        this.col<UserDoc>('users').countDocuments({ role: 'admin', status: 'active' }),
        this.col<ProductDoc>('products').aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
        this.col<OrderDoc>('orders')
          .aggregate([
            {
              $group: {
                _id: { month: { $substrBytes: ['$createdAt', 0, 7] }, paid: { $eq: ['$paymentStatus', 'paid'] } },
                orders: { $sum: 1 },
                revenue: { $sum: '$totalAmount' },
                commission: {
                  $sum: {
                    $reduce: {
                      input: '$items',
                      initialValue: 0,
                      in: { $add: ['$$value', '$$this.commission'] },
                    },
                  },
                },
              },
            },
          ])
          .toArray(),
        this.col<ProductDoc>('products')
          .aggregate([{ $match: { status: { $ne: 'archived' } } }, { $group: { _id: '$categoryName', count: { $sum: 1 } } }, { $sort: { count: -1 } }])
          .toArray(),
        this.col<UserDoc>('users')
          .aggregate([{ $group: { _id: { $substrBytes: ['$createdAt', 0, 7] }, count: { $sum: 1 } } }])
          .toArray(),
        this.col<UserDoc>('users').countDocuments({ 'sellerApplication.status': 'pending' }),
        this.col<UserDoc>('users').countDocuments({ 'verification.status': 'pending' }),
        this.col<ReviewDoc>('reviews').aggregate([{ $group: { _id: '$moderationStatus', count: { $sum: 1 } } }]).toArray(),
      ]);

      const roleCounts = new Map(userAgg.map((r) => [String(r._id), Number(r.count)]));
      const statusCounts = new Map(prodAgg.map((r) => [String(r._id), Number(r.count)]));
      const revStatusCounts = new Map(reviewAgg.map((r) => [String(r._id), Number(r.count)]));
      const revMap = new Map<string, { orders: number; revenue: number; commission: number }>();
      let totalOrders = 0;
      let paidOrders = 0;
      let verifiedGrossRevenue = 0;
      let platformCommissionTotal = 0;
      for (const row of orderAgg) {
        totalOrders += Number(row.orders || 0);
        if (row._id?.paid) {
          paidOrders += Number(row.orders || 0);
          verifiedGrossRevenue += Number(row.revenue || 0);
          platformCommissionTotal += Number(row.commission || 0);
          revMap.set(String(row._id.month), {
            orders: Number(row.orders || 0),
            revenue: roundMoney(Number(row.revenue || 0)),
            commission: roundMoney(Number(row.commission || 0)),
          });
        }
      }
      const regMap = new Map(userMonthAgg.map((r) => [String(r._id), Number(r.count)]));
      const [recentLogs, pendingRefunds, refundedAgg] = await Promise.all([
        this.listActivityLogs(6),
        this.col<OrderDoc>('orders').countDocuments({ 'refundRequest.status': 'pending' }),
        this.col<OrderDoc>('orders')
          .aggregate([
            { $match: { paymentStatus: 'refunded' } },
            { $group: { _id: null, count: { $sum: 1 }, volume: { $sum: '$totalAmount' } } },
          ])
          .toArray(),
      ]);
      const refundedOrders = Number(refundedAgg[0]?.count || 0);
      const refundedVolume = roundMoney(Number(refundedAgg[0]?.volume || 0));
      return {
        totalUsers: Array.from(roleCounts.values()).reduce((a, b) => a + b, 0),
        totalSellers: roleCounts.get('seller') || 0,
        totalBuyers: roleCounts.get('buyer') || 0,
        totalAdmins: roleCounts.get('admin') || 0,
        activeAdmins,
        blockedUsers,
        totalProducts: Array.from(statusCounts.values()).reduce((a, b) => a + b, 0),
        pendingApprovals: statusCounts.get('pending') || 0,
        pendingSellerApps,
        pendingVerifications,
        pendingRefunds,
        totalOrders,
        paidOrders,
        refundedOrders,
        refundedVolume,
        totalReviews: Array.from(revStatusCounts.values()).reduce((a, b) => a + b, 0),
        removedReviews: revStatusCounts.get('removed') || 0,
        verifiedGrossRevenue: roundMoney(verifiedGrossRevenue),
        platformCommissionTotal: roundMoney(platformCommissionTotal),
        monthsWindow: windowMonths,
        monthlyRevenue: monthKeys.map((k) => ({
          month: formatMonthLabel(k),
          orders: revMap.get(k)?.orders || 0,
          revenue: revMap.get(k)?.revenue || 0,
          commission: revMap.get(k)?.commission || 0,
        })),
        userRegistrations: monthKeys.map((k) => ({ month: formatMonthLabel(k), users: regMap.get(k) || 0 })),
        categoryDistribution: catAgg.map((c) => ({ category: String(c._id), count: Number(c.count) })),
        recentActivity: recentLogs,
      };
    }

    const totalUsers = this.store.users.length;
    const totalSellers = this.store.users.filter((u) => u.role === 'seller').length;
    const totalBuyers = this.store.users.filter((u) => u.role === 'buyer').length;
    const totalAdmins = this.store.users.filter((u) => u.role === 'admin').length;
    const activeAdmins = this.store.users.filter((u) => u.role === 'admin' && u.status === 'active').length;
    const blockedUsers = this.store.users.filter((u) => u.status === 'blocked').length;
    const pendingSellerApps = this.store.users.filter((u) => u.sellerApplication?.status === 'pending').length;
    const pendingVerifications = this.store.users.filter((u) => u.verification?.status === 'pending').length;
    const totalProducts = this.store.products.length;
    const pendingApprovals = this.store.products.filter((p) => p.status === 'pending').length;
    const totalOrders = this.store.orders.length;
    const paidOrders = this.store.orders.filter((o) => o.paymentStatus === 'paid').length;
    const pendingRefunds = this.store.orders.filter((o) => o.refundRequest?.status === 'pending').length;
    const refundedOrdersList = this.store.orders.filter((o) => o.paymentStatus === 'refunded');
    const refundedOrders = refundedOrdersList.length;
    const refundedVolume = roundMoney(refundedOrdersList.reduce((s, o) => s + o.totalAmount, 0));
    const totalReviews = this.store.reviews.length;
    const removedReviews = this.store.reviews.filter((r) => r.moderationStatus === 'removed').length;

    const revMap = new Map<string, { orders: number; revenue: number; commission: number }>();
    let verifiedGrossRevenue = 0;
    let platformCommissionTotal = 0;

    for (const order of this.store.orders) {
      if (order.paymentStatus !== 'paid') continue;
      verifiedGrossRevenue += order.totalAmount;
      const orderComm = order.items.reduce((s, i) => s + i.commission, 0);
      platformCommissionTotal += orderComm;
      const key = formatMonthKey(order.createdAt);
      const prev = revMap.get(key) || { orders: 0, revenue: 0, commission: 0 };
      revMap.set(key, {
        orders: prev.orders + 1,
        revenue: roundMoney(prev.revenue + order.totalAmount),
        commission: roundMoney(prev.commission + orderComm),
      });
    }

    const regMap = new Map<string, number>();
    for (const u of this.store.users) {
      const key = formatMonthKey(u.createdAt);
      regMap.set(key, (regMap.get(key) || 0) + 1);
    }

    const catMap = new Map<string, number>();
    for (const p of this.store.products) {
      if (p.status === 'archived') continue;
      catMap.set(p.categoryName, (catMap.get(p.categoryName) || 0) + 1);
    }

    const recentActivity = await this.listActivityLogs(6);

    return {
      totalUsers,
      totalSellers,
      totalBuyers,
      totalAdmins,
      activeAdmins,
      blockedUsers,
      totalProducts,
      pendingApprovals,
      pendingSellerApps,
      pendingVerifications,
      pendingRefunds,
      totalOrders,
      paidOrders,
      refundedOrders,
      refundedVolume,
      totalReviews,
      removedReviews,
      verifiedGrossRevenue: roundMoney(verifiedGrossRevenue),
      platformCommissionTotal: roundMoney(platformCommissionTotal),
      monthsWindow: windowMonths,
      monthlyRevenue: monthKeys.map((k) => ({
        month: formatMonthLabel(k),
        orders: revMap.get(k)?.orders || 0,
        revenue: revMap.get(k)?.revenue || 0,
        commission: revMap.get(k)?.commission || 0,
      })),
      userRegistrations: monthKeys.map((k) => ({ month: formatMonthLabel(k), users: regMap.get(k) || 0 })),
      categoryDistribution: Array.from(catMap.entries())
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count),
      recentActivity,
    };
  }

  async getCollectionCounts(): Promise<Record<keyof SixCollectionStore, number>> {
    if (this.mode === 'mongodb') {
      const [users, categories, products, orders, payments, reviews] = await Promise.all([
        this.col<UserDoc>('users').estimatedDocumentCount(),
        this.col<CategoryDoc>('categories').estimatedDocumentCount(),
        this.col<ProductDoc>('products').estimatedDocumentCount(),
        this.col<OrderDoc>('orders').estimatedDocumentCount(),
        this.col<PaymentDoc>('payments').estimatedDocumentCount(),
        this.col<ReviewDoc>('reviews').estimatedDocumentCount(),
      ]);
      return { users, categories, products, orders, payments, reviews };
    }
    return {
      users: this.store.users.length,
      categories: this.store.categories.length,
      products: this.store.products.length,
      orders: this.store.orders.length,
      payments: this.store.payments.length,
      reviews: this.store.reviews.length,
    };
  }

  async buildBackupSnapshot(options?: { redactCredentials?: boolean }) {
    const redact = Boolean(options?.redactCredentials);
    const [usersRaw, categories, products, orders, payments, reviews] =
      this.mode === 'mongodb'
        ? await Promise.all([
            this.col<UserDoc>('users').find({}).toArray(),
            this.col<CategoryDoc>('categories').find({}).toArray(),
            this.col<ProductDoc>('products').find({}).toArray(),
            this.col<OrderDoc>('orders').find({}).toArray(),
            this.col<PaymentDoc>('payments').find({}).toArray(),
            this.col<ReviewDoc>('reviews').find({}).toArray(),
          ])
        : [
            this.store.users,
            this.store.categories,
            this.store.products,
            this.store.orders,
            this.store.payments,
            this.store.reviews,
          ];

    const users = redact
      ? usersRaw.map((u) => {
          const { passwordHash: _omit, googleId: _omitGoogle, tokenVersion: _omitTokenVer, ...rest } = u;
          return { ...rest, passwordHash: null };
        })
      : usersRaw;

    const collections = { users, categories, products, orders, payments, reviews };
    const checksum = crypto
      .createHash('sha256')
      .update(JSON.stringify(collections))
      .digest('hex');

    return {
      meta: {
        schema: 'pixelmart-6-collection-v1',
        exportedAt: new Date().toISOString(),
        dbMode: this.mode,
        credentialsRedacted: redact,
        sha256: checksum,
        collectionCounts: {
          users: users.length,
          categories: categories.length,
          products: products.length,
          orders: orders.length,
          payments: payments.length,
          reviews: reviews.length,
        },
      },
      collections,
    };
  }

  async createServerBackup(): Promise<{
    fileName: string;
    bytes: number;
    sha256: string;
    createdAt: string;
    collectionCounts: Record<keyof SixCollectionStore, number>;
  }> {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const snapshot = await this.buildBackupSnapshot({ redactCredentials: false });
    const stamp = snapshot.meta.exportedAt.replace(/[:.]/g, '-');
    const fileName = `pixelmart-backup-${stamp}.json`;
    const target = path.resolve(BACKUP_DIR, fileName);
    const tmp = `${target}.tmp`;
    const payload = JSON.stringify(snapshot, null, 2);
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);

    // Rotate older backups beyond retention limit
    const existing = fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => f.startsWith('pixelmart-backup-') && f.endsWith('.json'))
      .sort()
      .reverse();
    for (const stale of existing.slice(MAX_RETAINED_BACKUPS)) {
      try {
        fs.unlinkSync(path.resolve(BACKUP_DIR, stale));
      } catch {
        // Ignore cleanup errors
      }
    }

    return {
      fileName,
      bytes: Buffer.byteLength(payload, 'utf8'),
      sha256: snapshot.meta.sha256,
      createdAt: snapshot.meta.exportedAt,
      collectionCounts: snapshot.meta.collectionCounts,
    };
  }

  listServerBackups(): Array<{ fileName: string; bytes: number; createdAt: string }> {
    if (!fs.existsSync(BACKUP_DIR)) return [];
    try {
      return fs
        .readdirSync(BACKUP_DIR)
        .filter((f) => f.startsWith('pixelmart-backup-') && f.endsWith('.json'))
        .sort()
        .reverse()
        .slice(0, MAX_RETAINED_BACKUPS)
        .map((fileName) => {
          const st = fs.statSync(path.resolve(BACKUP_DIR, fileName));
          return {
            fileName,
            bytes: st.size,
            createdAt: st.mtime.toISOString(),
          };
        });
    } catch {
      return [];
    }
  }
}

function buildRecentMonthKeys(count: number): string[] {
  const now = new Date();
  const keys: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
}

export const db = new MarketplaceDatabase();
