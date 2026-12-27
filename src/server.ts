import 'dotenv/config';
import path from 'node:path';
import zlib from 'node:zlib';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { getPort, isProduction, validateProductionEnv } from './config/env.js';
import { getHealth, getServiceRoot } from './controllers/healthController.js';
import { handleGoogleCallback } from './controllers/oauthController.js';
import { handleStripeWebhook } from './controllers/webhookController.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import {
  apiCachePolicyMiddleware,
  corsMiddleware,
  getRequestId,
  requestIdMiddleware,
  sanitizeRequestInput,
  securityHeadersMiddleware,
} from './middleware/security.js';
import { db } from './models/db.js';
import { authRouter } from './routes/authRoutes.js';
import { commerceRouter } from './routes/commerceRoutes.js';
import { communicationRouter } from './routes/communicationRoutes.js';
import { dashboardRouter } from './routes/dashboardRoutes.js';
import { getHomePayload, marketplaceRouter } from './routes/marketplaceRoutes.js';
import { recordRequestMetrics } from './services/monitoring.js';
import { attachRealtimeServer, closeRealtimeServer } from './services/realtime.js';
import { ensureStorageDirs, PUBLIC_UPLOAD_DIR } from './services/utils.js';

function compressPayload(req: Request, res: Response, payload: Buffer, contentType: string): void {
  const accept = String(req.headers['accept-encoding'] || '');
  res.setHeader('Content-Type', contentType);
  if (payload.length >= 1024) {
    if (accept.includes('br')) {
      const compressed = zlib.brotliCompressSync(payload, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      res.setHeader('Content-Encoding', 'br');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      res.end(compressed);
      return;
    }
    if (accept.includes('gzip')) {
      const compressed = zlib.gzipSync(payload, { level: 6 });
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      res.end(compressed);
      return;
    }
  }
  res.setHeader('Content-Length', String(payload.length));
  res.end(payload);
}

const globalApiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 240,
  message: 'Too many API requests from your network. Please wait a moment and try again.',
  skipFn: (req) => req.path === '/health' || req.path === '/webhooks/stripe',
});

const isProd = isProduction();
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Connect once per instance; a failed attempt is retried on the next request.
let ready: Promise<void> | null = null;
function initOnce(): Promise<void> {
  return (ready ??= (async () => {
    ensureStorageDirs();
    validateProductionEnv();
    await db.init();
  })().catch((err) => {
    ready = null;
    throw err;
  }));
}

app.use(requestIdMiddleware);
app.use(recordRequestMetrics);
app.use(corsMiddleware);
app.use((_req, res, next) => {
  initOnce().then(() => next(), (err: Error) => {
    console.error('[pixelmart-server] Database init failed:', err.message);
    res.status(503).json({ error: 'Service is temporarily unavailable.' });
  });
});
app.use(securityHeadersMiddleware(isProd));

// Block direct access to private uploads, embedded DB/backups, env files, and source files.
app.use((req, res, next) => {
  let decoded = req.path;
  try {
    decoded = decodeURIComponent(req.path);
  } catch {
    res.status(400).json({ error: 'Malformed request path.' });
    return;
  }
  if (decoded.includes('\0')) {
    res.status(400).json({ error: 'Invalid request path.' });
    return;
  }
  const normalized = path.posix.normalize(decoded);
  const forbidden =
    normalized === '/private_uploads' ||
    normalized.startsWith('/private_uploads/') ||
    normalized === '/.data' ||
    normalized.startsWith('/.data/') ||
    normalized === '/src' ||
    normalized.startsWith('/src/') ||
    normalized === '/.env' ||
    normalized.startsWith('/.env.');
  if (forbidden) {
    res.status(404).end();
    return;
  }
  next();
});

app.use(cookieParser());
// Mount Stripe webhook BEFORE express.json so signature verification receives the exact raw request body.
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '2mb' }), handleStripeWebhook);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(sanitizeRequestInput);
app.use(apiCachePolicyMiddleware);
app.use('/api', globalApiLimiter);

// Zero-dependency Brotli/gzip compression for API JSON payloads.
app.use((req, res, next) => {
  const accept = String(req.headers['accept-encoding'] || '');
  if ((!accept.includes('br') && !accept.includes('gzip')) || req.method === 'HEAD') return next();
  const shouldCompress =
    req.path.startsWith('/api/') &&
    !req.path.includes('/download/') &&
    !req.path.endsWith('/backup/download');
  if (!shouldCompress) return next();

  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.headersSent) return originalJson(body);
    const serialized = JSON.stringify(body);
    if (typeof serialized !== 'string') {
      return originalJson(body);
    }
    const payload = Buffer.from(serialized);
    if (payload.length < 1024) {
      return originalJson(body);
    }
    compressPayload(req, res, payload, 'application/json; charset=utf-8');
    return res;
  };
  next();
});

// Serve validated public image uploads cross-origin so pixelmart-client can render avatars/previews.
app.use(
  '/public-uploads',
  (_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  },
  express.static(PUBLIC_UPLOAD_DIR, {
    dotfiles: 'deny',
    index: false,
    maxAge: '7d',
  })
);

// Service root and health probe.
app.get('/', getServiceRoot);
app.get('/api/health', getHealth);

// Better Auth Google OAuth callback (register both with and without trailing slash).
app.get(['/auth/callback', '/auth/callback/'], (req, res) => {
  void handleGoogleCallback(req, res);
});

// Modular API routes.
app.use('/api/auth', authRouter);
app.use('/api', marketplaceRouter);
app.use('/api', commerceRouter);
app.use('/api', communicationRouter);
app.use('/api', dashboardRouter);

// JSON 404 for unknown API or server routes.
app.use((_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Centralized error handler (never leaks stack traces, file paths, or DB internals).
app.use((err: Error & { code?: string; status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
  const requestId = getRequestId(req);
  if (err.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ error: 'Uploaded file exceeds the maximum permitted size.', requestId });
    return;
  }
  if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_FIELD_COUNT') {
    res.status(400).json({ error: 'Too many files or fields in upload request.', requestId });
    return;
  }
  if (err.code === 'LIMIT_UNEXPECTED_FILE') {
    res.status(400).json({ error: 'Unexpected file field in upload request.', requestId });
    return;
  }
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON request body.', requestId });
    return;
  }
  if (err.type === 'entity.too.large') {
    res.status(413).json({ error: 'Request payload is too large.', requestId });
    return;
  }
  const status = typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  console.error(`[PixelMart Server Error] [${requestId}] (${status}) ${err.message}`);
  res.status(status).json({
    error: status === 500 ? 'An unexpected server error occurred.' : err.message,
    requestId,
  });
});

// Vercel imports the app directly; a normal Node host listens on a port.
export default app;

async function startServer() {
  await initOnce();
  void getHomePayload().catch(() => {});

  const port = getPort();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`[pixelmart-server] Listening on http://0.0.0.0:${port} (dbMode=${db.getMode()})`);
  });
  attachRealtimeServer(server);

  const shutdown = (signal: string) => {
    console.log(`[pixelmart-server] Received ${signal}, shutting down cleanly...`);
    closeRealtimeServer();
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error('[pixelmart-server Unhandled Rejection]', reason instanceof Error ? reason.message : reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[pixelmart-server Uncaught Exception]', err.message);
  });
}

if (!process.env.VERCEL) startServer().catch((err) => {
  console.error('[pixelmart-server] Failed to start:', err);
  process.exit(1);
});
