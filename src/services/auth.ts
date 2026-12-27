import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { getAllowedOriginHosts } from '../config/env.js';
import { db } from '../models/db.js';
import type { UserDoc, UserRole } from '../models/types.js';

export const AUTH_COOKIE_NAME = 'pixelmart_session';
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

// Read from environment when set; otherwise generate an ephemeral per-process 256-bit key.
const JWT_SIGNING_KEY =
  (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16
    ? process.env.JWT_SECRET.trim()
    : crypto.randomBytes(32).toString('hex'));

// Domain-separated HMAC key derived from JWT_SIGNING_KEY so sandbox tokens stay consistent across restarts when JWT_SECRET is configured.
const SANDBOX_HMAC_KEY = crypto
  .createHmac('sha256', JWT_SIGNING_KEY)
  .update('pixelmart:sandbox-checkout:v1')
  .digest();

export interface AuthenticatedRequest extends Request {
  user?: UserDoc;
  authViaCookie?: boolean;
}

interface SessionPayload {
  sub: string;
  role: UserRole;
  ver?: number;
  iat?: number;
  exp?: number;
}

export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(plain: string, storedHash: string | null | undefined): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(plain, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function signSessionToken(user: UserDoc): string {
  return jwt.sign(
    { sub: user._id, role: user.role, ver: user.tokenVersion ?? 0 },
    JWT_SIGNING_KEY,
    {
      algorithm: 'HS256',
      expiresIn: TOKEN_TTL_SECONDS,
    }
  );
}

export function verifySessionToken(token: string): SessionPayload | null {
  try {
    const decoded = jwt.verify(token, JWT_SIGNING_KEY, { algorithms: ['HS256'] });
    if (typeof decoded === 'object' && decoded && typeof decoded.sub === 'string') {
      return decoded as SessionPayload;
    }
    return null;
  } catch {
    return null;
  }
}

export function signSandboxToken(orderId: string, buyerId: string, paymentId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ orderId, buyerId, paymentId, exp: Date.now() + 30 * 60 * 1000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SANDBOX_HMAC_KEY).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySandboxToken(
  token: string
): { orderId: string; buyerId: string; paymentId: string } | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', SANDBOX_HMAC_KEY).update(payload).digest('base64url');
  if (!timingSafeEqualString(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      orderId?: string;
      buyerId?: string;
      paymentId?: string;
      exp?: number;
    };
    if (!parsed.orderId || !parsed.buyerId || !parsed.paymentId || !parsed.exp) return null;
    if (Date.now() > parsed.exp) return null;
    return { orderId: parsed.orderId, buyerId: parsed.buyerId, paymentId: parsed.paymentId };
  } catch {
    return null;
  }
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  return false;
}

function resolveCookieSameSite(secure: boolean): 'None' | 'Lax' | 'Strict' {
  const raw = process.env.COOKIE_SAMESITE?.trim().toLowerCase();
  if (raw === 'strict') return 'Strict';
  if (raw === 'lax') return 'Lax';
  if (raw === 'none' && secure) return 'None';
  return secure ? 'None' : 'Lax';
}

export function setAuthCookie(req: Request, res: Response, token: string): void {
  const secure = isSecureRequest(req);
  const sameSite = resolveCookieSameSite(secure);
  const parts = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    ...(secure ? ['Secure'] : []),
    `SameSite=${sameSite}`,
    'Path=/',
    `Max-Age=${TOKEN_TTL_SECONDS}`,
  ];
  res.append('Set-Cookie', parts.join('; '));
}

export function clearAuthCookie(req: Request, res: Response): void {
  const secure = isSecureRequest(req);
  const sameSite = resolveCookieSameSite(secure);
  const parts = [
    `${AUTH_COOKIE_NAME}=`,
    'HttpOnly',
    ...(secure ? ['Secure'] : []),
    `SameSite=${sameSite}`,
    'Path=/',
    'Max-Age=0',
  ];
  res.append('Set-Cookie', parts.join('; '));
}

export function extractToken(req: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return { token: bearer, viaCookie: false };
  }
  const cookieToken = req.cookies?.[AUTH_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    return { token: cookieToken.trim(), viaCookie: true };
  }
  return { token: null, viaCookie: false };
}

export function isValidSameOriginOrCustomHeader(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  const origin = req.headers.origin;
  if (!origin || typeof origin !== 'string') return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const forwardedHost =
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : '';
    const reqHost = forwardedHost || req.headers.host || '';
    return getAllowedOriginHosts(reqHost || undefined).has(originHost);
  } catch {
    return false;
  }
}

export async function optionalAuth(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const { token, viaCookie } = extractToken(req);
  if (!token) return next();
  const payload = verifySessionToken(token);
  if (!payload) return next();
  const user = await db.findUserById(payload.sub);
  const currentVersion = user?.tokenVersion ?? 0;
  if (
    user &&
    user.status === 'active' &&
    (payload.ver ?? 0) === currentVersion &&
    payload.role === user.role
  ) {
    req.user = user;
    req.authViaCookie = viaCookie;
  }
  next();
}

export async function verifyToken(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const { token, viaCookie } = extractToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required. Please sign in to continue.' });
    return;
  }

  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
  if (viaCookie && isMutation && !isValidSameOriginOrCustomHeader(req)) {
    res.status(403).json({ error: 'Cross-site request blocked.' });
    return;
  }

  const payload = verifySessionToken(token);
  if (!payload) {
    clearAuthCookie(req, res);
    res.status(401).json({ error: 'Your session is invalid or has expired. Please sign in again.' });
    return;
  }

  const user = await db.findUserById(payload.sub);
  if (!user) {
    clearAuthCookie(req, res);
    res.status(401).json({ error: 'Account no longer exists.' });
    return;
  }

  if (user.status === 'blocked') {
    clearAuthCookie(req, res);
    res.status(403).json({
      error: 'Your account has been suspended by an administrator. Contact support for assistance.',
      code: 'ACCOUNT_BLOCKED',
    });
    return;
  }

  const currentVersion = user.tokenVersion ?? 0;
  if ((payload.ver ?? 0) !== currentVersion || payload.role !== user.role) {
    clearAuthCookie(req, res);
    res.status(401).json({
      error: 'Your session has ended due to a security update. Please sign in again.',
      code: 'SESSION_REVOKED',
    });
    return;
  }

  req.user = user;
  req.authViaCookie = viaCookie;
  next();
}

export function verifyRoles(...roles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: 'You do not have permission to access this resource.' });
      return;
    }
    next();
  };
}

export const verifyAdmin = verifyRoles('admin');
export const verifySeller = verifyRoles('seller');
export const verifyBuyer = verifyRoles('buyer');
