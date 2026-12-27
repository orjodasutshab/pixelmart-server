# PixelMart Server (`pixelmart-server`)

Standalone Express + TypeScript + WebSocket backend API for **PixelMart**, preserving the 6-collection MongoDB architecture (with automatic `.data/pixelmart.json` fallback when `MONGODB_URI` is unset) and the standard **10% platform commission / 90% seller net share**.

## Structure

```text
src/
  server.ts          Express + WebSocket API entry point
  config/env.ts      Environment, origin allowlist, and port helpers
  controllers/       Health, Google OAuth callback, and Stripe webhook handlers
  routes/            Auth, marketplace, commerce, communication, and dashboard routers
  services/          AI, auth/JWT/cookies, email, monitoring, notifications, realtime, rewards, seed, utils
  models/            6-collection database adapter and document types
  middleware/        CORS, security headers, input sanitization, and rate limiting
```

## Prerequisites

- **Node.js** `>= 20.0.0` (LTS recommended)
- **npm** or **bun**
- Optional: MongoDB 6/7+, Stripe test/live keys, Google OAuth credentials, Gemini API key, Resend API key

## Installation

```bash
npm install
# or
bun install
```

Copy `.env.example` to `.env` and fill in your values (never commit `.env`).

## Scripts

| Command | Purpose |
| :--- | :--- |
| `npm run dev` | Start dev server with auto-reload on port `4000` |
| `npm run build` | Type-check (`tsc --noEmit`) and bundle `dist/server.js` via `esbuild` |
| `npm start` | Run compiled production server (`node dist/server.js`) |
| `npm run start:ts` | Run server directly from TypeScript via `tsx` |
| `npm run typecheck` | Run TypeScript check (`tsc --noEmit`) |
| `npm run lint` | Run TypeScript check (`tsc --noEmit`) |
| `npm run clean` | Remove compiled output (`dist/`) |

## Key Ports & Endpoints

- **Default Port:** `4000` (`PORT` env var)
- **Health Check:** `GET /api/health`
- **API Base:** `/api/*`
- **WebSocket Endpoint:** `ws://localhost:4000/ws` (or `wss://` in production)
- **Google OAuth Callback:** `GET /auth/callback` (register `<BACKEND_URL>/auth/callback` in Google Cloud Console)
- **Stripe Webhook:** `POST /api/webhooks/stripe` (raw body preserved before JSON parser)
- **Public Uploaded Images:** `/public-uploads/*` (served with `Cross-Origin-Resource-Policy: cross-origin`)

## Running Locally with `pixelmart-client`

1. Set `FRONTEND_URL=http://localhost:5173`, `BACKEND_URL=http://localhost:4000`, and `CORS_ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173`.
2. Start this server: `npm run dev`
3. In `pixelmart-client`, set `VITE_API_URL=http://localhost:4000` and run `npm run dev`.

## MongoDB & Sandbox Payments

- If `MONGODB_URI` is configured, all 6 collections (`users`, `categories`, `products`, `orders`, `payments`, `reviews`) persist in MongoDB (`MONGODB_DB_NAME`, default `pixelmart`).
- If `MONGODB_URI` is unset, the server falls back to an atomic local store at `.data/pixelmart.json`.
- If `STRIPE_SECRET_KEY` is unset, checkout runs in server-signed sandbox mode; payments are still verified server-side before unlocking digital downloads.

## Deploying Separately

1. Deploy `pixelmart-server` to a Node/WebSocket-capable host (Render, Railway, Fly.io, Cloud Run, or VPS).
2. Build command: `npm run build`; Start command: `npm start`.
3. Set production environment variables: `NODE_ENV=production`, `MONGODB_URI`, `JWT_SECRET`, `FRONTEND_URL=https://your-client-domain`, `BACKEND_URL=https://your-api-domain`, `CORS_ALLOWED_ORIGINS=https://your-client-domain`, plus optional `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GEMINI_API_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`.
4. Note: Persistent disk or external object storage is required if hosting user uploads (`public_uploads/` / `private_uploads/`) across container restarts.
