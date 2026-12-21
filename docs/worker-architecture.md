# Automated Ingestion Worker & Scheduled Execution Architecture

This document explains how AI Opportunity Scout runs scheduled background ingestion separately from the HTTP API server and how multiple worker replicas coordinate safely using Neon PostgreSQL.

---

## 1. API Server vs. Worker Responsibilities

| Process | Entrypoint | NPM Scripts | Responsibilities |
|---|---|---|---|
| **Backend API Server** | `backend/src/server.ts` | `npm run dev:backend` / `npm --prefix backend run start` | Serves authenticated user endpoints (`/api/v1/auth`, `/api/v1/profile`), admin operational API (`/api/v1/admin/ingestion`), CORS/CSRF/rate limits. **Never starts scheduled ingestion automatically.** |
| **Ingestion Worker** | `backend/src/worker.ts` | `npm run worker:dev` / `npm run worker:start` | Polls enabled due `SourceDefinition` rows, recovers abandoned expired leases, executes due sources via `SourceIngestionOrchestrator`, and periodically runs `expirePassedDeadlines`. Loads zero frontend dependencies. |

---

## 2. Running the Worker Locally & in Production

### Local Development
1. Ensure `backend/.env` is configured with `DATABASE_URL` (pooled Neon URL) and other required backend variables (`validateEnv`).
2. Keep `INGESTION_WORKER_ENABLED="false"` in persistent `.env` if you do not want accidental polling, then enable per-command:
   ```bash
   # Development mode (tsx watch)
   INGESTION_WORKER_ENABLED=true npm run worker:dev
   ```

### Production Build & Execution
```bash
# Build backend JavaScript bundle (outputs dist/server.js and dist/worker.js)
npm --prefix backend run build

# Run worker independently alongside web/API service(s)
INGESTION_WORKER_ENABLED=true npm run worker:start
```

If `INGESTION_WORKER_ENABLED` is `"false"` (default), `worker.ts` logs that scheduling is disabled, disconnects Prisma cleanly, and exits with status `0` without starting any timer loops.

---

## 3. Environment Configuration

| Variable | Default | Valid Range / Values | Purpose |
|---|---|---|---|
| `INGESTION_WORKER_ENABLED` | `"false"` | `"true"` \| `"false"` | Explicit opt-in gate required to start the scheduler loop. |
| `INGESTION_WORKER_POLL_INTERVAL_MS` | `60000` | `1000`–`86400000` | Delay between completed scheduling cycles (`setTimeout` non-overlapping). |
| `INGESTION_WORKER_BATCH_LIMIT` | `10` | `1`–`100` | Maximum due sources dispatched in a single cycle. |
| `INGESTION_WORKER_CONCURRENCY` | `3` | `1`–`10` | Bounded concurrent adapter executions per cycle (capped at `MAX_INGESTION_CONCURRENCY`). |
| `INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS` | `900000` (15m) | `5000`–`86400000` | Minimum elapsed interval between periodic `expirePassedDeadlines` sweeps. |
| `INGESTION_LEASE_DURATION_MS` | `120000` (2m) | `1000`–`3600000` | Distributed `IngestionRun` lease duration. |
| `INGESTION_HEARTBEAT_INTERVAL_MS` | `30000` (30s) | `< INGESTION_LEASE_DURATION_MS` | Heartbeat renewal interval for active runs. |

---

## 4. Source Enablement & Polling Interval Semantics

- **Disabled sources stay disabled:** Shipped registries (`sr-cern`, `euraxess-rss-job-feed`, `curated-programmes-v1`) default to `enabled: false`. Neither `server.ts` nor `worker.ts` enables disabled sources automatically.
- **Polling interval policy:** Due discovery (`discoverDueSources`) evaluates **only** `enabled: true` sources using:
  - Never attempted (`lastAttemptedRunAt === null`) -> **immediately due** (unless a `RUNNING` row exists).
  - Previously attempted -> due when `now >= lastAttemptedRunAt + pollIntervalMinutes * 60_000`.
  - Ordering is deterministic: never-attempted first, then oldest `lastAttemptedRunAt` ascending, then `sourceKey` and `id`, bounded by `INGESTION_WORKER_BATCH_LIMIT`.
- **No infinite retry spin:** `reconcileSourceRunCompletion` updates `SourceDefinition.lastAttemptedRunAt` on **every** terminal outcome (`SUCCESS`, `PARTIAL`, and `FAILED`), and `recoverAbandonedRunsForSource` also updates `lastAttemptedRunAt` upon lease recovery. Failed or crashed sources therefore wait for their configured `pollIntervalMinutes` rather than looping tightly every minute.

---

## 5. Multi-Worker Replica Safety & Lease Recovery

Running multiple worker processes/replicas against the same Neon PostgreSQL database is safe without a separate Redis/BullMQ queue:

1. **PostgreSQL Transaction-Scoped Advisory Locks (`claimSourceExecution`):** Every source claim acquires `pg_advisory_xact_lock` derived from `ingestion:source-execution:${sourceId}` inside a short transaction, checks for any existing `RUNNING` row for that source, and atomically creates one `IngestionRun` with `leaseOwnerId`, cryptographic `leaseToken`, and `leaseExpiresAt`.
2. **Duplicate Discovery Protection:** Even if Worker A and Worker B discover the same due source simultaneously, the advisory lock serializes claims: Worker A runs the adapter while Worker B receives `SOURCE_INGESTION_IN_PROGRESS` (`SKIPPED_ALREADY_RUNNING`) and emits zero duplicate runs.
3. **Stale Lease Recovery:** If a worker process crashes mid-run (`SIGKILL` / OOM), `discoverDueSources` detects the expired `leaseExpiresAt` (or stale unleased threshold) and invokes `recoverAbandonedRunsForSource` under the same per-source advisory lock, transitioning the abandoned row to `FAILED` (`EXECUTION_LEASE_EXPIRED`) and clearing `leaseToken` to fence any zombie worker.
4. **Why Redis/BullMQ is Currently Unnecessary:** Source schedules are coarse (minutes to hours, tens of sources) and state/locks/leases/history already live transactionally in PostgreSQL. Avoiding Redis prevents split-brain state, dual-store operational cost, and uncoordinated partial records at current project scale.

---

## 6. Database Requirements, Shutdown Guarantees, and Remaining Limitations

- **Database Connection:** Workers connect at runtime using pooled `DATABASE_URL` (`@prisma/adapter-neon`). Each worker replica holds its own small `PrismaNeon` pool; size replica counts within your Neon connection/compute limits.
- **Worker Shutdown Behavior vs. Full Graceful Drain (`worker.ts` & `ingestionScheduler.service.ts`):**
  - **What worker shutdown currently guarantees (`SIGINT` / `SIGTERM` after `worker.start()` completes):** Once signal handlers are registered, a `shuttingDown` guard deduplicates repeated signals and calls `worker.stop()` before `await prisma.$disconnect()` and `process.exit(0)`. Inside `worker.stop()`, the worker clears its pending `pollTimer` (preventing new cycles), fires `activeAbortController.abort(...)` (propagating `AbortSignal` into active `orchestrator.runBatch` -> `executeSourceAdapter` -> `IngestionHttpClient` / `PerHostRateLimiter` waits), and awaits `inFlightCyclePromise` so Prisma stays connected while an aborted run finalizes to `FAILED`.
  - **Why this is NOT a complete graceful shutdown / drain guarantee:**
    1. *No shutdown timeout or forced drain deadline:* `await worker.stop()` waits unboundedly for `inFlightCyclePromise` to settle; if an external step or stalled DB query blocks until the orchestrator/OS sends `SIGKILL`, the run remains `RUNNING` until `leaseExpiresAt` (`120s` default) and relies on lease recovery.
    2. *Uncoordinated sub-phases:* `AbortSignal` cancels HTTP transport and rate-limiter waits, but does not interrupt in-flight `expirePassedDeadlines`, `discoverDueSources`, `recoverAbandonedRunsForSource`, or already-fetched item persistence loops inside `executeSourceAdapter` (which run to completion before `inFlightCyclePromise` resolves).
    3. *Startup-cycle window:* In `worker.ts`, signal handlers are registered after `await worker.start()`, so a signal arriving during the initial startup `executeCycle()` triggers default OS termination rather than `worker.stop()` (falling back to `leaseExpiresAt` recovery).
  - **Distinction from API-server shutdown (`server.ts`):** The API server (`backend/src/server.ts`) only invokes `server.close(async () => { await prisma.$disconnect(); process.exit(0); })` with no `shuttingDown` guard, no keep-alive socket draining timeout, and no `AbortSignal`/coordinator drain for admin-triggered operations. Both unified graceful shutdown hardening across API + worker and structured telemetry/logging remain separate upcoming milestones.
- **Single-Query Polling Cadence:** `pollIntervalMinutes` precision is bounded by `INGESTION_WORKER_POLL_INTERVAL_MS` (e.g., ±60s jitter).
