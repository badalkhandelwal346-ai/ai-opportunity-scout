# AI Opportunity Scout

AI Opportunity Scout is a personalized opportunity discovery platform. **Milestone 1 (Profile Intelligence)** enables a user to upload a text-based CV in PDF format, extract its text safely in memory, convert it into structured profile data via NVIDIA Nemotron (NVIDIA NIM Chat Completions API) with strict anti-fabrication rules, validate the output with Zod, persist it in Neon PostgreSQL using Prisma ORM 7, and review or edit the profile through a Next.js dashboard. **Milestone 2 (Authentication & User Ownership)** secures all profile endpoints and dashboard views with user accounts, `bcryptjs` (cost factor 12) password hashing, HS256 JWT sessions stored in `HttpOnly` cookies, rate limiting, and strict 1:1 User–Profile ownership isolation.

> **Scope notice**: Milestones 1, 1.1, and 2 (Profile Intelligence + Authentication & User Ownership) are implemented. Opportunity matching/discovery (M3) is not yet implemented.

---

## Technology Stack

- **Frontend**: Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4
- **Backend**: Node.js, Express 5, TypeScript, ESM
- **Database**: Neon PostgreSQL
- **ORM & Adapter**: Prisma ORM 7 (`prisma@7.10.1`, `@prisma/client@7.10.1`), `@prisma/adapter-neon`
- **AI**: NVIDIA Nemotron (`nvidia/nemotron-3.5-super-vl-120b-a12b`) via the OpenAI-compatible NVIDIA NIM Chat Completions API (`https://integrate.api.nvidia.com/v1/chat/completions`)
- **Validation**: Zod 4
- **PDF Extraction**: `pdf-parse` v2 (`PDFParse`)
- **Security & Auth**: `bcryptjs` (cost 12, 72-byte UTF-8 password limit enforced), `jsonwebtoken` (HS256, `JWT_EXPIRES_IN` synchronized with `HttpOnly` cookie `maxAge`), `cookie-parser`, server-side CSRF `Origin`/`Referer` validation, per-endpoint `express-rate-limit` (`/register`, `/login`, `/profile/cv`), `helmet`, credentialed `cors`, `multer` memory storage (5 MB max), `%PDF-` signature validation
- **Testing**: Vitest, Supertest, React Testing Library

---

## Prerequisites

- Node.js `>= 22` (verified on Node.js `v26.12.1`) and npm
- A Neon PostgreSQL database with both a **pooled** connection string (`DATABASE_URL`) and a **direct** connection string (`DIRECT_URL`)
- An NVIDIA NIM API key (`NVIDIA_API_KEY`), model ID (`NVIDIA_MODEL`, e.g. `nvidia/nemotron-3.5-super-vl-120b-a12b`), and base URL (`NVIDIA_BASE_URL="https://integrate.api.nvidia.com/v1"`)

---

## Installation

Install dependencies for both `backend/` and `frontend/`:

```bash
npm --prefix backend install
npm --prefix frontend install
```

---

## Environment Variable Setup

Reference `.env.example` at the repository root, plus `backend/.env.example` and `frontend/.env.example`.

1. **Backend (`backend/.env`)**:
   ```env
   PORT=5001
   NODE_ENV=development
   DATABASE_URL="YOUR_NEON_POOLED_CONNECTION_STRING"
   DIRECT_URL="YOUR_NEON_DIRECT_CONNECTION_STRING"
   NVIDIA_API_KEY="YOUR_NVIDIA_API_KEY"
   NVIDIA_MODEL="nvidia/nemotron-3.5-super-vl-120b-a12b"
   NVIDIA_BASE_URL="https://integrate.api.nvidia.com/v1"
   NVIDIA_TIMEOUT_MS=120000
   FRONTEND_URL="http://localhost:3000"
   JWT_SECRET="replace_with_at_least_32_char_random_hex_secret"
   JWT_EXPIRES_IN="24h"
   AUTH_COOKIE_NAME="aos_token"
   ```

2. **Frontend (`frontend/.env.local`)**:
   ```env
   NEXT_PUBLIC_API_URL="http://localhost:5001"
   ```

- `DATABASE_URL` (pooled Neon URL) is used at runtime by `@prisma/adapter-neon` (`PrismaNeon`).
- `DIRECT_URL` (direct Neon URL) is used by `backend/prisma.config.ts` for Prisma CLI schema migrations.

---

## Database Setup & Migration Commands

Generate the Prisma 7 client:

```bash
npm run db:generate
```

Apply migrations against your Neon database (uses `DIRECT_URL` from `backend/.env`):

```bash
npm run db:migrate
```

For non-interactive deployment of existing migrations:

```bash
npm --prefix backend run db:migrate:deploy
```

---

## Development & Build Commands

Run both backend (`http://localhost:5001`) and frontend (`http://localhost:3000`) concurrently from the repository root:

```bash
npm run dev
```

Or run them individually:

```bash
npm run dev:backend
npm run dev:frontend
```

Typecheck, lint, and build both projects:

```bash
npm run typecheck
npm run lint
npm run build
```

---

## API Endpoints

Base URL: `http://localhost:5001/api/v1`

- `GET /api/v1/health` — Backend health check.
- `POST /api/v1/auth/register` — Creates a user account (normalizes email to lowercase, enforces minimum strength and 72-byte UTF-8 bcrypt password limit, hashes with `bcryptjs` cost factor 12), signs a JWT with `JWT_EXPIRES_IN`, sets an `HttpOnly`, `SameSite=Lax` cookie with matching `maxAge`, and returns public user metadata (`201 Created` or `409 Conflict`). Rate-limited independently.
- `POST /api/v1/auth/login` — Verifies user credentials (including 72-byte UTF-8 password limit), sets the `HttpOnly` auth cookie with synchronized `maxAge`, and returns public user metadata (`200 OK` or `401 Unauthorized`). Rate-limited independently.
- `POST /api/v1/auth/logout` — Clears the authentication cookie (`200 OK`). Requires a valid `Origin`/`Referer` when called with an active session cookie.
- `GET /api/v1/auth/me` — Requires a valid `HttpOnly` session cookie (Bearer header fallback is disabled) and returns the authenticated user's public details (`200 OK` or `401 Unauthorized`).
- `POST /api/v1/profile/cv` — Protected (`requireAuth`, rate-limited). Accepts `multipart/form-data` with field `cv` (`.pdf`, `application/pdf`, valid `%PDF-` signature, max `5 MB`). Extracts text in memory, calls NVIDIA Nemotron for structured JSON extraction, validates with Zod, upserts the authenticated user's 1:1 profile via Prisma transaction, and returns the saved profile (`201 Created`).
- `GET /api/v1/profile` — Protected (`requireAuth`). Retrieves the authenticated user's profile and all normalized collections (`200 OK` or `404 Not Found`).
- `PATCH /api/v1/profile` — Protected (`requireAuth`). Validates edits with Zod (rejecting `id`, `userId`, `profileId`, `createdAt`, `updatedAt`, and unknown keys) and updates the authenticated user's profile atomically (`200 OK`).
- `GET /api/v1/profile/skills` — Protected (`requireAuth`). Returns the extracted skills for the authenticated user's profile (`200 OK`).

---

## Testing Commands

Run all automated backend and frontend tests (NVIDIA API calls are mocked in automated tests; database tests use an isolated in-memory Prisma double so your Neon database is never overwritten):

```bash
npm run test
```

Run tests with coverage reports:

```bash
npm run test:coverage
```

Run the safe live NVIDIA NIM connectivity & extraction probe (uses a minimal synthetic prompt without uploading a real CV):

```bash
npm --prefix backend run test:nvidia
```

---

## Known Limitations

- **Stateless JWT sessions (M2 / M2.1)**: Uses `HttpOnly` cookie JWT sessions (`JWT_EXPIRES_IN`, default `24h`) without refresh tokens, email verification, or a server-side token revocation blocklist. Clearing the cookie on `POST /api/v1/auth/logout` ends the browser cookie session, but any previously copied JWT string remains cryptographically valid until expiration.
- **CSRF Origin policy**: State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) carrying an `Origin` or `Referer` header must match `FRONTEND_URL`'s origin (`403 CSRF_ORIGIN_MISMATCH` otherwise). Cookie-authenticated state-changing requests missing both `Origin` and `Referer` fail closed (`403 CSRF_ORIGIN_REQUIRED`), while unauthenticated headerless CLI requests to `/auth/register` or `/auth/login` are permitted.
- **Reverse-proxy rate limiting**: Express `trust proxy` is intentionally disabled until deployment topology is configured; behind a reverse proxy, set the exact hop count so IP-based rate limiters cannot be bypassed via spoofed headers.
- **Text-based PDFs only**: Scanned or image-only PDFs without embedded text yield empty extracted text and are rejected (`422 EMPTY_PDF_TEXT`); OCR is not included in M1/M2.
- **No original file retention**: Uploaded PDFs are processed in memory and discarded immediately after extraction.
- **AI extraction review**: Extracted fields and summaries should be reviewed by the user; AI-generated summaries are not treated as verified evidence.
- **macOS port 5000**: Backend defaults to `PORT=5001` (and frontend `NEXT_PUBLIC_API_URL="http://localhost:5001"`) because macOS AirPlay Receiver occupies port `5000` by default.
