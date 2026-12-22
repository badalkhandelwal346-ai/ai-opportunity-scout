# Shutdown & Crash-Recovery Architecture Guide

This document describes the bounded shutdown lifecycles, cancellation boundaries, lease fencing, and recovery guarantees for both the AI Opportunity Scout API server (`backend/src/server.ts`) and standalone ingestion worker (`backend/src/worker.ts`).

---

## 1. Configuration (`backend/.env.example`)

| Variable | Default | Valid Range | Purpose |
|---|---|---|---|
| `SHUTDOWN_TIMEOUT_MS` | `15000` (15s) | `1000`–`300000` | Maximum graceful drain duration before abandoning stuck operations. |
| `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS` | `20000` (20s) | Strictly `> SHUTDOWN_TIMEOUT_MS`, max `360000` | Hard process termination deadline if Node's event loop fails to exit after drain/timeout cleanup. |

Invalid or non-strictly-ordered configurations (`SHUTDOWN_FORCE_EXIT_TIMEOUT_MS <= SHUTDOWN_TIMEOUT_MS`) fail startup validation immediately in `resolveShutdownConfig()` and `validateEnv()`.

---

## 2. Shared Shutdown Coordinator (`backend/src/config/shutdownCoordinator.ts`)

Both `server.ts` and `worker.ts` coordinate termination through `createShutdownCoordinator`:

1. **Idempotent Signal Handling:** `SIGINT` and `SIGTERM` map to a single cached `shutdownPromise`; repeated signals never trigger duplicate cleanup, duplicate DB disconnects, or duplicate exits.
2. **Pre-Startup Registration & Tracked Startup:** Signal handlers attach **before** database readiness queries (`SELECT 1`), `app.listen(...)`, or initial `worker.start()` scheduling, and initial startup steps (`worker-startup-db-check`, `api-startup-db-check`, `api-startup-listen`) are tracked so late completion after shutdown neither starts listeners/workers nor leaks Prisma connections.
3. **Single Shared Deadline Across Bounded Phases:**
   - Starts the deadline (`Date.now() + SHUTDOWN_TIMEOUT_MS`) immediately when `initiateShutdown()` begins.
   - Marks `isShuttingDown() = true` so new tracked operations fail immediately with `503 SERVER_SHUTTING_DOWN`.
   - Bounds `onStopAcceptingWork()`, aborts `shutdownCoordinator.signal` (`ShutdownAbortedError`), bounds active tracked operations + `onDrain()` to the remaining budget from that same deadline, runs `onTimeoutCleanup()` with a strictly bounded post-timeout slice if intake or drain timed out, and runs `onDisconnectDatabase()` bounded to the remaining deadline **only when zero active tracked operations remain**.
   - Reports failure accurately (`drained: false`, `exitCode: 1`, `timedOutPhases`, `failedPhases`) if intake, drain, cleanup, or database disconnection fails or times out.
   - Separates the optional `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS` watchdog timer (enabled in `worker.ts` and `server.ts` entrypoints).

---

## 3. Standalone Worker Shutdown Lifecycle (`backend/src/worker.ts`)

1. `SIGINT`/`SIGTERM` attaches prior to `SELECT 1` and `worker.start()`.
2. On shutdown trigger:
   - `worker.stop({ timeoutMs: SHUTDOWN_TIMEOUT_MS })` sets `stopped = true` (subsequent `runCycle()` calls immediately return `skippedBecauseStopped: true`), clears any pending `pollTimer`, and aborts `activeAbortController`.
   - `discoverDueSources()` exits its stale-recovery loop cleanly if `signal.aborted`.
   - `SourceIngestionOrchestrator.runBatch()` stops claiming new queued sources once `signal.aborted` is set (`errorCode: 'EXECUTION_ABORTED'`, creating zero new `RUNNING` rows).
   - `executeSourceAdapter()` checks `ctx.signal?.aborted` **before** each remaining item persistence and **before** final `SUCCESS` reconciliation (`reconcileSourceRunCompletion`), transitioning aborted runs cleanly to `FAILED` (`EXECUTION_ABORTED`, `completedCompletely: false`, zero missing-record reconciliation) while leaving already-committed item transactions intact.
   - If the active cycle drains within `SHUTDOWN_TIMEOUT_MS`, Prisma disconnects cleanly and the worker exits `0`.
   - If the active cycle remains hung past `SHUTDOWN_TIMEOUT_MS`, its `RUNNING` row and `leaseToken` are **preserved intact** (not falsely cleared or marked `SUCCESS`), DB disconnect is skipped for safety, and the process exits `1` so another replica/operator safely recovers the run via `recoverAbandonedRunsForSource` after `leaseExpiresAt` (`120s` default) expires.

---

## 4. API Server Shutdown Lifecycle (`backend/src/server.ts`)

1. `SIGINT`/`SIGTERM` attaches before `SELECT 1` and `app.listen(...)`.
2. On shutdown trigger:
   - New HTTP requests hitting Express immediately receive `503 Service Unavailable` (`SERVER_SHUTTING_DOWN`) with `Connection: close`.
   - New manual retries (`POST /api/v1/admin/ingestion/sources/:sourceId/retry`) are rejected with `503 SERVER_SHUTTING_DOWN`.
   - `httpServer.close()` stops accepting new TCP connections, and `httpServer.closeIdleConnections()` immediately drops idle keep-alive sockets so keep-alive pools do not stall shutdown.
   - Active tracked admin retries (`shutdownCoordinator.trackOperation('admin-retry:<sourceId>', ...)`) receive `AbortSignal` and finish safely (`FAILED` / `EXECUTION_ABORTED`, never returning false `200 SUCCESS`).
   - Active non-idle HTTP requests drain up to `SHUTDOWN_TIMEOUT_MS`. If the deadline expires, `httpServer.closeAllConnections()` forcibly closes remaining sockets and exits `1` cleanly.

---

## 5. What `AbortSignal` Can and Cannot Cancel

- **Cancellable via `AbortSignal`:**
  - Outbound `IngestionHttpClient` TCP/HTTPS requests and retry sleeps.
  - `PerHostRateLimiter` queued wait timers.
  - Pending queued sources in `SourceIngestionOrchestrator.runBatch()`.
  - Upcoming records in `executeSourceAdapter()` **before** normalization/upsert starts.
  - Final reconciliation boundary **before** marking a run `SUCCESS`.
- **NOT cancellable via JavaScript `AbortSignal`:**
  - **Already-executing SQL queries or active Prisma `$transaction` blocks:** JavaScript `AbortSignal` does not preempt PostgreSQL wire execution or force rollback of a committed transaction. Once an individual `upsertOpportunityFromSource` transaction commits, it remains committed safely; if an in-flight transaction hangs past `SHUTDOWN_TIMEOUT_MS`, bounded shutdown leaves the DB connection alone until exit/force-exit and relies on `leaseExpiresAt` + advisory-lock recovery (`recoverAbandonedRunsForSource`) plus `leaseToken` fencing to block late stale writes from evicted workers.

---

## 6. Deployment Recommendations & Known Limitations

- **Orchestrator Grace Period:** Configure platform grace timeouts (`stop_grace_period` / Kubernetes `terminationGracePeriodSeconds`) strictly **greater than `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS`** (recommended: `SHUTDOWN_TIMEOUT_MS=15000`, `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS=20000`, container grace period `>= 30s`) so Node drains cleanly before the platform sends `SIGKILL`.
- **Remaining Limitations:**
  - An operation blocked inside a synchronous CPU loop or a non-aborting SQL socket waits up to `SHUTDOWN_TIMEOUT_MS` / `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS` before termination.
  - Untracked background promises (none expected outside `shutdownCoordinator.trackOperation`) or non-admin HTTP handlers that ignore socket closure do not receive explicit `AbortSignal`.
  - Structured JSON logging and external metrics/alerting for `SHUTDOWN_TIMEOUT_MS` hits remain scoped for the upcoming observability milestone.
