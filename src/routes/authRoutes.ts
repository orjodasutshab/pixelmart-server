import express from 'express';
import { z } from 'zod';
import {
  clearAuthCookie,
  extractToken,
  hashPassword,
  isValidSameOriginOrCustomHeader,
  setAuthCookie,
  signSessionToken,
  timingSafeEqualString,
  verifyPassword,
  verifyToken,
  type AuthenticatedRequest,
} from '../services/auth.js';
import { endAllSessions, endSession } from '../services/betterAuth.js';
import { isAiConfigured } from '../services/ai.js';
import { handleGoogleAuthUrl, isGoogleAuthConfigured } from '../controllers/oauthController.js';
import { db } from '../models/db.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  generateId,
  generateReferralCode,
  normalizeEmailForAbuseCheck,
  sanitizeUser,
  sanitizeUrl,
} from '../services/utils.js';
import { invalidateHomeCache } from './marketplaceRoutes.js';

export const authRouter = express.Router();

const authAttemptLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many authentication attempts. Please wait a few minutes and try again.',
});

const registerLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 15,
  message: 'Too many accounts created from this address. Please try again later.',
});

const passwordSchema = z
  .string()
  .min(6, 'Password must be at least 6 characters long.')
  .max(128, 'Password is too long.')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter.')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter.');

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(80),
  email: z.string().trim().email('Please enter a valid email address.').max(160),
  password: passwordSchema,
  photo: z.string().max(500).optional().default(''),
  referralCode: z.string().trim().max(32).optional().default(''),
});

const loginSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.').max(160),
  password: z.string().min(1, 'Password is required.').max(128),
});

const bootstrapSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(80),
  email: z.string().trim().email('Please enter a valid email address.').max(160),
  password: passwordSchema,
});

const profileUpdateSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(80),
  phone: z.string().trim().max(40).optional().default(''),
  bio: z.string().trim().max(600).optional().default(''),
  photo: z.string().max(500).optional().default(''),
  storeName: z.string().trim().max(80).optional(),
  storeDescription: z.string().trim().max(500).optional(),
});

function getEnvAdminCredentials(): { email: string; password: string } | null {
  const password = process.env.ADMIN_PASSWORD?.trim();
  if (!password) return null;
  const email = (process.env.ADMIN_EMAIL?.trim() || 'admin@pixelmart.io').toLowerCase();
  return { email, password };
}

export function isStripeConfigured(): boolean {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  return Boolean(key && (key.startsWith('sk_test_') || key.startsWith('sk_live_')));
}

authRouter.get('/config', async (_req, res, next) => {
  try {
    const envAdmin = getEnvAdminCredentials();
    const claimed = envAdmin ? true : await db.hasClaimedAdmin();
    res.json({
      needsAdminSetup: !envAdmin && !claimed,
      stripeConfigured: isStripeConfigured(),
      aiConfigured: isAiConfigured(),
      googleConfigured: isGoogleAuthConfigured(),
      dbMode: db.getMode(),
    });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/google/url', authAttemptLimiter, (req, res) => {
  void handleGoogleAuthUrl(req, res);
});

authRouter.get('/google/status', (_req, res) => {
  res.json({ configured: isGoogleAuthConfigured() });
});

authRouter.get('/me', verifyToken, (req: AuthenticatedRequest, res) => {
  const user = req.user!;
  const token = extractToken(req).token!;
  res.json({ user: sanitizeUser(user), token });
});

authRouter.post('/bootstrap-admin', authAttemptLimiter, async (req, res, next) => {
  if (!db.acquireBootstrapLock()) {
    res.status(409).json({ error: 'Initial admin setup is already in progress.' });
    return;
  }
  try {
    const envAdmin = getEnvAdminCredentials();
    if (envAdmin || (await db.hasClaimedAdmin())) {
      res.status(409).json({ error: 'An administrator account has already been configured.' });
      return;
    }

    const parsed = bootstrapSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid input.' });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const existing = await db.findUserByEmail(email);
    if (existing) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const now = new Date().toISOString();
    const adminUser = await db.createUser({
      _id: generateId('usr'),
      name: parsed.data.name,
      email,
      passwordHash: hashPassword(parsed.data.password),
      role: 'admin',
      status: 'active',
      photo: '',
      phone: '',
      bio: 'PixelMart platform administrator.',
      isVerifiedSeller: false,
      sellerApplication: null,
      verification: null,
      wishlist: [],
      tokenVersion: 0,
      authProvider: 'password',
      emailVerified: false,
      lastLoginAt: now,
      createdAt: now,
      updatedAt: now,
    });

    const token = await signSessionToken(adminUser, parsed.data.password);
    setAuthCookie(req, res, token);
    res.status(201).json({ user: sanitizeUser(adminUser), token });
  } catch (err) {
    next(err);
  } finally {
    db.releaseBootstrapLock();
  }
});

authRouter.post('/register', registerLimiter, async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid registration data.' });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const existing = await db.findUserByEmail(email);
    if (existing) {
      res.status(409).json({ error: 'An account with this email is already registered.' });
      return;
    }

    const envAdmin = getEnvAdminCredentials();
    if (envAdmin && envAdmin.email === email) {
      res.status(409).json({ error: 'This email address is reserved.' });
      return;
    }

    const safePhoto = sanitizeUrl(parsed.data.photo);
    const now = new Date().toISOString();
    const rawRefCode = (parsed.data.referralCode || '').trim().toUpperCase();
    let referrerUser = null as Awaited<ReturnType<typeof db.findUserByReferralCode>>;
    const normNewEmail = normalizeEmailForAbuseCheck(email);

    if (rawRefCode) {
      referrerUser = await db.findUserByReferralCode(rawRefCode);
      if (!referrerUser || referrerUser.status !== 'active') {
        res.status(400).json({ error: 'The referral code you entered is invalid or inactive.' });
        return;
      }
      if (normalizeEmailForAbuseCheck(referrerUser.email) === normNewEmail) {
        res.status(400).json({ error: 'You cannot refer your own account.' });
        return;
      }
      const existingRefs = await db.listReferrals();
      if (existingRefs.some((r) => normalizeEmailForAbuseCheck(r.refereeEmail) === normNewEmail)) {
        res.status(400).json({ error: 'A referral has already been recorded for this email address.' });
        return;
      }
    }

    let ownReferralCode = generateReferralCode();
    for (let i = 0; i < 6; i++) {
      if (!(await db.findUserByReferralCode(ownReferralCode))) break;
      ownReferralCode = generateReferralCode();
    }

    const newUser = await db.createUser({
      _id: generateId('usr'),
      name: parsed.data.name,
      email,
      passwordHash: hashPassword(parsed.data.password),
      // Strictly assign default Buyer role; ignore any client-supplied role or status.
      role: 'buyer',
      status: 'active',
      photo: safePhoto,
      phone: '',
      bio: '',
      isVerifiedSeller: false,
      sellerApplication: null,
      verification: null,
      wishlist: [],
      referralCode: ownReferralCode,
      ...(referrerUser
        ? {
            referredByUserId: referrerUser._id,
            referredByCode: referrerUser.referralCode || rawRefCode,
          }
        : {}),
      rewardPoints: 0,
      rewardHistory: [],
      tokenVersion: 0,
      authProvider: 'password',
      emailVerified: false,
      lastLoginAt: now,
      createdAt: now,
      updatedAt: now,
    });

    if (referrerUser) {
      await db.createReferral({
        id: generateId('ref'),
        referrerUserId: referrerUser._id,
        referrerName: referrerUser.name,
        referrerEmail: referrerUser.email,
        refereeUserId: newUser._id,
        refereeName: newUser.name,
        refereeEmail: newUser.email,
        code: referrerUser.referralCode || rawRefCode,
        status: 'pending',
        referrerPoints: 0,
        refereePoints: 0,
        createdAt: now,
      });
    }

    const token = await signSessionToken(newUser, parsed.data.password);
    setAuthCookie(req, res, token);
    res.status(201).json({ user: sanitizeUser(newUser), token });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', authAttemptLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid credentials.' });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const password = parsed.data.password;

    // Configured environment admin password always overrides any claimed fallback hash.
    const envAdmin = getEnvAdminCredentials();
    if (envAdmin && email === envAdmin.email) {
      if (!timingSafeEqualString(password, envAdmin.password)) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }
      let adminUser = await db.findUserByEmail(email);
      const now = new Date().toISOString();
      if (!adminUser) {
        adminUser = await db.createUser({
          _id: generateId('usr'),
          name: 'Platform Administrator',
          email,
          passwordHash: hashPassword(envAdmin.password),
          role: 'admin',
          status: 'active',
          photo: '',
          phone: '',
          bio: 'PixelMart platform administrator.',
          isVerifiedSeller: false,
          sellerApplication: null,
          verification: null,
          wishlist: [],
          createdAt: now,
          updatedAt: now,
        });
      } else if (adminUser.role !== 'admin' || adminUser.status !== 'active') {
        adminUser = (await db.updateUser(adminUser._id, {
          role: 'admin',
          status: 'active',
          passwordHash: hashPassword(envAdmin.password),
        }))!;
      }
      const token = await signSessionToken(adminUser, envAdmin.password);
      setAuthCookie(req, res, token);
      res.json({ user: sanitizeUser(adminUser), token });
      return;
    }

    const user = await db.findUserByEmail(email);
    if (!user) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (!user.passwordHash && user.authProvider === 'google') {
      res.status(401).json({
        error: 'This account uses Google Sign-In. Please click Continue with Google to sign in.',
        code: 'USE_GOOGLE_SIGN_IN',
      });
      return;
    }

    if (!verifyPassword(password, user.passwordHash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (user.status === 'blocked') {
      res.status(403).json({
        error: 'Your account has been blocked by an administrator. You cannot sign in until unblocked.',
        code: 'ACCOUNT_BLOCKED',
      });
      return;
    }

    const updatedUser =
      (await db.updateUser(user._id, { lastLoginAt: new Date().toISOString() })) || user;
    const token = await signSessionToken(updatedUser, password);
    setAuthCookie(req, res, token);
    res.json({ user: sanitizeUser(updatedUser), token });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', async (req, res) => {
  const { token, viaCookie } = extractToken(req);
  if (viaCookie && !isValidSameOriginOrCustomHeader(req)) {
    res.status(403).json({ error: 'Cross-site request blocked.' });
    return;
  }
  if (token) await endSession(token).catch(() => {});
  clearAuthCookie(req, res);
  res.json({ ok: true });
});

authRouter.post('/logout-all', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const user = req.user!;
    const nextVersion = (user.tokenVersion ?? 0) + 1;
    await db.updateUser(user._id, { tokenVersion: nextVersion });
    await endAllSessions(user.email);
    clearAuthCookie(req, res);
    res.json({ ok: true, message: 'Signed out of all active sessions.' });
  } catch (err) {
    next(err);
  }
});

const changePasswordSchema = z.object({
  currentPassword: z.string().max(128).optional().default(''),
  newPassword: passwordSchema,
});

authRouter.post('/change-password', authAttemptLimiter, verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid password payload.' });
      return;
    }
    const user = req.user!;
    if (user.passwordHash) {
      if (!parsed.data.currentPassword || !verifyPassword(parsed.data.currentPassword, user.passwordHash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }
      if (parsed.data.currentPassword === parsed.data.newPassword) {
        res.status(400).json({ error: 'New password must be different from your current password.' });
        return;
      }
    }

    const nextVersion = (user.tokenVersion ?? 0) + 1;
    const nextProvider = user.googleId ? 'both' : 'password';
    const updated = (await db.updateUser(user._id, {
      passwordHash: hashPassword(parsed.data.newPassword),
      tokenVersion: nextVersion,
      authProvider: nextProvider,
    }))!;

    const freshToken = await signSessionToken(updated, parsed.data.newPassword);
    setAuthCookie(req, res, freshToken);
    res.json({
      ok: true,
      user: sanitizeUser(updated),
      token: freshToken,
      message: user.passwordHash
        ? 'Password updated. All other sessions have been signed out.'
        : 'Password created. You can now sign in with email or Google.',
    });
  } catch (err) {
    next(err);
  }
});

authRouter.patch('/profile', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = profileUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid profile update.' });
      return;
    }
    const user = req.user!;
    const safePhoto = sanitizeUrl(parsed.data.photo);
    const patch: Record<string, unknown> = {
      name: parsed.data.name,
      phone: parsed.data.phone,
      bio: parsed.data.bio,
      photo: safePhoto,
    };
    if (user.role === 'seller') {
      if (typeof parsed.data.storeName === 'string' && parsed.data.storeName.trim()) {
        patch.storeName = parsed.data.storeName.trim();
      }
      if (typeof parsed.data.storeDescription === 'string') {
        patch.storeDescription = parsed.data.storeDescription.trim();
      }
    }
    const updated = await db.updateUser(user._id, patch);
    if (user.role === 'seller') {
      invalidateHomeCache();
    }
    res.json({ user: sanitizeUser(updated!) });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/wishlist/:productId', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const productId = String(req.params.productId || '');
    const product = await db.findProductById(productId);
    if (!product || product.status !== 'approved') {
      res.status(404).json({ error: 'Approved product not found.' });
      return;
    }
    const { wishlist, alreadySaved } = await db.addToWishlistAtomic(req.user!._id, productId);
    res.json({ wishlist, alreadySaved });
  } catch (err) {
    next(err);
  }
});

authRouter.delete('/wishlist/:productId', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const productId = String(req.params.productId || '');
    const wishlist = await db.removeFromWishlistAtomic(req.user!._id, productId);
    res.json({ wishlist });
  } catch (err) {
    next(err);
  }
});

authRouter.delete('/wishlist', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    await db.updateUser(req.user!._id, { wishlist: [] });
    res.json({ ok: true, wishlist: [] });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/recently-viewed/:productId', verifyToken, async (req: AuthenticatedRequest, res, next) => {
  try {
    const productId = String(req.params.productId || '');
    const product = await db.findProductById(productId);
    if (!product || product.status !== 'approved') {
      res.status(404).json({ error: 'Approved product not found.' });
      return;
    }
    await db.recordRecentlyViewed(req.user!._id, productId);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
