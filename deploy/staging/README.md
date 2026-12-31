# Staging Deployment Templates & Pre-Flight Guide (`M4.7.2`)

This directory documents the **$0 staging deployment architecture** for AI Opportunity Scout:

`Browser → Vercel Hobby (same-origin /api/* rewrite via BACKEND_ORIGIN) → Render Free API (backend/dist/server.js) → Neon Staging PostgreSQL`

For the initial `$0` deployment, **both background workers remain disabled (`INGESTION_WORKER_ENABLED="false"`, `MATCHING_WORKER_ENABLED="false"`)**:

1. **Frontend Web App (`frontend`)** — Vercel Hobby (`npm --prefix frontend run build:webpack`, server-side HTTPS `BACKEND_ORIGIN`, `NEXT_PUBLIC_API_URL` unset; production always issues relative `/api/v1/...` requests and ignores `NEXT_PUBLIC_API_URL`).
2. **Backend API Server (`api`)** — Render Free Web Service (`NODE_ENV=production node backend/dist/server.js`, pooled `DATABASE_URL`, `FRONTEND_URL` set to the Vercel origin, `PUBLIC_BACKEND_URL` omitted, `TRUSTED_PROXY_HOPS` left unset until measured live in `M4.7.3`).
3. **Standalone Worker Templates (Deferred Automation — Disabled at `$0`)** — `env.ingestion-worker.staging.example` and `env.matching-worker.staging.example` apply only when always-on or scheduled worker execution is separately provisioned and authorized.

## Local Development Workflow

- Keep `NEXT_PUBLIC_API_URL="http://localhost:5001"` in `frontend/.env.local` (or set `BACKEND_ORIGIN="http://localhost:5001"` to test the Next.js `/api/*` rewrite locally without needing a deployed Render backend).
- Production builds (`NODE_ENV=production`) unconditionally require a valid `https://` `BACKEND_ORIGIN` in `frontend/next.config.ts` (even if `NEXT_PUBLIC_API_URL` is set) and always emit relative `/api/v1/...` URLs rather than falling back to `localhost` or honoring `NEXT_PUBLIC_API_URL`.

## Pending Live Staging Verification (`M4.7.3`) & Operational Caveats

- Live `Set-Cookie`, `Origin`/`Referer` CSRF pass-through, exact `TRUSTED_PROXY_HOPS` along the live `Vercel → Render` request path, and `5 MB` multipart CV uploads have **not** been validated against live Vercel + Render infrastructure yet.
- Do **not** assert `TRUSTED_PROXY_HOPS=0` or another guessed hop count in `env.api.staging.example` ahead of `M4.7.3`: an incorrect `TRUSTED_PROXY_HOPS` value corrupts `req.ip` client-IP extraction and breaks per-client rate limiting (too low groups distinct browsers under a shared proxy IP; too high or unstripped headers permit `X-Forwarded-For` spoofing).
- Vercel external rewrites enforce a `120 s` request timeout ceiling (`ROUTER_EXTERNAL_TARGET_ERROR`). On a spun-down Render Free web service (`~50–60 s` cold wake-up) plus observed `~43 s` live Nemotron CV extraction, cold-start synchronous CV uploads carry tight timeout margin until asynchronous CV jobs are implemented in a future milestone.

## Pre-Migration Target Verification

Before running `npm --prefix backend run db:migrate:deploy` against any staging target:

1. Audit migration SQL offline:
   ```bash
   npm --prefix backend run db:migrate:audit
   ```
2. Verify target `DATABASE_URL` (`-pooler` runtime) and `DIRECT_URL` (direct non-pooler migration-only) endpoint pairing and applied migrations (read-only, zero secrets printed):
   ```bash
   npm --prefix backend run db:verify-target
   ```
3. Take a Neon branch recovery snapshot before running `db:migrate:deploy` per [database-backup-and-restore.md](../../docs/database-backup-and-restore.md).
