# Observability & Readiness Architecture Guide

This document describes structured logging, request correlation, ingestion traceability, secret/PII redaction, and HTTP health/readiness endpoints across the AI Opportunity Scout API server and standalone ingestion worker.

---

## 1. Logging Architecture & Formats

- **Shared Logger ([logger.ts](../backend/src/config/logger.ts)):** Zero-external-dependency structured logger built with Node.js core APIs (`node:async_hooks`, `node:crypto`).
- **Services:**
  - API process: `service: "ai-opportunity-scout-api"`
  - Standalone worker: `service: "ai-opportunity-scout-worker"`
  - Ingestion pipelines: `service: "ai-opportunity-scout-ingestion"` (or inherited worker/API service logger when invoked via `createIngestionWorker` / admin API)
- **Log Levels (`LOG_LEVEL`):** `debug`, `info`, `warn`, `error`, or `silent`. Defaults to `info` in `development`/`production` and `silent` in `NODE_ENV=test` unless overridden via `LOG_LEVEL`.
- **Fail-Safe Execution:** All log formatting and sink calls run inside a `try/catch` boundary so serialization or output stream failures never crash HTTP request handling or worker cycles.

### Production JSON Format

When `NODE_ENV=production` (or `format: 'json'`), every log entry is emitted as single-line JSON on `stdout` (`debug`/`info`) or `stderr` (`warn`/`error`):

```json
{
  "timestamp": "2026-12-22T09:00:00.123Z",
  "level": "info",
  "service": "ai-opportunity-scout-api",
  "environment": "production",
  "message": "http.request.completed",
  "requestId": "6f29c7a4-5c4c-4c32-8ef7-9d4e4f7a1234",
  "method": "GET",
  "path": "/api/v1/ready",
  "statusCode": 200,
  "durationMs": 14.32
}
```

### Ingestion Execution Example

```json
{
  "timestamp": "2026-12-22T09:01:12.450Z",
  "level": "error",
  "service": "ai-opportunity-scout-worker",
  "environment": "production",
  "message": "ingestion.run.failed",
  "sourceId": "cm3abc...",
  "sourceKey": "sr-cern",
  "provider": "SMARTRECRUITERS",
  "runId": "cm3run...",
  "outcome": "FAILED",
  "durationMs": 1824,
  "fetchedCount": 0,
  "createdCount": 0,
  "updatedCount": 0,
  "skippedCount": 0,
  "failedCount": 0,
  "invalidCount": 0,
  "errorCode": "PROVIDER_HTTP_ERROR",
  "errorCategory": "PROVIDER_FAILURE",
  "errorSummary": "Upstream API returned 502 from https://api.smartrecruiters.com/v1/..."
}
```

In `NODE_ENV=development`, logs format cleanly as single-line human-readable records: `[timestamp] LEVEL (service) [req=...] message {meta}`.

---

## 2. Request ID Propagation ([requestContext.middleware.ts](../backend/src/middleware/requestContext.middleware.ts))

1. **Incoming Validation:** Reads `X-Request-Id` and accepts it **only** when it matches `/^[A-Za-z0-9._:-]{1,128}$/`. Missing, oversized (`> 128` chars), or malformed headers are rejected and replaced with a cryptographically random `crypto.randomUUID()`.
2. **Response Header:** Always sets `X-Request-Id` on the HTTP response (including `404`, `500`, and `503 SERVER_SHUTTING_DOWN` responses).
3. **Concurrency-Safe Context:** Binds `{ requestId }` into `AsyncLocalStorage` (`runWithRequestContext`) for the request lifecycle so HTTP completion logs, `errorHandler`, controllers, and admin-triggered ingestion retries automatically include `requestId` without leaking across concurrent requests.
4. **Query String Stripping:** HTTP completion logs record `req.path` (without query parameters) to prevent tokens or query parameters from entering access logs.

---

## 3. Ingestion Run Correlation & Lease Noise Control

- Lifecycle events log consistent correlation fields (`sourceId`, `sourceKey`, `provider`, `runId`, `durationMs`, `outcome`, `errorCode`, `errorCategory`):
  - `ingestion.worker.cycle_started` / `[ingestion-worker] Cycle complete.` / `[ingestion-worker] Cycle failed.` ([ingestionScheduler.service.ts](../backend/src/services/ingestionScheduler.service.ts))
  - `ingestion.run.claimed` / `ingestion.run.claim_rejected` ([sourceExecutionCoordinator.ts](../backend/src/ingestion/sourceExecutionCoordinator.ts))
  - `ingestion.run.started`, `ingestion.run.completed`, `ingestion.run.aborted`, `ingestion.run.failed`, `ingestion.run.lease_lost` ([executor.ts](../backend/src/ingestion/executor.ts))
  - `ingestion.run.recovered` ([sourceExecutionCoordinator.ts](../backend/src/ingestion/sourceExecutionCoordinator.ts))
  - `ingestion.orchestrator.aborted`, `ingestion.orchestrator.skipped_running`, `ingestion.orchestrator.failed` ([orchestrator.ts](../backend/src/ingestion/orchestrator.ts))
  - `ingestion.retry.dispatched`, `ingestion.retry.dispatch_failed` ([ingestionObservability.service.ts](../backend/src/services/ingestionObservability.service.ts))
- **No Heartbeat Flooding:** Healthy periodic lease renewals do **not** emit log records on every tick; only abnormal lease loss (`ingestion.heartbeat.lease_lost`) emits a `warn` record.
- **No Redundant Multi-Layer Error Spam:** `orchestrator.ts` logs pre-execution skips/failures once and skips re-logging `IngestionLeaseLostError` already emitted by `executeSourceAdapter`.

---

## 4. Redaction & Error Safety Policy ([redaction.ts](../backend/src/utils/redaction.ts))

Every log message, serialized `Error` (including `error.stack`), and metadata object passes through recursive sanitization:
- **Database Credentials:** Strips PostgreSQL connection URL userinfo (including credentials containing `/` or `@`) and query parameters (`postgresql://[REDACTED]@host/db?[REDACTED]`), plus Neon pool/connection error events in [prisma.ts](../backend/src/config/prisma.ts).
- **Credentials & Tokens:** Redacts `Bearer`/`Basic` credentials, JWTs (`eyJ...`), API keys (`nvapi-`, `napi_`, `sk-`, `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `xoxb-`), URL query strings/userinfo, key-value / JSON secrets, and sensitive keys (`password`, `secret`, `token`, `authorization`, `cookie`, `leaseToken`, `cvText`, `rawText`, `extractedText`, `requestBody`, `responseBody`, `body`, `payload`, `email`, `phone`, plus substring/suffix matches).
- **PII & Content Safety:** Masks email addresses (`[REDACTED_EMAIL]`) and formatted phone numbers (`[REDACTED_PHONE]`).
- **Bounds & Cycles:** Protects against circular object references (`[Circular]`), deep nesting (`maxDepth = 5`), large arrays/objects, and oversized strings, and rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
- **Client vs. Server Separation:** Unhandled server errors log redacted stack traces server-side (`http.request.unhandled_error`) while returning only safe typed `INTERNAL_SERVER_ERROR` JSON to clients; `5xx` `AppError.details` are withheld from HTTP responses.
- **Known Redaction Limitations:** Key-based and pattern-based redaction cannot guarantee detection of arbitrary unstructured secret formats or custom free-form strings lacking recognized key names, URLs, JWT shapes, or token prefixes. Keep secrets out of error construction and avoid logging raw payloads directly.

---

## 5. Liveness vs. Readiness

| Endpoint | Purpose | Checks Database? | Shutdown Behavior | Success / Failure Status |
|---|---|---|---|---|
| `GET /api/v1/health` | **Liveness:** confirms Node.js HTTP loop is alive | No (fast static check) | `503 SERVER_SHUTTING_DOWN` + `Connection: close` | `200 OK` |
| `GET /api/v1/ready` | **Readiness:** confirms backend can serve database-backed traffic | Yes (`SELECT 1`, bounded response wait via `READY_CHECK_TIMEOUT_MS`) | `503 SERVER_SHUTTING_DOWN` + `Connection: close` | `200 OK` (`database: "up"`) / `503` (`DATABASE_UNAVAILABLE` or `READINESS_CHECK_TIMEOUT`) |

- Concurrent and repeated `/api/v1/ready` requests coalesce onto **at most one active unresolved `SELECT 1` query** (`activeDatabaseQuery`). Because Prisma `$queryRaw` does not support mid-query wire cancellation, the probe waits until the underlying promise actually settles before clearing `activeDatabaseQuery`—bounding HTTP response time without allowing repeated timeouts to accumulate hung PostgreSQL queries.
- Readiness `503` responses never expose database URLs, hostnames, credentials, raw Prisma errors, or stack traces.

---

## 6. Safe Troubleshooting Guide for Failed Ingestion Runs

1. Query `GET /api/v1/admin/ingestion/sources` or `GET /api/v1/admin/ingestion/sources/:sourceId/health` (admin auth required) to inspect `healthStatus`, `consecutiveFailedRuns`, `lastErrorCode`, `lastErrorCategory`, and `retryBlocked`:
   - `PROVIDER_FAILURE`: Upstream HTTP 5xx, timeout, or HTTP 429 rate limiting (`PROVIDER_HTTP_ERROR`, `PROVIDER_RATE_LIMITED`, `INCOMPLETE_FETCH`).
   - `VALIDATION_FAILURE`: Upstream response/XML/JSON schema mismatch or partial invalid records (`PROVIDER_RESPONSE_INVALID`, `PARTIAL_ITEM_FAILURES`).
   - `DATABASE_FAILURE`: Persistence/transaction failure (`PERSISTENCE_ERROR`).
   - `LEASE_EXPIRED`: Crashed worker or expired lease (`EXECUTION_LEASE_EXPIRED`, `LEGACY_STALE_RUN_RECOVERED`); inspect via `/sources/:sourceId/recovery` and recover via `POST /sources/:sourceId/recover`.
   - `SHUTDOWN_CANCELLED`: Graceful shutdown aborted run mid-flight (`EXECUTION_ABORTED`).
   - `CONFIGURATION_FAILURE`: Disabled source, invalid source config JSON, or unsupported provider (`INVALID_SOURCE_CONFIG`, `SOURCE_DISABLED`).
2. Correlate API-initiated retries across HTTP logs and worker/ingestion logs by filtering JSON logs on `runId`, `sourceId`, or `requestId`.
3. **Production Log Collection:** Run with `NODE_ENV=production` and `LOG_LEVEL=info`, capture `stdout`/`stderr` JSON lines with your container log shipper (Datadog, CloudWatch, Grafana Loki, etc.), and configure Kubernetes/Docker liveness probes on `/api/v1/health` and readiness probes on `/api/v1/ready`.
