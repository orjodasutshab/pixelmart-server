import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { google } from 'better-auth/social-providers';
import { getBackendUrl, getFrontendOrigin, getFrontendUrl } from '../config/env.js';
import { setAuthCookie, signSessionToken } from '../services/auth.js';
import { db } from '../models/db.js';
import { generateId, sanitizeUrl } from '../services/utils.js';

const STATE_COOKIE_NAME = 'oauth_state_nonce';
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 1000;
const CALLBACK_PATH = '/auth/callback';

interface PendingOAuthState {
  nonceHash: string;
  codeVerifier: string;
  expiresAt: number;
}

const globalOAuthStore = globalThis as typeof globalThis & {
  __pixelmartOAuthStates?: Map<string, PendingOAuthState>;
};

const pendingStates = (globalOAuthStore.__pixelmartOAuthStates ??= new Map());

function getGoogleCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env['GOOGLE_CLIENT_ID']?.trim();
  const clientSecret = process.env['GOOGLE_CLIENT_SECRET']?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function isGoogleAuthConfigured(): boolean {
  return Boolean(getGoogleCredentials());
}

function getGoogleRedirectUri(): string {
  return `${getBackendUrl()}${CALLBACK_PATH}`;
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  return getBackendUrl().startsWith('https://');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function createOAuthState(): { state: string; nonce: string; codeVerifier: string } {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }

  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce, codeVerifier };
}

function consumeOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined
): { codeVerifier: string } | null {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState); // Single-use
  if (entry.expiresAt <= Date.now()) return null;

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return null;
  }
  return { codeVerifier: entry.codeVerifier };
}

function createGoogleProvider() {
  const creds = getGoogleCredentials();
  if (!creds) return null;
  // Powered by Better Auth's Google social provider (OAuth 2.0 + PKCE S256)
  return google({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    redirectURI: getGoogleRedirectUri(),
  });
}

function setStateNonceCookie(req: Request, res: Response, nonce: string): void {
  const maxAge = Math.floor(STATE_TTL_MS / 1000);
  if (isSecureRequest(req)) {
    // Unpartitioned cookie so the top-level OAuth popup callback shares state with embedded/cross-site sessions.
    res.append(
      'Set-Cookie',
      `${STATE_COOKIE_NAME}=${encodeURIComponent(nonce)}; HttpOnly; Secure; SameSite=None; Path=${CALLBACK_PATH}; Max-Age=${maxAge}`
    );
  } else {
    res.append(
      'Set-Cookie',
      `${STATE_COOKIE_NAME}=${encodeURIComponent(nonce)}; HttpOnly; SameSite=Lax; Path=${CALLBACK_PATH}; Max-Age=${maxAge}`
    );
  }
}

function clearStateNonceCookie(req: Request, res: Response): void {
  if (isSecureRequest(req)) {
    res.append(
      'Set-Cookie',
      `${STATE_COOKIE_NAME}=; HttpOnly; Secure; SameSite=None; Path=${CALLBACK_PATH}; Max-Age=0`
    );
  } else {
    res.append(
      'Set-Cookie',
      `${STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=${CALLBACK_PATH}; Max-Age=0`
    );
  }
}

function renderOAuthCallbackHtml(success: boolean, errorMessage?: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: errorMessage || 'Google authentication failed.' };
  const safeJson = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
  const targetOriginJson = JSON.stringify(getFrontendOrigin());
  const fallbackSuccessJson = JSON.stringify(`${getFrontendUrl()}/`);
  const fallbackLoginJson = JSON.stringify(`${getFrontendUrl()}/login`);
  const statusText = success
    ? 'Google sign-in successful. This window should close automatically.'
    : 'Google sign-in could not be completed. You can close this window and try again.';

  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>PixelMart Google Sign-In</title></head>
  <body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;color:#111317;">
    <script>
      (function () {
        var msg = ${safeJson};
        var targetOrigin = ${targetOriginJson};
        if (window.opener) {
          window.opener.postMessage(msg, targetOrigin);
          window.close();
        } else {
          window.location.href = msg.type === 'OAUTH_AUTH_SUCCESS' ? ${fallbackSuccessJson} : ${fallbackLoginJson};
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}

export async function handleGoogleAuthUrl(req: Request, res: Response): Promise<void> {
  const provider = createGoogleProvider();
  if (!provider) {
    res.status(501).json({
      error: 'Google Sign-In is not configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the server environment.',
      code: 'GOOGLE_NOT_CONFIGURED',
    });
    return;
  }

  try {
    const { state, nonce, codeVerifier } = createOAuthState();
    setStateNonceCookie(req, res, nonce);
    const url = await provider.createAuthorizationURL({
      state,
      scopes: [],
      codeVerifier,
      redirectURI: getGoogleRedirectUri(),
    });
    res.json({ url: url.toString() });
  } catch (err) {
    console.error('[PixelMart Better Auth] Failed to create Google authorization URL:', (err as Error).message);
    res.status(500).json({ error: 'Unable to start Google Sign-In right now.' });
  }
}

export async function handleGoogleCallback(req: Request, res: Response): Promise<void> {
  const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
  const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
  const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
  const cookieNonce = typeof req.cookies?.[STATE_COOKIE_NAME] === 'string'
    ? (req.cookies[STATE_COOKIE_NAME] as string)
    : undefined;

  clearStateNonceCookie(req, res);

  if (error) {
    const friendly = error === 'access_denied'
      ? 'Google sign-in was cancelled.'
      : 'Google returned an authentication error.';
    res.status(400).type('html').send(renderOAuthCallbackHtml(false, friendly));
    return;
  }

  const consumed = consumeOAuthState(state, cookieNonce);
  if (!code || !consumed) {
    res
      .status(400)
      .type('html')
      .send(renderOAuthCallbackHtml(false, 'Your sign-in session expired or could not be verified. Please try again.'));
    return;
  }

  const provider = createGoogleProvider();
  if (!provider) {
    res
      .status(500)
      .type('html')
      .send(renderOAuthCallbackHtml(false, 'Google Sign-In is not configured on the server.'));
    return;
  }

  try {
    const tokens = await provider.validateAuthorizationCode({
      code,
      codeVerifier: consumed.codeVerifier,
      redirectURI: getGoogleRedirectUri(),
    });

    const userInfo = await provider.getUserInfo(tokens);
    const profile = userInfo?.user;
    if (!profile || !profile.email) {
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, 'Google did not provide a valid email address.'));
      return;
    }

    if (!profile.emailVerified) {
      res
        .status(403)
        .type('html')
        .send(renderOAuthCallbackHtml(false, 'Please verify your Google email address before signing in.'));
      return;
    }

    const email = profile.email.trim().toLowerCase();
    const googleId = String(profile.id || '');
    const safePhoto = sanitizeUrl(profile.image || '');
    const now = new Date().toISOString();

    let user = await db.findUserByEmail(email);
    if (user) {
      if (user.status === 'blocked') {
        res
          .status(403)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              false,
              'Your account has been blocked by an administrator. Contact support for assistance.'
            )
          );
        return;
      }

      // Preserve existing role/status; only link Google identity and update login timestamp.
      const nextProvider = user.passwordHash ? 'both' : 'google';
      user = (await db.updateUser(user._id, {
        googleId: googleId || user.googleId,
        emailVerified: true,
        authProvider: nextProvider,
        photo: user.photo || safePhoto,
        lastLoginAt: now,
      }))!;
    } else {
      const displayName = (profile.name || email.split('@')[0] || 'PixelMart User').trim().slice(0, 80);
      // Strictly assign default Buyer role for newly registered Google accounts.
      user = await db.createUser({
        _id: generateId('usr'),
        name: displayName,
        email,
        passwordHash: null,
        role: 'buyer',
        status: 'active',
        photo: safePhoto,
        phone: '',
        bio: '',
        isVerifiedSeller: false,
        sellerApplication: null,
        verification: null,
        wishlist: [],
        tokenVersion: 0,
        authProvider: 'google',
        googleId,
        emailVerified: true,
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    const token = await signSessionToken(user);
    setAuthCookie(req, res, token);
    res.status(200).type('html').send(renderOAuthCallbackHtml(true));
  } catch (err) {
    console.error('[PixelMart Better Auth] Google callback failed:', (err as Error).message);
    // Return 500 rather than 502/503/504 so upstream reverse proxies pass the callback HTML through intact.
    res
      .status(500)
      .type('html')
      .send(renderOAuthCallbackHtml(false, 'Unable to complete Google Sign-In. Please try again.'));
  }
}
