# Matching Data Model & Canonical Digests (`M4.2.1`)

This document describes the additive database schema introduced in `M4.2.1` and the deterministic canonical content-digest design that future matching stages (`M4.2.2+`) rely on for caching, invalidation, and ownership integrity.

---

## 1. Schema Models & Relationships

Migration: [`20261222000000_m4_2_1_matching_foundation`](../backend/prisma/migrations/20261222000000_m4_2_1_matching_foundation/migration.sql)

### Modified Existing Models (Additive Only)

- **`Profile`:** Added nullable `contentDigest String?` (`TEXT NULL`). Existing profiles are preserved without synthetic backfills until created/updated through profile mutation paths.
- **`Opportunity`:** Added nullable `contentDigest String?` (`TEXT NULL`). Existing canonical opportunities are preserved cleanly without affecting ingestion deduplication or reconciliation.

### New Models & Enums

1. **`ProfilePreference`** (`1:1` optional relation with `Profile` via `profileId @unique`, `onDelete: Cascade`):
   - Captures explicit user-provided matching preferences (`preferredCategories`, `preferredWorkModes`, `preferredCountryCodes`, `preferredLocations`, `willingToRelocate`, `citizenshipCountryCode`, `workAuthorizationCountries`, `targetGraduationYear`, `currentDegreeLevel`).
   - Uses explicit nullable types (`Boolean?`, `String?`, `Int?`, `DegreeLevel?`) and empty defaults (`@default([])`) so unprovided attributes stay unknown—never inferred from names, locations, or institutions and never defaulted to implied consent or work authorization.
   - `DegreeLevel` enum: `HIGH_SCHOOL`, `ASSOCIATE`, `BACHELORS`, `MASTERS`, `PHD`, `POSTDOC`, `OTHER`.

2. **`OpportunityMatch`** (current canonical match state per `(profileId, opportunityId)`):
   - Enforces `@@unique([profileId, opportunityId])` with cascade deletes on both `Profile` and `Opportunity`.
   - Uses explicit enums (`MatchEligibilityStatus`: `ELIGIBLE | ELIGIBILITY_UNKNOWN | INELIGIBLE`; `MatchConfidence`: `HIGH | MEDIUM | LOW`).
   - Supports deterministic-only results (`modelId String?`, `promptVersion String?`, `componentScores Json?` are nullable and excluded from unique constraints).
   - Stores cache/reproducibility metadata: `scoringVersion`, `promptVersion`, `modelId`, `profileDigest`, `opportunityDigest`, and `computedAt`, indexed on `(profileId, eligibilityStatus, overallScore)`, `(profileId, computedAt)`, and `(opportunityId)`.

### Ownership Integrity

Match ownership intentionally traverses `User (1) -> (1) Profile (userId @unique) -> (N) OpportunityMatch (profileId)` without denormalizing `userId` onto `OpportunityMatch`. Service and API layers in `M4.3` enforce strict per-user isolation by resolving `Profile` from `req.user.id` (or filtering `profile: { userId }`).

---

## 2. Canonical Content Digests (`matchingDigests.ts`)

Implemented in [matchingDigests.ts](../backend/src/utils/matchingDigests.ts) using SHA-256 over `canonicalStringify(...)` (lexicographically sorted object keys at every depth).

### Profile Digest (`computeProfileContentDigest`)

- **Included fields:** `headline`, `summary`, `location` (as supplied), `skills` (`name`, `category`, preserving `evidenceType` `'demonstrated'` vs. `'claimed'`), `educations`, `projects` (`title`, `description`, `technologies`, `startDate`, `endDate`, `status`), `experiences`, `researchWorks`, `achievements`, `leadershipRoles`, `extracurriculars`, `interests`, `competitiveProfiles` (`platform`, `problemsSolved`, `rating`, `details`), and normalized `preference`.
- **Excluded fields:** `id`, `userId`, child row `id`/`profileId`, `fullName`, `email`, `phone`, `profileLinks`, `Project.url`, `CompetitiveProgrammingProfile.handle`/`profileUrl`, `contentDigest`, and `createdAt`/`updatedAt`.
- **Equivalence guarantees:** Empty strings/whitespace-only optional values collapse identically to `null`; absent `preference` and all-empty `ProfilePreference` map to the identical canonical structure; child collections sort deterministically after normalization so delete-and-recreate updates without content changes preserve the identical digest.

### Opportunity Digest (`computeOpportunityContentDigest`)

- **Included fields:** `title`, `description`, `organization`, `category`, `countryCode`, `location`, `workMode`, `employmentType`, `eligibilityCriteria`, `degreeRequirements` (sorted unique), `graduationYears` (sorted unique), `applicationDeadline` (UTC ISO-8601), `sourceDeadlineText`, `status`, and normalized `skills` (sorted lowercase unique).
- **Excluded fields:** `id`, `dedupeKey`, `applicationUrl`/`canonicalApplicationUrl`, `rawPayload`, `rawChecksum`, `sourceRecords`, ingestion run/source IDs, `statusReason`, `publishedAt`/`firstDiscoveredAt`/`lastVerifiedAt`, `contentDigest`, and `createdAt`/`updatedAt`.

---

## 3. Cache Invalidation, Mutation Contracts & Future Milestones

- A cached `OpportunityMatch` row is valid whenever `(match.profileDigest === profile.contentDigest) && (match.opportunityDigest === opportunity.contentDigest) && (match.scoringVersion === activeScoringVersion) && (match.modelId === activeModelId)` (or `match.modelId === null` for Stage-A `INELIGIBLE` short-circuits).
- **Profile & Preference Synchronization Contract (`Profile.contentDigest`):**
  - `saveExtractedProfile` and `updateCurrentProfile` in [profile.service.ts](../backend/src/services/profile.service.ts) compute `Profile.contentDigest` inside the same database transaction from the freshly persisted state and skip extra writes when the digest is unchanged.
  - Because `ProfilePreference` is stored in a separate `1:1` table without database triggers, future `ProfilePreference` mutations (`M4.3+`) **must** follow this transactional pattern:
    1. Begin a Prisma transaction (`db.$transaction(...)`).
    2. Create, update, or delete `ProfilePreference` inside that transaction (`tx`).
    3. Call `syncProfileContentDigestInTransaction(tx, profileId)` using the **same** transaction client `tx` (never starting a nested transaction or committing separately).
    4. Commit both operations atomically.
  - **Bypass Warning:** Direct `prisma.profilePreference.*` writes outside a transaction calling `syncProfileContentDigestInTransaction` leave `Profile.contentDigest` stale and can cause cache-hit false positives in future matching evaluations.
- **Opportunity Digest & Deadline-Expiration Locking ([opportunity.service.ts](../backend/src/services/opportunity.service.ts)):**
  - `upsertOpportunityFromSource` updates `Opportunity.contentDigest` inside its advisory-locked transaction only when changed.
  - `expirePassedDeadlines` acquires the identical ordered advisory lock coordinates (`buildOpportunityDeadlineLockPairs`, using the same `opportunity:dedupe:*` and `opportunity:source-record:*` namespaces as `buildOpportunityUpsertLockPairs`) per candidate inside a transaction, re-reads the fresh `Opportunity` + `skills` state while locked, re-verifies eligibility (`OPEN`/`UNKNOWN` and `applicationDeadline <= now`), skips candidates modified to a non-expirable state, and writes `status = 'EXPIRED'` with a freshly computed `contentDigest` atomically.
- **Intentionally deferred (`M4.2.2+`):** Eligibility/scoring engine (`M4.2.2`), Nemotron semantic matching (`M4.2.3`), `ProfilePreference` / `OpportunityMatch` API & cache orchestration (`M4.3`), and historical match snapshots or batch worker sweeps (`M4.4`).
