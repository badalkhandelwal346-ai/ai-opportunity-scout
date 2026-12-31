# Production Deployment & Operations Runbook (`M4.6`)

This runbook covers the production deployment architecture, environment validation, database migration safety, health/readiness probes, observability, incident playbooks, and CI/CD workflows for **AI Opportunity Scout**.

> **Status & Scope Note:** M4.6 implements production configuration hardening, worker readiness/health instrumentation, static migration safety auditing, CI workflows, and operational runbooks. Live cloud provisioning and production deployment have **not** yet been executed.

---

## 1. Service Topology & Process Separation

AI Opportunity Scout operates as **four logically separate runtime processes** backed by **Neon PostgreSQL** and outbound **NVIDIA NIM**:

| Process | Entrypoint | Scaling / Cardinality | Responsibilities |
| :--- | :--- | :--- | :--- |
| **Frontend Web App** | `frontend` (`npm --prefix frontend run start`) | Horizontally scalable (stateless HTTP) | Next.js 16 App Router UI; enforces same-origin `/api/*` rewrites (`BACKEND_ORIGIN`) and relative `/api/v1/...` credentialed requests in production (ignoring `NEXT_PUBLIC_API_URL`). |
| **Backend API Server** | `backend/dist/server.js` (`npm --prefix backend run start`) | Horizontally scalable (stateless HTTP) | Auth, CSRF, CORS, rate limiting, CV PDF upload & synchronous extraction, profile/preference APIs, opportunity discovery, manual match evaluation/retrieval, admin ingestion endpoints, `/api/v1/health`, `/api/v1/ready`. **Never starts background workers.** |
| **Ingestion Worker** | `backend/dist/worker.js` (`npm --prefix backend run worker:start`) | 1+ opt-in replicas (`INGESTION_WORKER_ENABLED="true"`) | Polls due enabled `SourceDefinition` rows, acquires PostgreSQL transaction advisory locks + run leases, fetches & normalizes opportunities, renews heartbeats, expires passed deadlines, emits structured logs/metrics, optional probe port. |
| **Matching Worker** | `backend/dist/matchingWorker.js` (`npm --prefix backend run matching-worker:start`) | 1+ opt-in replicas (`MATCHING_WORKER_ENABLED="true"`) | Reconciles missed work, expands `MatchFanoutRequest` chunks with canonical ordering, claims/executes `MatchRecalculationJob` leases, coordinates shared DB-backed `AiProviderBudgetState` leases & circuit breaker for NVIDIA NIM, persists `OpportunityMatch` / `MatchFallbackSuppression`, optional probe port. |

### External Infrastructure Dependencies

- **Neon PostgreSQL:**
  - **Runtime (`DATABASE_URL`):** Pooled Neon hostname (`-pooler`) used by API server and both workers via `@prisma/adapter-neon`.
  - **Migrations (`DIRECT_URL`):** Direct non-pooled Neon hostname **mandatory** for `prisma migrate deploy` / Prisma CLI schema operations.
- **NVIDIA NIM (`NVIDIA_BASE_URL`):**
  - External OpenAI-compatible inference API (`https://integrate.api.nvidia.com/v1` default).
  - Required for synchronous CV PDF extraction (`POST /api/v1/profile/cv`) and hybrid semantic matching. Outages degrade background/manual matching gracefully to deterministic evaluation without blocking core CRUD/discovery APIs.

---

## 2. Production Prerequisites

1. **Runtime:** Node.js `^22.22.2` / `^24.15.0` / `>=26.0.0` (`npm` workspace packages cleanly installed with `npm ci`). Notice `jsdom@^31.3.0` (frontend dev test runner) requires `^22.22.2 || ^24.15.0 || >=26.0.0`.
2. **PostgreSQL:** Neon PostgreSQL database provisioned with SSL/TLS (`sslmode=require`), pooled connection string (`DATABASE_URL`), and direct connection string (`DIRECT_URL`).
3. **Domain / TLS & Same-Site Origin Topology:**
   - Auth uses `HttpOnly`, `SameSite=Lax` cookies (`Secure` enforced when `NODE_ENV=production`).
   - Browser frontend origin (`FRONTEND_URL`) and public API origin (`PUBLIC_BACKEND_URL`, if separate) **must share the same scheme (`https://`) and registrable site** (for example `https://app.example.com` and `https://api.example.com`) and must terminate TLS before Node.js.
4. **Reverse Proxy Trust:**
   - Keep `TRUSTED_PROXY_HOPS=0` only when the API receives direct connections with no reverse proxy.
   - Set `TRUSTED_PROXY_HOPS` (`1..5`) **only** to the measured number of trusted reverse-proxy hops that overwrite/strip untrusted client `X-Forwarded-For` headers cleanly.
   - For the `Vercel → Render` staging path (`deploy/staging/env.api.staging.example`), **do not guess a hop count**: `TRUSTED_PROXY_HOPS` remains omitted/pending live M4.7.3 measurement because incorrect proxy trust corrupts `req.ip` client-IP extraction and rate-limit behavior.

---

## 3. Environment Variables Reference

All runtime environment parsing is fail-closed in [env.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/config/env.ts). When `NODE_ENV=production`, startup aborts immediately on missing required variables, placeholder credentials, `http://` origin or AI URLs, localhost/non-TLS DB URLs, colliding ports, invalid `ADMIN_EMAILS`, or enabled integration-test flags.

### A. Backend API & Shared Runtime (`DATABASE_URL` required; `DIRECT_URL` optional at runtime)

| Variable | Required in Prod | Default / Notes | Fail-Closed Production Validation |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | Yes | `production` | Activates HTTPS checks, `Secure` cookies, JSON logging, and production config rules. |
| `PORT` | No | `5001` (`1..65535`) | Must not collide with worker health ports. |
| `DATABASE_URL` | **Yes** | — | Must be `postgresql://`/`postgres://`, non-localhost, no `sslmode=disable`/`allow`/`prefer`. Pooled Neon URL recommended. |
| `DIRECT_URL` | Migrations Only | Optional for API/workers | If set at runtime, cannot be localhost or downgrade TLS. Mandatory for `db:migrate:deploy`. |
| `JWT_SECRET` | **Yes** | — | Minimum 32 characters; placeholders and repeated-character values rejected in production. Generate via `openssl rand -hex 64`. |
| `JWT_EXPIRES_IN` | No | `24h` | Positive duration (`15m`, `24h`, `7d`). |
| `AUTH_COOKIE_NAME` | No | `aos_token` | Non-empty cookie identifier. |
| `FRONTEND_URL` | **Yes** | `http://localhost:3000` (dev) | Must be exact origin (`https://...`), no wildcard/path/query/hash. |
| `PUBLIC_BACKEND_URL` | Recommended | Optional | If set, must use `https://` in prod and pass same-site check against `FRONTEND_URL`. |
| `TRUSTED_PROXY_HOPS` | Recommended | `0` (`0..5`) | Strict integer hop count (`true`/`false`/negative rejected). |
| `ADMIN_EMAILS` | No | `""` | Comma-separated lowercase emails; malformed email syntax fails startup. |
| `NVIDIA_API_KEY` | **Yes** | — | Non-empty; template placeholders rejected in production. |
| `NVIDIA_MODEL` | **Yes** | — | Exact NIM model identifier (for example `nvidia/nemotron-3.5-super-vl-120b-a12b`). |
| `NVIDIA_BASE_URL` | No | `https://integrate.api.nvidia.com/v1` | Must use `https://` in production. |
| `NVIDIA_TIMEOUT_MS` | No | `120000` | Range `1000..300000` ms. |
| `SHUTDOWN_TIMEOUT_MS` | No | `15000` | Graceful drain deadline (`1000..300000` ms). |
| `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS` | No | `20000` | Hard force-exit timeout; strictly `> SHUTDOWN_TIMEOUT_MS`. |
| `LOG_LEVEL` | No | `info` (prod), `silent` (test) | `debug`, `info`, `warn`, `error`, or `silent`. |
| `READY_CHECK_TIMEOUT_MS` | No | `3000` | Bounded DB probe timeout (`100..30000` ms). |
| `METRICS_LOG_INTERVAL_MS` | No | `0` (disabled) | `0` or `5000..86400000` ms; emits `metrics.snapshot` logs (final snapshot always emitted on shutdown). |

### B. Ingestion Worker Only

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `INGESTION_WORKER_ENABLED` | `"false"` | Must explicitly be `"true"` for `dist/worker.js` to schedule ingestion. |
| `INGESTION_WORKER_POLL_INTERVAL_MS` | `60000` | Range `1000..86400000`. |
| `INGESTION_WORKER_BATCH_LIMIT` | `10` | Range `1..100` due sources per cycle. |
| `INGESTION_WORKER_CONCURRENCY` | `3` | Range `1..10` concurrent sources. |
| `INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS` | `900000` | Range `5000..86400000` ms. |
| `INGESTION_LEASE_DURATION_MS` | `120000` | Range `1000..3600000` ms; must exceed heartbeat. |
| `INGESTION_HEARTBEAT_INTERVAL_MS` | `30000` | Strictly `< INGESTION_LEASE_DURATION_MS`. |
| `INGESTION_WORKER_HEALTH_PORT` | Unset | Optional local HTTP probe server (`/health`, `/ready`); must differ from `PORT` and matching probe port. |

### C. Matching Worker Only

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `MATCHING_WORKER_ENABLED` | `"false"` | Must explicitly be `"true"` for `dist/matchingWorker.js` to schedule recalculation. |
| `MATCHING_WORKER_POLL_INTERVAL_MS` | `10000` | Range `500..86400000`. |
| `MATCHING_WORKER_FANOUT_CHUNK_SIZE` | `50` | Range `1..500`. |
| `MATCHING_WORKER_JOB_BATCH_LIMIT` | `10` | Range `1..100`. |
| `MATCHING_WORKER_CONCURRENCY` | `2` | Range `1..10`. |
| `MATCHING_WORKER_LEASE_DURATION_MS` | `90000` | Range `1000..3600000` ms; must exceed heartbeat. |
| `MATCHING_WORKER_HEARTBEAT_INTERVAL_MS` | `20000` | Strictly `< MATCHING_WORKER_LEASE_DURATION_MS`. |
| `MATCHING_WORKER_RECONCILE_INTERVAL_MS` | `300000` | Range `1000..86400000`. |
| `MATCHING_WORKER_RECONCILE_BATCH_LIMIT` | `50` | Range `1..500`. |
| `MATCHING_WORKER_SUPPRESSION_TTL_MS` | `21600000` | Range `1000..604800000` (default 6h). |
| `MATCHING_WORKER_MAX_STALE_DEFERRALS` | `5` | Range `1..50`. |
| `MATCHING_WORKER_MAX_ATTEMPTS` | `3` | Range `1..20`. |
| `MATCHING_WORKER_HEALTH_PORT` | Unset | Optional local HTTP probe server (`/health`, `/ready`). |

### D. Frontend Build/Runtime (`frontend`)

| Variable | Required in Prod | Notes |
| :--- | :---: | :--- |
| `BACKEND_ORIGIN` | **Yes** | Server/build-only HTTPS origin unconditionally required in production by `frontend/next.config.ts` to rewrite `/api/:path*` → `${BACKEND_ORIGIN}/api/:path*`. Never prefix with `NEXT_PUBLIC_`. `NEXT_PUBLIC_API_URL` cannot bypass or replace it in `NODE_ENV=production`. |
| `NEXT_PUBLIC_API_URL` | Dev / Test Only | **Ignored in production** (`NODE_ENV=production` always emits relative `/api/v1/...` URLs). Used only in local `development`/`test` environments (defaults to `http://localhost:5001` when unset). |

### E. Forbidden Production Mixing Guards

- `INTEGRATION_TEST_DB_ENABLED="true"` causes immediate startup failure when `NODE_ENV=production`.
- `TEST_DATABASE_URL` or `TEST_DIRECT_URL` equal to `DATABASE_URL` or `DIRECT_URL` causes immediate validation failure across all environments.

---

## 4. Build, Migration & Process Startup Workflow

### Step 1 — Build Artifacts (Zero DB Connection Required)

```bash
# Backend
npm --prefix backend ci
DATABASE_URL="postgresql://build:build@localhost:5432/build_only" npm --prefix backend run db:generate
npm --prefix backend run build

# Frontend (Vercel same-origin rewrite: set server-side BACKEND_ORIGIN, leave NEXT_PUBLIC_API_URL unset)
npm --prefix frontend ci
BACKEND_ORIGIN="https://api.example.com" npm --prefix frontend run build:webpack
```

> **Next.js Build Mode Note:** Standard `next build` (Turbopack) fails in restricted/sandboxed loopback IPC environments (`connect EPERM 127.0.0.1`). `npm --prefix frontend run build:webpack` executes `next build --webpack` cleanly and deterministically in both CI and restricted hosts while leaving `npm --prefix frontend run build` intact.

### Step 2 — Pre-Migration Safety & Neon Backup

1. Run offline static migration safety verification:
   ```bash
   npm --prefix backend run db:migrate:audit
   ```
   This inspects all `backend/prisma/migrations/*/migration.sql` files and fails on unguarded `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `DROP SCHEMA/DATABASE`, or unqualified `DELETE FROM`.
2. Create a pre-migration **Neon recovery snapshot/branch** and verify target DB identity before running migrations (see [database-backup-and-restore.md](file:///Users/badalkhandelwal/ai-opportunity-scout/docs/database-backup-and-restore.md)).

### Step 3 — Deploy Migrations (`DIRECT_URL` Required)

```bash
DIRECT_URL="..." DATABASE_URL="..." npm --prefix backend run db:migrate:deploy
```

- [backend/prisma.config.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/prisma.config.ts) + [migrationDatabase.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/config/migrationDatabase.ts) enforce that `DIRECT_URL` is non-empty, valid PostgreSQL, and **does not contain `-pooler`**, never falling back to `DATABASE_URL`.

### Step 4 — Start Processes

1. **API Server** (`INGESTION_WORKER_ENABLED="false"`, `MATCHING_WORKER_ENABLED="false"`):
   ```bash
   NODE_ENV=production node backend/dist/server.js
   ```
2. **Frontend Server**:
   ```bash
   NODE_ENV=production npm --prefix frontend run start
   ```
3. **Standalone Ingestion Worker**:
   ```bash
   NODE_ENV=production INGESTION_WORKER_ENABLED=true INGESTION_WORKER_HEALTH_PORT=5002 node backend/dist/worker.js
   ```
4. **Standalone Matching Worker**:
   ```bash
   NODE_ENV=production MATCHING_WORKER_ENABLED=true MATCHING_WORKER_HEALTH_PORT=5003 node backend/dist/matchingWorker.js
   ```

---

## 5. Health, Readiness & Shutdown Semantics

### Backend HTTP Probes

| Endpoint | Purpose | Success (`200`) | Failure (`503`) | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/v1/health` | Liveness check | Node HTTP process responding | Shutdown active (`SERVER_SHUTTING_DOWN`) | Does **not** query PostgreSQL or call NVIDIA NIM. |
| `GET /api/v1/ready` | Traffic readiness | Bounded coalesced `SELECT 1` succeeds | DB unreachable (`DATABASE_UNAVAILABLE`), timeout (`READINESS_CHECK_TIMEOUT`), or shutting down | Never fails solely because background workers are stopped. |

### Standalone Worker Health States & Optional Probes

Both workers track structured state via [workerHealth.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/config/workerHealth.ts):

- `DISABLED`: Worker disabled by configuration (`*_WORKER_ENABLED=false`).
- `STARTING`: Startup DB verification / probe binding in progress.
- `HEALTHY_IDLE`: Enabled, DB healthy, waiting for next poll interval.
- `PROCESSING`: Actively executing a cycle.
- `DB_UNAVAILABLE`: Cycle failed with PostgreSQL connection/socket error (`P1001`, `P1002`, `ECONNREFUSED`, `57P01`, etc.).
- `DEGRADED_REPEATED_FAILURES`: Non-DB cycle failures hit `>= 3` consecutive failures.
- `STOPPING` / `STOPPED`: Shutdown drain initiated or completed.

When `INGESTION_WORKER_HEALTH_PORT` or `MATCHING_WORKER_HEALTH_PORT` is configured:
- `GET /health` returns `200` while alive and `503` during `STOPPING` / `STOPPED`.
- `GET /ready` executes a single bounded coalesced `SELECT 1` check and returns `200` only when DB is reachable **and** worker state is `HEALTHY_IDLE` or `PROCESSING`; otherwise `503`.

### Shutdown Guarantees

- API server, ingestion worker, and matching worker share [shutdownCoordinator.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/config/shutdownCoordinator.ts) with idempotent `SIGINT`/`SIGTERM` attachment **before** database `SELECT 1` and port binding.
- In-flight cycles abort cooperativaly via `AbortController` and bounded drain deadlines (`SHUTDOWN_TIMEOUT_MS`), emit final `metrics.snapshot` logs, close HTTP keep-alive connections cleanly, and disconnect Prisma within `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS`.
- Expired `RUNNING` ingestion runs and `MatchRecalculationJob` leases recover safely on subsequent healthy worker cycles rather than clearing locks destructively during forced exits.

---

## 6. Observability, Metrics & Alert Conditions

### Structured Logging & Redaction

- Production (`NODE_ENV=production`) emits single-line JSON logs via [logger.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/config/logger.ts) with automatic `requestId` correlation (`X-Request-Id`).
- [redaction.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/utils/redaction.ts) scrubs PostgreSQL URL credentials, `Authorization`/JWT headers, `NVIDIA_API_KEY`, emails, and sensitive fields across metadata and nested errors. Never log CV PDF text or database URLs.

### Low-Cardinality Metrics (`metrics.snapshot`)

[metrics.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/config/metrics.ts) records bounded counters (`http.requestsTotal`, `status2xx`, `status4xx`, `status5xx`, `status503`, `durationMsAvg`, `durationMsMax`, `readiness`, `ingestion`, `matching`, `ai.callsTotal`, `ai.failuresTotal`, `ai.budgetExhaustedTotal`, `ai.rateLimitedTotal`) without storing dynamic path IDs or PII.

- Set `METRICS_LOG_INTERVAL_MS=60000` (for example) to emit periodic JSON metrics logs, or inspect final snapshots logged automatically on graceful shutdown.

### Recommended Production Alerts

1. **API Readiness Failure:** `/api/v1/ready` returns `503` consecutively for `> 30s`, or `metrics.snapshot.readiness.timeoutsTotal` increments repeatedly.
2. **High 5xx Rate:** Sustained `http.status5xx` spikes in `metrics.snapshot` or `http.request.unhandled_error` log surge.
3. **Worker DB Outage:** Log event `worker.db_unavailable` or worker `/ready` returning `503`.
4. **Worker Repeated Failure Loop:** Log event `worker.repeated_failures_detected` (`consecutiveFailures >= 3`).
5. **NVIDIA NIM Degraded / Circuit Open:** Elevated `ai.budgetExhaustedTotal`, `ai.rateLimitedTotal`, or surge in `jobsFallbackRequeuedTotal` / `jobsFallbackSuppressedTotal`.
6. **Stale Lease Accumulation:** Repeated stale `IngestionRun` recoveries or `jobsStaleExhaustedTotal` increases indicating DB contention or undersized `LEASE_DURATION_MS` vs work latency.

---

## 7. Security Audit & Dependency Posture (M4.6 Baseline)

Verified security controls:
- **Transport / Browser Security:** `helmet()` enabled, `x-powered-by` disabled on both Express API and Next.js (`poweredByHeader: false`), strict explicit origin CORS (`credentials: true`), CSRF Origin/Referer enforcement on cookie-authenticated unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`), strict security response headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`) configured in [next.config.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/frontend/next.config.ts).
- **SSRF & Upload Hardening:** Outbound ingestion adapters enforce DNS-pinned private/loopback IPv4/IPv6 CIDR blocking and manual redirect verification; CV uploads restrict extension (`.pdf`), MIME (`application/pdf`), 5 MB max size, and `%PDF-` magic-byte header verification.
- **Dependency Audit Baseline (`npm audit`):**
  - **Backend (`npm --prefix backend audit` and `npm --prefix backend audit --omit=dev`):** **`0` vulnerabilities** (`prisma@^7.10.1`, `@prisma/client@^7.10.1`, `@prisma/adapter-neon@^7.10.1`, with semver-compatible `3.x` `overrides` pinning `effect@^3.22.6` to resolve `GHSA-7589-6fvf-x4pw` and `mysql2@^3.27.0` to resolve `GHSA-f763-mv98-7rv9`).
  - **Frontend (`npm --prefix frontend audit` and `npm --prefix frontend audit --omit=dev`):** **`0` vulnerabilities** (`next@^16.5.0`, `react@^19.3.1`, `react-dom@^19.3.1`, `vitest@^5.1.2`, `@vitest/coverage-v8@^5.1.2`, `@vitejs/plugin-react@^5.2.0` -> `vite@7.3.8`, `jsdom@^31.3.0` -> `parse5@8.1.1`, `@typescript-eslint/typescript-estree` transitive `minimatch@11.0.31` resolving `GHSA-p9q2-3w37-w9wr`). Zero overrides required in `frontend`.

---

## 8. Failure Playbooks & Incident Response

| Failure Scenario | Symptoms | Safe Operational Action |
| :--- | :--- | :--- |
| **PostgreSQL Transient Outage** | `/api/v1/ready` `503`; `worker.db_unavailable` logs; worker `/ready` `503`. | Verify Neon endpoint status and pooler health. API stays alive (`/api/v1/health` `200`) and recovers automatically once `SELECT 1` succeeds; workers retry next cycle and reclaim expired leases safely. |
| **Failed `prisma migrate deploy`** | Deployment halted during Step 3; schema possibly partially applied or migration marked failed. | **Do not modify historical migrations.** Inspect `_prisma_migrations` table via `DIRECT_URL`, compare exact DDL state, resolve using Prisma recovery runbook (`prisma migrate resolve`) or restore pre-migration Neon branch snapshot per [database-backup-and-restore.md](file:///Users/badalkhandelwal/ai-opportunity-scout/docs/database-backup-and-restore.md). |
| **NVIDIA NIM Outage / 429 Quota Spike** | CV extraction returns `502`/`503`; `ai.budgetExhaustedTotal` or `ai.rateLimitedTotal` climbs; `AiProviderBudgetState` circuit opens. | Core auth, profile CRUD, opportunity discovery, and stored matches continue working. Background matching falls back to deterministic eligibility/scoring (`MatchFallbackSuppression` prevents infinite paid retries for unchanged digests). |
| **Worker Process Crash (`SIGKILL`/OOM)** | Active `IngestionRun` or `MatchRecalculationJob` left `RUNNING` temporarily. | **Do not manually `DELETE` rows or blindly clear `RUNNING` state while another worker may exist.** Once lease expires (`INGESTION_LEASE_DURATION_MS` / `MATCHING_WORKER_LEASE_DURATION_MS`), healthy workers recover/reclaim safely via PostgreSQL lease fencing tokens. Restart worker process after addressing OOM/root cause. |
| **Secret Exposure (`JWT_SECRET`, `NVIDIA_API_KEY`, DB Credentials)** | Suspected key/secret compromise. | **JWT Rotation:** Deploy new `JWT_SECRET` (invalidates existing user sessions cleanly, prompting re-login). **NVIDIA Key Rotation:** Provision new key in NVIDIA NIM, update secret store, rolling-restart API + matching worker, revoke old key. **Neon Password Rotation:** Rotate Neon role password, update runtime/direct secrets, restart processes. |

### Rollback Procedure & Limitations

- **Application Code Rollback (Safe when additive schema):** Re-deploy previous built API/frontend/worker artifacts **only when** database schema migrations remain backward-compatible with the prior release.
- **Database Migration Limitation:** Prisma forward-only SQL migrations (`prisma/migrations`) **cannot be automatically rolled back by code deploys**. Reversing breaking schema changes requires restoring the pre-migration Neon branch snapshot or authoring a new reviewed corrective migration (verified with `npm --prefix backend run db:migrate:audit`).

---

## 9. CI/CD Workflows

- [ci.yml](file:///Users/badalkhandelwal/ai-opportunity-scout/.github/workflows/ci.yml): Automatic verification on `main` push and PRs (`secret-hygiene`, `backend-ci`, `frontend-ci`) running `prisma validate`, `db:migrate:audit`, `typecheck`, `lint`, unit suites, production builds (`build:webpack` on frontend), and both full (`dev` + `prod`) and `--omit=dev` dependency audits (`--audit-level=low`, catching critical/high/moderate/low vulnerabilities) without requiring production secrets.
- [isolated-integration.yml](file:///Users/badalkhandelwal/ai-opportunity-scout/.github/workflows/isolated-integration.yml): Manual `workflow_dispatch`-only workflow locked to the `isolated-test` GitHub environment requiring explicit branch confirmation (`aos-m3-6-1-test`) and isolated `TEST_DATABASE_URL` / `TEST_DIRECT_URL` secrets; never targets development or production databases.

---

## 10. Staging Pre-Flight, Monitoring Gaps & Security Escalation (`M4.7`)

- **Staging Templates & Pre-Migration Identity Check:** See [deploy/staging/README.md](file:///Users/badalkhandelwal/ai-opportunity-scout/deploy/staging/README.md) and `npm --prefix backend run db:verify-target` ([verify-db-identity.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/scripts/verify-db-identity.ts)).
- **Code-Level Read & Worker Query Optimizations (`M4.7`):** Read-only discovery/match/status endpoints resolve cached `Profile.contentDigest` via single-row lookup (falling back to full hydration only when `null`), `recomputeDueMatchesForUser` short-circuits already-loaded `CURRENT` cache hits and passes preloaded entities into `attempt === 0`, and `executeClaimedMatchJob` reuses parent snapshots fetched by `claimNextMatchRecalculationJob`.
- **Target Staging Performance Budgets (Co-Located Region Deployment):** `/api/v1/health` p95 `< 25 ms`, `/api/v1/ready` p95 `< 150 ms`, read endpoints (`opportunities`, `matches`, `matches/status`) p95 `< 500 ms`, single match recompute `< 3 s` excluding external LLM time, zero HTTP `5xx` under 4-way concurrent read load. Cross-region developer-laptop measurements against US-East-2 Neon add ~300 ms RTT per roundtrip and are tracked separately from deployed same-region baselines.
- **Zero-Cost Hosting & Synchronous CV Latency Note (`M4.7.2`):** For initial `$0` deployment (`Vercel Hobby` + `Render Free Web Service` + `Neon Staging`), both standalone background workers remain **disabled (`"false"`)** because Render Free services spin down after 15 minutes idle and free background workers/cron jobs are unavailable. Note also that Vercel's external `/api/*` rewrite timeout ceiling is `120 s`: a cold Render wake (`~50–60 s`) combined with observed `~43 s` live CV extraction leaves narrow margin for synchronous `POST /api/v1/profile/cv`; live cookie/CSRF pass-through, exact `TRUSTED_PROXY_HOPS` measurement on the live `Vercel → Render` path (omitted rather than guessed in `env.api.staging.example`, since incorrect proxy trust distorts `req.ip` client-IP extraction and rate limits), and upload timing remain pending `M4.7.3` live staging verification.
- **Current Monitoring, Infra & Backup Gaps (Requires Platform Wiring During Staging Provisioning):**
  - Application processes emit structured JSON logs (`metrics.snapshot`, `worker.db_unavailable`, `worker.repeated_failures_detected`, `http.request.unhandled_error`) and expose `/api/v1/health`, `/api/v1/ready`, and optional worker `/health` + `/ready` HTTP endpoints.
  - Cloud hosting for the 4 processes, dedicated staging Neon database + backup/restore drill, live deployed browser E2E, staging-specific `NVIDIA_API_KEY`, and external log aggregation/alert webhooks remain **BLOCKED** until provisioned/authorized.
- **Security Incident Escalation Procedure:**
  1. Immediately quiesce affected API/worker replicas if active credential abuse or SSRF/auth bypass is suspected.
  2. Rotate compromised credentials (`JWT_SECRET`, `NVIDIA_API_KEY`, Neon role credentials, `NEON_API_KEY`), clear stale sessions (`JWT_SECRET` rotation invalidates active cookies), and audit `IngestionRun` / `MatchSuppressionResetEvent` / admin logs for unauthorized mutations.
  3. Capture sanitized JSON logs (`requestId` correlation) and restore/verify clean database state from pre-incident Neon branch/snapshot before reopening traffic.
