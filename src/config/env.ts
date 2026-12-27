export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function getPort(): number {
  return Number(process.env.PORT) || 4000;
}

export function getFrontendUrl(): string {
  const raw = process.env.FRONTEND_URL?.trim() || process.env.APP_URL?.trim();
  if (raw) {
    return raw.replace(/\/+$/, '');
  }
  return 'http://localhost:5173';
}

export function getBackendUrl(): string {
  const raw = process.env.BACKEND_URL?.trim() || process.env.API_URL?.trim();
  if (raw) {
    return raw.replace(/\/+$/, '');
  }
  return `http://localhost:${getPort()}`;
}

export function getFrontendOrigin(): string {
  try {
    return new URL(getFrontendUrl()).origin;
  } catch {
    return 'http://localhost:5173';
  }
}

export function getAllowedOriginHosts(requestHost?: string): Set<string> {
  const allowed = new Set<string>();
  if (requestHost) {
    allowed.add(requestHost.toLowerCase());
  }

  for (const candidate of [process.env.FRONTEND_URL, process.env.APP_URL, process.env.BACKEND_URL]) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    try {
      allowed.add(new URL(trimmed).host.toLowerCase());
    } catch {
      // ignore invalid URL
    }
  }

  const extra = process.env.CORS_ALLOWED_ORIGINS?.trim();
  if (extra) {
    for (const raw of extra.split(',')) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        allowed.add(new URL(trimmed).host.toLowerCase());
      } catch {
        if (/^[a-z0-9.-]+(:\d+)?$/i.test(trimmed)) {
          allowed.add(trimmed.toLowerCase());
        }
      }
    }
  }

  if (!isProduction()) {
    allowed.add('localhost:5173');
    allowed.add('127.0.0.1:5173');
    allowed.add('localhost:3000');
    allowed.add('127.0.0.1:3000');
  }

  return allowed;
}

export function validateProductionEnv(): void {
  if (!isProduction()) return;
  const warnings: string[] = [];
  if (!process.env.MONGODB_URI?.trim()) {
    warnings.push('MONGODB_URI is unset (running with embedded persistent JSON store).');
  }
  if (!process.env.FRONTEND_URL?.trim() && !process.env.APP_URL?.trim()) {
    warnings.push('FRONTEND_URL is unset (set it to your deployed pixelmart-client HTTPS URL for CORS, OAuth, and payment returns).');
  }
  if (!process.env.BACKEND_URL?.trim()) {
    warnings.push('BACKEND_URL is unset (set it to your deployed pixelmart-server HTTPS URL for Google OAuth callbacks).');
  }
  if (!process.env.JWT_SECRET?.trim() || process.env.JWT_SECRET.trim().length < 16) {
    warnings.push('JWT_SECRET is unset or shorter than 16 chars (sessions will reset on server restart).');
  }
  if (!process.env.STRIPE_SECRET_KEY?.trim()) {
    warnings.push('STRIPE_SECRET_KEY is unset (running in server-signed sandbox checkout mode).');
  }
  for (const w of warnings) {
    console.warn(`[PixelMart Production Check] ${w}`);
  }
}
