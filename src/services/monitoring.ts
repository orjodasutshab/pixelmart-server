import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { isAiConfigured } from './ai.ts';
import { isGoogleAuthConfigured } from '../controllers/oauthController.ts';
import { isEmailConfigured } from './email.ts';
import { getOnlineUserIds } from './realtime.ts';
import { DATA_DIR, formatByteSize, PRIVATE_UPLOAD_DIR, PUBLIC_UPLOAD_DIR } from './utils.ts';

const MAX_LATENCY_SAMPLES = 500;
const startedAtMs = Date.now();
const startedAtIso = new Date(startedAtMs).toISOString();

let totalRequests = 0;
let status2xx = 0;
let status4xx = 0;
let status5xx = 0;
let rateLimitedCount = 0;
const latencySamples: number[] = [];

export function recordRequestMetrics(req: Request, res: Response, next: NextFunction): void {
  if (!req.path.startsWith('/api/')) {
    next();
    return;
  }
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
    totalRequests += 1;
    const code = res.statusCode;
    if (code >= 500) status5xx += 1;
    else if (code === 429) {
      status4xx += 1;
      rateLimitedCount += 1;
    } else if (code >= 400) status4xx += 1;
    else if (code >= 200 && code < 400) status2xx += 1;

    latencySamples.push(durationMs);
    if (latencySamples.length > MAX_LATENCY_SAMPLES) {
      latencySamples.shift();
    }
  });
  next();
}

function getPercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function getDirectoryStats(dirPath: string): { fileCount: number; bytes: number; sizeLabel: string } {
  if (!fs.existsSync(dirPath)) {
    return { fileCount: 0, bytes: 0, sizeLabel: '0 B' };
  }
  let fileCount = 0;
  let bytes = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const st = fs.statSync(path.join(dirPath, entry.name));
      fileCount += 1;
      bytes += st.size;
    }
  } catch {
    // Ignore transient fs errors
  }
  return { fileCount, bytes, sizeLabel: formatByteSize(bytes) };
}

export function getServerMetricsSnapshot(dbMode: 'mongodb' | 'embedded') {
  const mem = process.memoryUsage();
  const sortedLatencies = [...latencySamples].sort((a, b) => a - b);
  const avgLatencyMs =
    sortedLatencies.length > 0
      ? Number((sortedLatencies.reduce((s, v) => s + v, 0) / sortedLatencies.length).toFixed(2))
      : 0;
  const uptimeSeconds = Math.floor((Date.now() - startedAtMs) / 1000);

  return {
    startedAt: startedAtIso,
    uptimeSeconds,
    environment: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    nodeVersion: process.version,
    dbMode,
    onlineUsersCount: getOnlineUserIds().length,
    traffic: {
      totalApiRequests: totalRequests,
      responses2xx: status2xx,
      responses4xx: status4xx,
      responses5xx: status5xx,
      rateLimited: rateLimitedCount,
      avgLatencyMs,
      p95LatencyMs: getPercentile(sortedLatencies, 95),
    },
    memory: {
      rssLabel: formatByteSize(mem.rss),
      heapUsedLabel: formatByteSize(mem.heapUsed),
      heapTotalLabel: formatByteSize(mem.heapTotal),
      heapUsagePct: mem.heapTotal > 0 ? Math.round((mem.heapUsed / mem.heapTotal) * 100) : 0,
    },
    storage: {
      dataDir: getDirectoryStats(DATA_DIR),
      privateUploads: getDirectoryStats(PRIVATE_UPLOAD_DIR),
      publicUploads: getDirectoryStats(PUBLIC_UPLOAD_DIR),
    },
    securityChecks: {
      persistentJwtSecret: Boolean(process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16),
      strictCors: true,
      securityHeaders: true,
      rateLimiting: true,
      stripeLiveConfigured: Boolean(process.env.STRIPE_SECRET_KEY?.trim()),
      googleOAuthConfigured: isGoogleAuthConfigured(),
      aiConfigured: isAiConfigured(),
      emailConfigured: isEmailConfigured(),
      appUrlConfigured: Boolean(
        process.env.FRONTEND_URL?.trim() || process.env.APP_URL?.trim()
      ),
    },
  };
}
