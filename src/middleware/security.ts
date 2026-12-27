import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getAllowedOriginHosts } from '../config/env.ts';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively strips MongoDB operator keys ($...) and prototype-pollution keys
 * from plain objects/arrays. Mutates in-place for zero extra allocation overhead.
 */
function stripDangerousKeys(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      stripDangerousKeys(value[i], depth + 1);
    }
    return value;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key) || key.startsWith('$')) {
      delete obj[key];
      continue;
    }
    if (key.includes('.')) {
      const sanitized = key.replace(/\./g, '_');
      if (!(sanitized in obj)) {
        obj[sanitized] = obj[key];
      }
      delete obj[key];
      stripDangerousKeys(obj[sanitized], depth + 1);
      continue;
    }
    stripDangerousKeys(obj[key], depth + 1);
  }
  return obj;
}

export function sanitizeRequestInput(req: Request, _res: Response, next: NextFunction): void {
  // Skip raw Buffer bodies (Stripe webhook signature verification requires exact raw bytes)
  if (req.body && !Buffer.isBuffer(req.body) && typeof req.body === 'object') {
    stripDangerousKeys(req.body);
  }
  if (req.query && typeof req.query === 'object') {
    stripDangerousKeys(req.query);
  }
  next();
}

function getAllowedCorsHosts(req: Request): Set<string> {
  const reqHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : req.headers.host || '';
  return getAllowedOriginHosts(reqHost || undefined);
}

function isOriginAllowedForRequest(req: Request, origin: string): boolean {
  try {
    const originHost = new URL(origin).host.toLowerCase();
    return getAllowedCorsHosts(req).has(originHost);
  } catch {
    return false;
  }
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

export function corsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    if (isOriginAllowedForRequest(req, origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type,Authorization,X-Requested-With,X-Request-Id,Idempotency-Key'
      );
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id,Retry-After,RateLimit-Limit,RateLimit-Remaining');
    } else if (req.method === 'OPTIONS') {
      res.status(403).json({ error: 'Cross-origin request rejected.' });
      return;
    }
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

export function securityHeadersMiddleware(isProd: boolean) {
  const scriptSrc = isProd
    ? "script-src 'self' 'unsafe-inline' https://js.stripe.com"
    : "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com";
  const csp = [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' ws: wss: https://api.stripe.com https://accounts.google.com",
    "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://accounts.google.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https://checkout.stripe.com https://accounts.google.com",
  ].join('; ');

  // Note: intentionally omits X-Frame-Options and frame-ancestors so embedded deployments remain compatible.
  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(self)');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', csp);
    if (isHttpsRequest(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  };
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.headers['x-request-id'];
  const validIncoming =
    typeof incoming === 'string' && /^[a-zA-Z0-9._-]{8,64}$/.test(incoming) ? incoming : '';
  const id = validIncoming || `req_${crypto.randomBytes(6).toString('hex')}`;
  (req as Request & { requestId?: string }).requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}

const PRIVATE_API_PREFIXES = [
  '/api/auth',
  '/api/buyer',
  '/api/seller',
  '/api/admin',
  '/api/orders',
  '/api/checkout',
  '/api/rewards',
  '/api/messages',
  '/api/conversations',
  '/api/support',
  '/api/notifications',
  '/api/wishlist',
  '/api/seller-applications',
];

export function apiCachePolicyMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (PRIVATE_API_PREFIXES.some((prefix) => req.path.startsWith(prefix))) {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  next();
}

export function getRequestId(req: Request): string {
  return (req as Request & { requestId?: string }).requestId || 'unknown';
}
