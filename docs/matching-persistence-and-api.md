# Matching Persistence & API Integration (`M4.3`)

This document covers the `M4.3` persistence layer (`backend/src/services/match.service.ts`) and authenticated HTTP API (`backend/src/routes/match.routes.ts`, mounted at `/api/v1/matches`), connecting `Profile` and `Opportunity` PostgreSQL records to the `M4.2.3.3` hybrid matching engine (`evaluateHybridMatch`) and storing canonical results in `OpportunityMatch`.

---

## 1. Persistence & Freshness Semantics (`match.service.ts`)

### Canonical Digest Verification & Legacy `null` Handling

- `Profile.contentDigest` and `Opportunity.contentDigest` remain nullable in PostgreSQL for pre-`M4.2.1` rows.
- `match.service.ts` **never** treats `null === null` as a cache hit. It always computes canonical SHA-256 digests (`computeProfileContentDigest` / `computeOpportunityContentDigest`) directly from the loaded canonical `Profile` (`PROFILE_INCLUDE`) and `Opportunity` (`skills`) records.
- During persistence (`persistEvaluatedMatchTransaction`), if `Profile.contentDigest` or `Opportunity.contentDigest` is `null` or differs from the canonical digest, it is updated atomically inside the write transaction alongside `OpportunityMatch`.

### `CURRENT` vs `STALE` Classification (`assessMatchFreshness`)

Every returned `OpportunityMatchDto` includes `freshnessStatus: 'CURRENT' | 'STALE'` and `staleReasons: MatchStaleReason[]`:

| Reason Code | Trigger Condition |
|---|---|
| `PROFILE_CHANGED` | `stored.profileDigest !== currentProfileDigest` |
| `OPPORTUNITY_CHANGED` | `stored.opportunityDigest !== currentOpportunityDigest` |
| `DEADLINE_PASSED` | `stored.eligibilityStatus !== 'INELIGIBLE'` and `opportunity.applicationDeadline <= now` |
| `SCORING_VERSION_CHANGED` | `stored.scoringVersion` mismatches active version (`m4.2.3-hybrid-v1` for hybrid rows; `m4.2.2-deterministic-v1` for deterministic rows) |
| `PROMPT_VERSION_CHANGED` | `EVALUATED` row `promptVersion !== "m4.2.3-semantic-v1"` |
| `MODEL_CHANGED` | `EVALUATED` row `modelId !== activeModelId` (when configured) |
| `AI_FALLBACK_PENDING` | `FALLBACK_DETERMINISTIC` row from a transient/recoverable AI failure (so retryable fallbacks never masquerade as current hybrid matches and are retried automatically) |

- Stage-A `SKIPPED_INELIGIBLE` rows (`eligibilityStatus === 'INELIGIBLE'`, `scoringVersion === 'm4.2.2-deterministic-v1'`, `modelId: null`, `promptVersion: null`) report `CURRENT` with unchanged digests and require zero Nemotron calls.
- Sparse-catalog deterministic short-circuits (`aiFallback.reasonCode === 'NO_SEMANTIC_COMPONENTS_AVAILABLE'`) also report `CURRENT` when digests match because `evaluateHybridMatch` performs zero HTTP calls for those inputs.

### Provenance Storage

`OpportunityMatch.verifiedEvidence` stores a structured JSON envelope containing:
- `deterministic`: M4.2.2 `VerifiedMatchEvidenceItem[]`
- `semanticLinks`: M4.2.3.2 `VerifiedSemanticEvidenceLink[]`
- `semanticEvaluation`: verified semantic rationales, skill signals, prose eligibility diagnostic, and citation accounting
- `aiEvaluationStatus`: `'EVALUATED' | 'SKIPPED_INELIGIBLE' | 'FALLBACK_DETERMINISTIC'`
- `aiFallback`: fallback metadata (`used`, `reasonCode`, `failureCategory`, `mode`)

Reading raw legacy `VerifiedMatchEvidenceItem[]` arrays remains backward-compatible.

---

## 2. Concurrency & Stale-Overwrite Protection

`recomputeUserMatchForOpportunity` executes in three phases so database transactions are never held open across slow Nemotron HTTP calls:

1. **Snapshot Read & Cache Check:** Load owned `Profile` (`userId`) and `Opportunity`, compute canonical digests, and if `!force` and `freshnessStatus === 'CURRENT'`, return `{ recomputed: false, cacheHit: true }` without calling `NemotronGateway`.
2. **Off-Transaction Evaluation:** Run `evaluateHybridMatch(...)` with the snapshot digests and optional `AbortSignal` / `ShutdownCoordinator`.
3. **Advisory-Locked Re-Verify & Atomic Write:** Inside `db.$transaction`:
   - Acquire `pg_advisory_xact_lock` on `opportunity-match:<profileId>\0<opportunityId>` (via shared `deriveAdvisoryLockPair` + `acquireTransactionAdvisoryLocks`).
   - Re-read fresh `Profile` and `Opportunity` and recompute canonical digests.
   - If either digest changed mid-flight, abort the write without modifying `OpportunityMatch` (retrying up to `maxStaleConflictRetries` default `1`, or failing with `409 MATCH_INPUT_STALE_CONFLICT`).
   - Upsert `OpportunityMatch` with an outer `P2002` retry loop for defense in depth.

In `aiFailureMode: 'strict'`, transient AI errors propagate before Phase 3 so previously persisted matches remain intact.

---

## 3. Authenticated API Endpoints (`/api/v1/matches`)

All routes enforce `createRequireAuth` (HttpOnly JWT cookie) and derive `profile` strictly from `req.user.id`. `POST` endpoints enforce CSRF Origin/Referer checks and dedicated `express-rate-limit` limiters (`30 / 15m` single recompute, `10 / 15m` batch recompute) plus `ShutdownCoordinator` tracking/cancellation.

| Method & Path | Purpose | Validation / Key Semantics |
|---|---|---|
| `GET /api/v1/matches` | Paginated match list for authenticated user | `.strict()` query (`eligibilityStatus`, `confidence`, `freshnessStatus`, `minScore`, `category`, `workMode`, `countryCode`, `search`, `deadlineWithinDays`, `sortBy: 'score' \| 'computedAt' \| 'deadline'`, `page`, `limit <= 100`). Uses SQL `COUNT`/`LIMIT`/`OFFSET` (removing any in-memory scan cap) and `NULLS LAST` deadline sorting. Returns `404 PROFILE_NOT_FOUND` if user has no profile. |
| `GET /api/v1/matches/status` | DB-aggregated status & queue overview (M4.5) | Mounted before `/:opportunityId`. Computes total/current/stale/eligibility counts (`COUNT(*) FILTER`), open/14-day deadlines, and `MatchFanoutRequest` / `MatchRecalculationJob` counts in PostgreSQL without loading match rows into Node memory; returns `200` with `hasProfile: false` before CV upload. |
| `GET /api/v1/matches/:opportunityId` | Fetch single persisted match | Validates `:opportunityId`. Returns `404 MATCH_NOT_FOUND` if not yet computed; otherwise returns `200` with `freshnessStatus` and provenance. |
| `POST /api/v1/matches/:opportunityId/recompute` | Evaluate & persist match for one opportunity | `.strict()` body `{ force?: boolean, aiFailureMode?: 'resilient' \| 'strict' }`. Rejects client-supplied `profileId`, `score`, or `digests`. Returns `{ recomputed, cacheHit, match }`. |
| `POST /api/v1/matches/recompute` | Bounded batch recomputation (`limit <= 20`) | `.strict()` body (`limit` default `10` max `20`, `force`, `includeIneligible`, `aiFailureMode`, filters, optional `opportunityIds` max `20`). Scans in bounded pages (`50` per page, max `250` candidates), prioritizes `OPEN`/`UNKNOWN` opportunities plus existing non-`INELIGIBLE` matches needing status updates, runs with bounded concurrency (`2`), and isolates per-item errors cleanly. |

## 4. Authenticated Opportunity Discovery & Preferences APIs (`M4.5`)

- `GET /api/v1/opportunities` & `GET /api/v1/opportunities/:opportunityId` (`opportunity.routes.ts`): cookie-authenticated discovery across both evaluated and unevaluated postings, supporting `search`, `category`, `workMode`, `countryCode`, `status`, `deadlineWithinDays`, `sortBy: 'publishedAt' | 'deadline'` (`NULLS LAST`), full posting metadata/provenance, and strictly user-scoped nullable `matchSummary`.
- `PATCH /api/v1/profile/preferences` (`profile.routes.ts`): updates all 9 `ProfilePreference` fields inside one PostgreSQL transaction (`undefined` preserves, `null` clears nullable fields including tri-state `willingToRelocate`, `[]` clears arrays), recomputes `Profile.contentDigest` via `syncProfileContentDigestInTransaction`, and atomically enqueues coalesced `PROFILE_PREFERENCES_UPDATED` fanout work when the digest changes.
