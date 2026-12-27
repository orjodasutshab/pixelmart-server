# PixelMart — Server

Express API for PixelMart, a multi-vendor marketplace for digital products.

- **API:** https://pixelmartserverbd.vercel.app
- **Health check:** https://pixelmartserverbd.vercel.app/api/health
- **Live site:** https://pixelmartbd.vercel.app
- **Client repository:** https://github.com/orjodasutshab/pixelmart-client

## Key features
- Email and password authentication with Better Auth and the MongoDB adapter
- Role-based access (Buyer, Seller, Admin) and ownership checks on the server
- Search, filters, sorting and pagination
- Dashboard statistics from real database records
- Stripe Checkout with signed webhook verification
- 10% platform commission and 90% seller earnings
- Private product files stored in Cloudinary and served only after a purchase check
- AI recommendations with the Gemini API

## How authentication is verified
On login, Better Auth creates a session. The client sends the session token with each request. Express middleware asks Better Auth to validate it, then loads the user's role and status from MongoDB. Roles and user IDs sent by the client are never trusted. Missing or expired sessions get `401`; wrong roles get `403`.

## npm packages
- `express`, `cookie-parser`, `multer`, `zod` — API, cookies, uploads, validation
- `mongodb`, `better-auth` — database and authentication
- `jsonwebtoken` — signed tokens
- `stripe` — payments
- `cloudinary` — file storage
- `@google/genai` — AI recommendations
- `ws` — realtime messages
- `dotenv` — environment variables
- `typescript`, `tsx`, `esbuild` — development and build

## Run locally
```bash
npm install
cp .env.example .env   # fill in your own values
npm run dev
```

## Environment variables
`NODE_ENV`, `MONGODB_URI`, `MONGODB_DB_NAME`, `JWT_SECRET`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `FRONTEND_URL`, `BACKEND_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GEMINI_API_KEY`, `CLOUDINARY_URL`

Optional: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `RESEND_API_KEY`, `EMAIL_FROM`

Real values are kept in the hosting settings and are not committed.
