# Staging Deployment Templates & Pre-Flight Guide (`M4.7`)

These templates define the **four independent runtime processes** required for a controlled AI Opportunity Scout staging deployment:

1. **Frontend Web App (`frontend`)** — `NODE_ENV=production npm --prefix frontend run start`
2. **Backend API Server (`api`)** — `NODE_ENV=production node backend/dist/server.js` (`INGESTION_WORKER_ENABLED="false"`, `MATCHING_WORKER_ENABLED="false"`)
3. **Standalone Matching Worker (`matching-worker`)** — `NODE_ENV=production MATCHING_WORKER_ENABLED="true" node backend/dist/matchingWorker.js`
4. **Standalone Ingestion Worker (`ingestion-worker`)** — `NODE_ENV=production INGESTION_WORKER_ENABLED="true" node backend/dist/worker.js`

## Prerequisites Requiring Authorization Before Live Staging Provisioning

- Provision an **isolated Neon staging project or dedicated staging branch** (separate from development and never copied from production user data).
- Provision a hosting target (reverse-proxy TLS ingress + Node 22+ runtime processes) and inject secrets via the hosting platform's secret manager (never via committed `.env*` files).
- Choose a `SameSite=Lax`-compatible custom domain topology (`https://staging.example.com` + `https://api.staging.example.com`, or unified origin `https://staging.example.com` + `/api/*`).
- Provision a staging `NVIDIA_API_KEY` and operator alert webhooks/channels for log/probe failures.

## Pre-Migration Target Verification

Before running `npm --prefix backend run db:migrate:deploy` against any staging target:

1. Audit migration SQL offline:
   ```bash
   npm --prefix backend run db:migrate:audit
   ```
2. Verify target `DATABASE_URL` and `DIRECT_URL` endpoint pairing and applied migrations (read-only, zero secrets printed):
   ```bash
   npm --prefix backend run db:verify-target
   ```
3. Take a Neon branch recovery snapshot before running `db:migrate:deploy` per [database-backup-and-restore.md](../../docs/database-backup-and-restore.md).
