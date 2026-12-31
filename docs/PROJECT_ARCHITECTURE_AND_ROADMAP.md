# AI Opportunity Scout — Central Project Architecture & Roadmap

AI Opportunity Scout is an AI-assisted global opportunity discovery and matching platform designed to collect internships, fellowships, research positions, and early-career programmes, extract structured candidate profiles from PDF CVs using NVIDIA Nemotron, and evaluate opportunity fit conservatively using deterministic eligibility checks and grounded semantic evidence.

This document is the central technical architecture, implementation status, and milestone roadmap reference for contributors and coding agents. Every claim about implemented functionality is verified directly against repository source code, Prisma schemas, tests, and Git history.

---

## Table of Contents

1. [Current Project Status](#1-current-project-status)
2. [Product Overview & Intended User Journey](#2-product-overview--intended-user-journey)
3. [User Experience & Frontend Status](#3-user-experience--frontend-status)
4. [Technical Architecture](#4-technical-architecture)
5. [Database Architecture](#5-database-architecture)
6. [Authentication & Security Architecture](#6-authentication--security-architecture)
7. [Opportunity Ingestion Architecture](#7-opportunity-ingestion-architecture)
8. [AI & NVIDIA Nemotron Architecture](#8-ai--nvidia-nemotron-architecture)
9. [Matching Architecture (M4)](#9-matching-architecture-m4)
10. [Roadmap: Milestones 1–8](#10-roadmap-milestones-18)
11. [Final Product Vision](#11-final-product-vision)
12. [Related Documentation & How to Keep This Document Updated](#12-related-documentation--how-to-keep-this-document-updated)

---

## 1. Current Project Status

### Git & Milestone Snapshot

- **Branch:** `main` (synchronized with `origin/main`)
- **Latest Verified Baseline Commit:** `537bb30` — `fix(matching): reject invalid worker model overrides`
- **Latest Implemented Milestone:** **M4.6 — Production Readiness & Deployment Hardening (`COMPLETE`); M4.7 — Staging & Zero-Cost Proxy Preparation (`IN PROGRESS` — live cloud deployment & staging verification pending `M4.7.3`)**
- **Current Phase:** End-to-end backend matching, background recalculation worker (`M4.4`), authenticated discovery/preferences/status APIs, Next.js user workbench (`M4.5`), production readiness/deployment hardening (`M4.6`), and same-origin Vercel `/api/*` rewrite proxy & staging template alignment (`M4.7.2`) are implemented. Live cloud deployment and staging verification remain pending `M4.7.3`.
- **Immediate Next Milestone:** **M4.7.3 — Authorized Live Staging Validation** (Vercel + Render Free API + Neon Staging) followed by **M4.8 / M5** (Async CV extraction, notifications, and tracking).

### Completed vs Planned Milestone Matrix

| Milestone | Scope Summary | Status | Verified Baseline Commit(s) |
|---|---|---|---|
| **M1** | CV PDF upload, text extraction, Nemotron structured profile extraction, Profile UI | **COMPLETE** | `a107355` |
| **M2** | User authentication, `HttpOnly` JWT cookies, 1:1 User–Profile ownership, security baseline | **COMPLETE** | `807f4b3`, `52aa706` |
| **M3** | Multi-adapter opportunity ingestion, registry, orchestrator, lifecycle, worker, Neon test infra, operational hardening | **COMPLETE** | `788085f` through `cd00d0e` |
| **M4.2.1** | Matching database foundation (`ProfilePreference`, `OpportunityMatch`, canonical digests) | **COMPLETE** | `8aadf36` |
| **M4.2.2** | Deterministic eligibility & scoring engine (`m4.2.2-deterministic-v1`) | **COMPLETE** | `67709bb` |
| **M4.2.3.1** | Shared `NemotronGateway` (retries, deadlines, HTTP taxonomy, byte limits) | **COMPLETE** | `e10951f` |
| **M4.2.3.2** | Semantic evidence pipeline (outbound PII scrubbing, catalogs, prompt budgets, citation verifier) | **COMPLETE** | `abc081e` |
| **M4.2.3.3** | Hybrid semantic matching engine (`m4.2.3-hybrid-v1` + resilient deterministic fallback) | **COMPLETE** | `6e4e56d` |
| **M4.3** | Matching persistence service (`match.service.ts`) & authenticated API (`/api/v1/matches`) | **COMPLETE** | `1ccec25` |
| **M4.4** | Automated matching worker, fanout queues, suppression state & provider budget coordinator | **COMPLETE** | `d204ea1` |
| **M4.5** | Discovery API (`/api/v1/opportunities`), transactional `PATCH /api/v1/profile/preferences`, `/api/v1/matches/status`, SQL freshness/deadline queries, and Next.js `/dashboard`, `/opportunities`, `/opportunities/[opportunityId]`, `/matches/[opportunityId]`, `/preferences` UI | **COMPLETE** | `9e3d2cc` |
| **M4.6** | Fail-closed prod config validation, low-cardinality metrics, worker health states & optional probe HTTP servers, static migration safety audit, Next.js security headers, CI/CD workflows & operations runbook | **COMPLETE** *(Pre-deploy)* | `2ce47e5`, `1323f63`, `39e858e` |
| **M4.7** | Staging templates (`deploy/staging/`), target DB identity verification, CV/ingestion/model hardening, same-origin Vercel `/api/*` rewrite (`M4.7.2`) | **IN PROGRESS** *(Live staging deploy & verification pending `M4.7.3`)* | `72fba65`, `27fa3f2`, `3fbd8b6`, `e454822`, `b8d764e`, `537bb30` |
| **M5–M8** | Asynchronous CV extraction, deadline notifications/alerts, application tracking, and multi-replica scaling hardening | **PROPOSED** | *Formal specifications not yet approved* |

### Outstanding Architecture Decisions & Known System Limitations

1. **Both background workers remain disabled for initial `$0` deployment:** Registered ingestion adapters implement the ingestion contract and `matchingWorker.ts` implements automated fanout/recalculation, while shipped `SourceDefinition` configurations (`sr-cern`, `euraxess-rss-job-feed`, `curated-programmes-v1`) default to `enabled: false` and both `INGESTION_WORKER_ENABLED` and `MATCHING_WORKER_ENABLED` default to `"false"` (automated background execution is deferred in the initial Vercel Hobby + Render Free `$0` staging topology).
2. **Same-origin Vercel `/api/*` proxy & cold-start CV timeout risk:** Production frontend builds require `BACKEND_ORIGIN` (`https://`) to rewrite `/api/:path*` → `${BACKEND_ORIGIN}/api/:path*` (`next.config.ts`) and force `getApiBaseUrl()` to `''` (ignoring `NEXT_PUBLIC_API_URL`) so browser requests use relative `/api/v1/...` paths with host-only `SameSite=Lax` cookies; however, Vercel's external rewrite timeout is `120 s`, creating a cold-start timeout risk for synchronous `POST /api/v1/profile/cv` (`~50–60 s` Render Free wake + `~43 s` observed live CV extraction). Live cookie, CSRF, `TRUSTED_PROXY_HOPS` (explicitly omitted rather than guessed in `env.api.staging.example`, because incorrect hop counts distort `req.ip` client-IP extraction and rate limiting), and upload validation remain pending `M4.7.3`.
3. **Database queue state vs worker liveness:** `/api/v1/matches/status` reports PostgreSQL `MatchFanoutRequest` and `MatchRecalculationJob` counts honestly and explicitly notes that queue rows alone cannot guarantee whether a standalone worker process is actively polling.
4. **Per-process rate limiting:** `express-rate-limit` uses in-memory `MemoryStore`; horizontally scaled multi-replica deployments will require edge/WAF limits or a shared rate-limit store.
5. **Live NVIDIA NIM tests require explicit manual verification:** Automated test suites verify `NemotronGateway` and matching with deterministic fetch mocks (`NemotronFetchLike`) rather than calling live NVIDIA endpoints in CI.
6. **Frontend Turbopack IPC constraint in sandboxed/local macOS environments:** Default `next build` (Turbopack) hits host loopback IPC `EPERM` on restricted hosts, while `next build --webpack` compiles the complete Next.js production bundle cleanly.

---

## 2. Product Overview & Intended User Journey

AI Opportunity Scout helps students, researchers, and early-career engineers identify relevant **internships**, **fellowships**, **research programmes**, **scholarships/open-source mentorships**, and related career opportunities—while avoiding fabricated eligibility claims when source postings are incomplete.

### Intended End-to-End Journey vs Current State

| Step | Journey Stage | Current Status | Notes & Operational Prerequisites |
|---:|---|---|---|
| 1 | User registers and signs in | **IMPLEMENTED** | Email/password auth + `HttpOnly` JWT cookie + `/login` and `/register` pages |
| 2 | User uploads a PDF CV | **IMPLEMENTED** | Next.js upload view (`/`), `multer` 5 MB memory check, `%PDF-` signature validation |
| 3 | Nemotron extracts structured profile data | **IMPLEMENTED** | Strict JSON schema via `NemotronGateway` + Zod anti-fabrication validation |
| 4 | User reviews and edits their profile & preferences | **IMPLEMENTED** | Full CV profile sections (`/profile`, `PATCH /api/v1/profile`) and all 9 matching preference fields (`/preferences`, `PATCH /api/v1/profile/preferences`) |
| 5 | Platform collects opportunities from supported providers | **IMPLEMENTED (Requires Operator Enablement)** | Ingestion adapters, orchestrator, and worker are implemented (`M3`), **but** shipped sources default to `enabled: false` and background workers remain disabled in the initial `$0` deployment (manual admin retries supported) |
| 6 | Opportunities are normalized, deduplicated, and tracked | **IMPLEMENTED** | URL canonicalization, `dedupeKey`, advisory-locked upserts, and per-source provenance records |
| 7 | Matching engine evaluates eligibility & relevance | **IMPLEMENTED** | Deterministic (`M4.2.2`) + PII-scrubbed semantic + verified hybrid scoring (`M4.2.3.3`) |
| 8 | Matches are persisted & served through authenticated APIs | **IMPLEMENTED** | `OpportunityMatch` persistence + `/api/v1/matches` (`M4.3`) + `/api/v1/opportunities` & `/api/v1/matches/status` (`M4.5`) |
| 9 | User explores opportunities, match evidence & deadlines in UI | **IMPLEMENTED** | Next.js `/dashboard`, `/opportunities`, `/opportunities/[opportunityId]`, and `/matches/[opportunityId]` (`M4.5`) |
| 10 | Automated match refreshes, deadline alerts & tracking | **PARTIALLY IMPLEMENTED / PROPOSED** | `M4.4` matching worker (`matchingWorker.ts`) is implemented in code (deferred/disabled in initial `$0` deploy); notifications & application tracking remain `PROPOSED` |

---

## 3. User Experience & Frontend Status

The frontend ([frontend/](../frontend)) uses Next.js 16 App Router, React 19, TypeScript, and Tailwind CSS 4. Every user-facing capability is classified strictly from actual frontend routes ([frontend/src/app/](../frontend/src/app)) and mounted backend routers ([backend/src/routes/](../backend/src/routes)):

### Authentication — **IMPLEMENTED**
- **Registration, Login & Session Controls:** `/register` (`RegisterView`), `/login` (`LoginView`), `AuthProvider`, navbar controls, and cookie-authenticated requests (`credentials: 'include'`) routed via Vercel same-origin `/api/*` rewrites (enforced in production) or `NEXT_PUBLIC_API_URL` / localhost fallback (dev/test only) backed by `/api/v1/auth/*`.

### Profile & Preferences — **IMPLEMENTED**
- **CV Extraction & Profile Editing:** `/` (`CvUploadView`), `/profile` (`ProfileEditorView`) covering headline, summary, location, links, skills (`demonstrated` vs `claimed`), education, projects, experiences, research works, achievements, leadership roles, extracurriculars, interests, and competitive programming profiles via `POST /api/v1/profile/cv`, `GET /api/v1/profile`, `PATCH /api/v1/profile`, and `GET /api/v1/profile/skills`.
- **Matching Preferences Editing (`ProfilePreference`):** `/preferences` (`PreferencesEditorView`) edits all 9 preference fields atomically via `PATCH /api/v1/profile/preferences`, syncing `Profile.contentDigest` and coalescing fanout recalculation in one transaction (`M4.5`).

### Dashboard — **IMPLEMENTED**
- **Matching Workbench (`/dashboard`, `MatchingDashboardView`):** Displays KPI summary cards, queue backlog indicators, bounded status polling, `<= 20` batch recompute trigger, filters/sorting, and onboarding/empty states via `GET /api/v1/matches/status` and `GET /api/v1/matches`.

### Opportunity Discovery — **IMPLEMENTED**
- **Discovery Catalog (`/opportunities`, `OpportunityDiscoveryView`):** Authenticated browsing/filtering/sorting of persisted opportunities (`GET /api/v1/opportunities`), showing both evaluated matches and unevaluated postings (`"Not yet evaluated"`, zero fabricated scores) plus on-demand fit evaluation.

### Opportunity & Match Details — **IMPLEMENTED**
- **Combined Detail Views (`/opportunities/[opportunityId]` & `/matches/[opportunityId]`, `OpportunityMatchDetailView`):** Renders full posting metadata, `ELIGIBILITY_UNKNOWN` / `STALE` / `FALLBACK_DETERMINISTIC` disclosures, `UNAVAILABLE` vs numeric component scores, verified citation provenance (`EvidenceProvenancePanel`), and safe `http:`/`https:` apply links.

### Notifications — **PLANNED**
- Opportunity match alerts, deadline reminders, and Telegram or email delivery have no schema, service, worker, or UI implementation yet (`PROPOSED`).

### Admin & Operations — **PARTIALLY IMPLEMENTED (Backend Operational API Only)**
- **Admin Ingestion REST API:** **IMPLEMENTED** (`/api/v1/admin/ingestion/*` gated by `ADMIN_EMAILS`, covering source health, run history, stale runs, manual retries, and lease recovery).
- **Admin Web Console:** **PLANNED** — No admin dashboard pages exist in `frontend/`.

---

## 4. Technical Architecture

```mermaid
flowchart TB
  subgraph Client["Frontend Layer (Vercel Hobby: Next.js 16 + React 19 + Tailwind CSS 4)"]
    UIAuth["Auth, CV Upload, Profile, Preferences, Dashboard & Discovery UI (IMPLEMENTED)"]
    Proxy["Same-Origin /api/* Rewrite Proxy (BACKEND_ORIGIN, <=120s gateway)"]
    UIFuture["Admin Web Console & Notification Settings (PLANNED)"]
  end

  subgraph ApiServer["Render Free API Service (Node.js + Express 5 + Workers Disabled)"]
    Security["Helmet, CORS, Request ID, CSRF Origin Check, Rate Limits, Shutdown Guard"]
    AuthAPI["/api/v1/auth & /api/v1/profile (IMPLEMENTED)"]
    MatchAPI["/api/v1/opportunities & /api/v1/matches (IMPLEMENTED)"]
    AdminAPI["/api/v1/admin/ingestion Operations API (IMPLEMENTED)"]
  end

  subgraph CoreEngines["Domain & AI Engines (IMPLEMENTED)"]
    CVPipeline["PDF Parser + Nemotron CV Extractor"]
    Gateway["Shared NemotronGateway (Retries, Deadlines, Error Taxonomy)"]
    MatchEngine["Hybrid Matching Engine: Eligibility + Deterministic + Sanitizer + Evidence Catalog + Verifier"]
    MatchService["Match Persistence Service (Digests, Snapshot Re-verify, Advisory Locks)"]
  end

  subgraph IngestionPipeline["Opportunity Ingestion Subsystem (IMPLEMENTED - Disabled at $0)"]
    Worker["Standalone Ingestion Worker (worker.ts - Opt-in INGESTION_WORKER_ENABLED=false)"]
    Orchestrator["Orchestrator + Execution Coordinator (Leases & Heartbeats)"]
    Adapters["Adapter Registry (Greenhouse, Lever, Ashby, SmartRecruiters, EURAXESS, GitHub, Curated)"]
    HttpGuard["IngestionHttpClient (SSRF DNS Pinning, Redirect & Size Guards, Host Rate Limiter)"]
    OppService["Opportunity Normalization, Deduplication & Status Reconciliation"]
  end

  subgraph Database["Database Layer (Neon Staging PostgreSQL + Prisma 7)"]
    DB[("Neon PostgreSQL: 27 Domain + Migration Tables, PgBouncer Pool + Direct Migrations")]
  end

  subgraph DeferredAndFuture["Background Workers (Disabled at $0) & Proposed Capabilities"]
    M44["M4.4 Matching Worker (matchingWorker.ts - IMPLEMENTED, Deferred at $0)"]
    Notify["M6+ Notification Dispatch: Email / Telegram Alerts (PROPOSED)"]
  end

  UIAuth -->|Same-Origin Cookies + Relative /api/v1/*| Proxy
  Proxy -->|HTTPS External Rewrite| Security
  UIFuture -.->|Planned UI Integration| Security
  Security --> AuthAPI
  Security --> MatchAPI
  Security --> AdminAPI

  AuthAPI --> CVPipeline
  CVPipeline --> Gateway
  AuthAPI --> DB

  MatchAPI --> MatchService
  MatchService --> MatchEngine
  MatchEngine --> Gateway
  MatchService --> DB

  AdminAPI --> Orchestrator
  Worker --> Orchestrator
  Orchestrator --> Adapters
  Adapters --> HttpGuard
  Orchestrator --> OppService
  OppService --> DB

  M44 -.->|Future Triggering on Profile or Opp Digest Changes| MatchService
  M44 -.-> DB
  Notify -.-> DB
```

### Verified Technology Stack & Versions

Values below are verified directly from [backend/package.json](../backend/package.json), [frontend/package.json](../frontend/package.json), and [env.ts](../backend/src/config/env.ts):

| Layer | Technology / Library | Notes |
|---|---|---|
| **Frontend** | Next.js `^16.5.0`, React `^19.3.1`, TypeScript `^5.8.3`, Tailwind CSS `^4.3.5` | App Router, client views communicating over credentialed `fetch`/`XHR` |
| **Backend** | Node.js ESM (`>=22`, verified runtime), Express `^5.3.0`, TypeScript, Zod `^4.6.7` | Controller -> service -> Prisma separation with operational diagnostics |
| **Database & ORM** | Neon PostgreSQL, Prisma `^7.10.1`, `@prisma/adapter-neon` `^7.10.1` | Pooled `DATABASE_URL` at runtime; direct `DIRECT_URL` for Prisma CLI migrations |
| **AI Provider** | NVIDIA NIM Chat Completions API (`NemotronGateway`, default `https://integrate.api.nvidia.com/v1`) | Native `fetch` with strict `json_schema` structured outputs |
| **Auth & Upload** | `bcryptjs` `^3.0.3`, `jsonwebtoken` `^9.0.3`, `cookie-parser`, `cors`, `helmet`, `express-rate-limit` `^8.7.5`, `multer` `^2.5.0`, `pdf-parse` `^2.4.5` | Cost 12 bcrypt, HS256 JWT in `HttpOnly` cookie, 5 MB in-memory PDF limit |
| **RSS / XML** | `fast-xml-parser` `^5.12.1` | Used by EURAXESS RSS adapter with bounded feed parsing |
| **Tooling & Testing** | Vitest (`^5.1.2` backend / `^3.2.4` frontend), Supertest `^7.3.2`, Testing Library, `oxlint`, ESLint 9, `tsx` | Isolated Neon integration suite + fast in-memory Prisma test harness |

---

## 5. Database Architecture

Database models live in [schema.prisma](../backend/prisma/schema.prisma) across **7 migrations** (`20261202223449_init` through `20261222000000_m4_2_1_matching_foundation`), defining **20 models** and **9 enums**.

### Selected Core Relationships (High-Level ER View)

The simplified ER diagram below illustrates the primary ownership, ingestion, and matching backbone across core tables. For readability, auxiliary 1:N profile child collections (`ProfileLink`, `Achievement`, `Interest`, `LeadershipRole`, `ExtracurricularActivity`, `CompetitiveProgrammingProfile`) are omitted from the diagram and listed in the full inventory immediately below.

```mermaid
erDiagram
  User ||--o| Profile : "owns (userId @unique)"
  Profile ||--o| ProfilePreference : "configures (profileId @unique)"
  Profile ||--o{ Skill : "has"
  Profile ||--o{ Education : "has"
  Profile ||--o{ Project : "has"
  Profile ||--o{ Experience : "has"
  Profile ||--o{ ResearchWork : "has"
  Profile ||--o{ OpportunityMatch : "evaluated for"

  SourceDefinition ||--o{ IngestionRun : "tracks executions"
  SourceDefinition ||--o{ OpportunitySourceRecord : "discovers"
  Opportunity ||--o{ OpportunitySourceRecord : "backed by"
  Opportunity ||--o{ OpportunitySkill : "requires"
  Opportunity ||--o{ OpportunityMatch : "matched against"
```

### Complete Implemented Models & Enums (`20` Models, `9` Enums)

- **User & Profile Domain (`14` models):**
  - `User` (`id`, `email @unique`, `passwordHash`, `fullName`)
  - `Profile` (`userId @unique`, contact fields, `headline`, `summary`, nullable `contentDigest`, cascade-deleting from `User`)
  - `ProfilePreference` (`profileId @unique`, `preferredCategories`, `preferredWorkModes`, `preferredCountryCodes`, `preferredLocations`, `willingToRelocate`, `citizenshipCountryCode`, `workAuthorizationCountries`, `targetGraduationYear`, `currentDegreeLevel`)
  - Child collections on `Profile` (all `onDelete: Cascade`): `ProfileLink`, `Education`, `Skill` (`evidenceType`: `'demonstrated' | 'claimed' | null`), `Project`, `Experience`, `Achievement`, `Interest`, `ResearchWork`, `LeadershipRole`, `ExtracurricularActivity`, `CompetitiveProgrammingProfile` (`@@unique([profileId, platform])`)
- **Ingestion & Opportunity Domain (`5` models):**
  - `SourceDefinition` (`sourceKey @unique`, `provider`, URLs, `enabled`, `pollIntervalMinutes`, `config`, failure/run telemetry)
  - `IngestionRun` (`sourceId`, `status`, `completedCompletely`, item counters, error fields, `leaseOwnerId`, `leaseToken @unique`, `lastHeartbeatAt`, `leaseExpiresAt`, recovery metadata)
  - `Opportunity` (`dedupeKey @unique`, canonical metadata, `degreeRequirements`, `graduationYears`, `applicationDeadline`, `status`, `statusReason`, nullable `contentDigest`)
  - `OpportunitySkill` (`@@unique([opportunityId, normalizedName])`)
  - `OpportunitySourceRecord` (`@@unique([sourceId, externalId])`, `availability`, `consecutiveMissingRuns`, `rawPayload` JSON snapshot capped at 16 KB)
- **Matching Domain (`1` model):**
  - `OpportunityMatch` (`@@unique([profileId, opportunityId])`, indexed on `(profileId, eligibilityStatus, overallScore)`, `(profileId, computedAt)`, `(opportunityId)`; stores `eligibilityStatus`, `eligibilityChecks`, `overallScore`, `componentScores`, `confidence`, `evidenceCoverage`, `matchingSkills`, `missingSkills`, `strengths`, `weaknesses`, `explanation`, `verifiedEvidence`, `scoringVersion`, `promptVersion`, `modelId`, `profileDigest`, `opportunityDigest`, `computedAt`)
- **Enums (`9`):** `SourceProviderType`, `IngestionRunStatus`, `OpportunityCategory`, `OpportunityWorkMode`, `OpportunityStatus`, `SourceRecordAvailability`, `DegreeLevel`, `MatchEligibilityStatus`, `MatchConfidence`

### Ownership, Canonical Identity (`dedupeKey`), and Digest Freshness

1. **User-to-Profile Ownership:** Match ownership traverses `User (1) -> (1) Profile (userId @unique) -> (N) OpportunityMatch`. Service and API layers resolve `Profile` from authenticated `req.user.id` rather than trusting client-supplied profile or user IDs.
2. **Opportunity Canonical Identity (`dedupeKey`) & Safeguards Against Accidental Merging:**
   Implemented in [opportunityDedupe.ts](../backend/src/utils/opportunityDedupe.ts) and [opportunity.service.ts](../backend/src/services/opportunity.service.ts):
   - **Never merges on `title` alone:** Neither `title`, `location`, nor `category` independently establishes canonical opportunity identity (and `location`/`category` are not part of `dedupeKey`).
   - **Preferred `CANONICAL_URL` identity:** When a valid `canonicalApplicationUrl` exists with a specific non-root path (`hasSpecificUrlPath`), `dedupeKey` is `url:<sha256(canonicalUrl)>` so the same posting discovered across multiple sources merges cleanly even if tracking parameters differ.
   - **`SOURCE_SCOPED_FALLBACK` when URL is ambiguous:** When the URL is missing/invalid or points only to a root path (`/`), identity remains source-scoped (`src:<sha256(sourceKey|externalId|normalizedOrg|normalizedTitle)>`) so unrelated opportunities sharing a portal root URL are never silently merged.
   - **Compatibility verification & collision isolation:** Before merging onto an existing `Opportunity` sharing a `dedupeKey`, `areOpportunitiesCompatible` requires identical `canonicalApplicationUrl`, non-conflicting normalized `organization` (when both present), and at least `50%` token overlap on the shorter normalized `title`. Incompatible matches (hash collision or reused URL path across different employers/roles) preserve the existing `Opportunity` and isolate the incoming row under `col:<sha256(sourceKey|externalId|normalizedOrg)>` (`buildCollisionFallbackDedupeKey`).
3. **Canonical Content Digests & Dynamic Freshness Classification:**
   - `computeProfileContentDigest` and `computeOpportunityContentDigest` ([matchingDigests.ts](../backend/src/utils/matchingDigests.ts)) produce SHA-256 digests over normalized matching-relevant fields (excluding DB IDs, timestamps, URLs, raw payloads, and personal contact fields such as `fullName`, `email`, `phone`, `profileLinks`, and competitive handles).
   - Transactional profile updates (`saveExtractedProfile`, `updateCurrentProfile`) and opportunity mutations (`upsertOpportunityFromSource`, `expirePassedDeadlines`) recalculate `Profile.contentDigest` / `Opportunity.contentDigest` atomically.
   - `OpportunityMatch` **does not persist a `freshnessStatus` column in PostgreSQL**. Instead, it stores the evaluated `profileDigest` and `opportunityDigest` snapshots alongside version/model metadata. When a profile or opportunity mutates, its canonical digest changes while existing `OpportunityMatch` rows retain their prior snapshot digests; on any subsequent read or recompute check, `assessMatchFreshness` computes `freshnessStatus: "STALE"` cleanly whenever stored and current digests/versions diverge.

---

## 6. Authentication & Security Architecture

| Security Control | Implemented Behavior & Testing Coverage | Guarantees & Known Limitations |
|---|---|---|
| **Session & Password Auth** | `bcryptjs` cost `12` with 72-byte UTF-8 check (`hashPassword`); HS256 JWT (`sub`, `email`) synced with `HttpOnly`, `SameSite=Lax` cookie (`Secure` whenever `NODE_ENV=production`), `Bearer` fallback intentionally omitted (`extractAuthToken` checks cookie only). | Keeps JWTs inaccessible to client-side JavaScript (`HttpOnly`). **Limitation:** cross-site deployments across separate registrable domains (e.g., `*.vercel.app` + `*.onrender.com`) are rejected fail-closed at startup by `assertSameSiteDeploymentCompatibility`. |
| **User Ownership Isolation** | `createRequireAuth` binds `req.user = { id, email }`; controllers derive profile ownership strictly from `req.user.id` and ignore/reject client-supplied `profileId` or `userId`. Verified by cross-user API isolation tests (`auth.test.ts`, `match.api.test.ts`). | Enforces per-user isolation across tested routes; depends on all future protected routes continuing to use `createRequireAuth` and deriving `Profile` strictly from `req.user.id`. |
| **CSRF Protection** | `createCsrfOriginProtection` verifies `Origin` (or `Referer` origin fallback) equals configured `FRONTEND_URL` on `POST`/`PUT`/`PATCH`/`DELETE`, returning `403` when mismatched or when both headers are absent on cookie-authenticated requests. | Mitigates browser cross-site request forgery against cookie-authenticated state mutations. Relies on accurate `FRONTEND_URL` configuration and browser adherence to `Origin`/`Referer` and `SameSite=Lax` semantics. |
| **Rate Limiting & Proxy Trust** | Dedicated `express-rate-limit` instances guard `/api/v1/auth/register` (`20`), `/api/v1/auth/login` (`20`), `/api/v1/profile/cv` (`15`), `/api/v1/matches/:opportunityId/recompute` (`30`), `/api/v1/matches/recompute` (`10`), and `/api/v1/admin/ingestion` retry/recover (`30`) per 15-minute window. `TRUSTED_PROXY_HOPS` defaults to `0` (`0..5`). | Assumes trusted edge proxies strip client-forged `X-Forwarded-For` values when `TRUSTED_PROXY_HOPS > 0`. **Limitation:** uses per-process `MemoryStore` (counters are not shared across multiple Node replicas). |
| **Input Validation** | `validateBody`, `validateQuery`, `validateParams` wrap `.strict()` Zod 4 schemas with `express.json({ limit: '1mb' })`. Tested routes reject extra/spoofed keys with `400 VALIDATION_ERROR`. | Prevents unexpected fields from reaching service persistence on validated routes; newly introduced routes must apply explicit strict Zod schemas. |
| **Admin Authorization** | `createRequireAdmin` verifies `req.user.email` is present in `ADMIN_EMAILS` **and** matches the persisted `User` email in PostgreSQL. Empty allowlists fail closed (`403 ADMIN_ACCESS_REQUIRED`). | Restricts ingestion operational endpoints to explicitly configured administrators verified in automated API tests. |
| **SSRF & Outbound Network** | [IngestionHttpClient](../backend/src/ingestion/httpClient.ts) + [ssrfProtection.ts](../backend/src/ingestion/ssrfProtection.ts) enforce HTTPS by default, reject non-HTTP(S)/userinfo/non-443 URLs, block loopback/private/link-local/NAT64/metadata CIDRs, pin resolved DNS IPs into socket `lookup` (addressing DNS-rebinding TOCTOU), disable auto-redirects, and revalidate every redirect hop (max `5` default) against host allowlists. | Strongly mitigates SSRF and redirect-escape attacks on adapter fetches as verified by security unit tests; assumes all external source fetches route through `IngestionHttpClient` rather than ad-hoc `fetch` calls. |
| **Logging, Redaction & Readiness** | Single-line JSON logs (`production`), validated `X-Request-Id` (`AsyncLocalStorage`), recursive [redaction.ts](../backend/src/utils/redaction.ts) scrubbing PostgreSQL credentials, API tokens/JWTs, emails, and phones, `5xx` error detail suppression, and bounded coalesced `SELECT 1` `/api/v1/ready` check. | Prevents common credential/PII leakage in logs and error payloads. **Limitation:** pattern/key redaction cannot guarantee detection of arbitrary unstructured secret formats lacking recognized keys, URLs, or token prefixes. |
| **Graceful Shutdown** | [shutdownCoordinator.ts](../backend/src/config/shutdownCoordinator.ts) handles `SIGINT`/`SIGTERM` idempotently under a single shared deadline (`SHUTDOWN_TIMEOUT_MS` 15s default, `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS` 20s default): rejects new HTTP requests (`503 SERVER_SHUTTING_DOWN`), aborts tracked in-flight AI/HTTP operations via `AbortSignal`, and drains active ops before disconnecting Prisma. | Coordinates clean HTTP and worker termination within bounded timeouts; already-submitted SQL statements on the wire finish or rely on lease expiration if force-exit fires. |

---

## 7. Opportunity Ingestion Architecture

### Registered Adapter Providers

All external ingestion sources implement `OpportunitySourceAdapter` (`fetchOpportunities`) and resolve through the immutable `adapterRegistry` ([adapterRegistry.ts](../backend/src/ingestion/registry/adapterRegistry.ts)), which rejects duplicate providers, unknown providers, and invalid Zod configs before execution.

| Registered `SourceProviderType` | Adapter | Validation & Key Guardrails |
|---|---|---|
| `GREENHOUSE` | `greenhouseAdapter` | Pinned host `boards-api.greenhouse.io` (`/v1/boards/{boardSlug}/jobs`), Zod config |
| `LEVER` | `leverAdapter` | Pinned Lever API host allowlists, postings normalization |
| `ASHBY` | `ashbyAdapter` | Pinned Ashby API host allowlists |
| `SMARTRECRUITERS` | `smartRecruitersAdapter` | Pinned `api.smartrecruiters.com`, paginated company postings |
| `EURAXESS` | `euraxessRssAdapter` | Official `/job-feed` RSS XML only (`fast-xml-parser`), strict feed byte/item limits; zero detail-page scraping |
| `GITHUB_REPO` | `githubMentoringAdapter` | CNCF `cncf/mentoring` repository discovery/README parsing, strips mentor email PII |
| `CURATED_PROGRAM` | `curatedManifestAdapter` | Local version-controlled Zod-validated manifest (`DEFAULT_CURATED_PROGRAMMES_MANIFEST`) |

*(Note: `USAJOBS`, `RSS_ATOM`, and `OTHER` exist in Prisma's `SourceProviderType` enum for forward compatibility, but do not have registered default adapters in `DEFAULT_ADAPTER_REGISTRATIONS`.)*

### Shipped Source Definitions (Default Disabled) & Curated Manifest

Registration modules in the codebase do **not** indicate live enabled polling by default:

1. **Adapter implementation** (`adapterRegistry`): Defines how a provider is fetched and normalized (`7` providers above).
2. **Shipped `SourceDefinition` presets** ([cern.source.ts](../backend/src/ingestion/registry/cern.source.ts), [euraxess.source.ts](../backend/src/ingestion/registry/euraxess.source.ts), [curated.source.ts](../backend/src/ingestion/registry/curated.source.ts)): All three explicitly ship with **`enabled: false`**:
   - `sr-cern` (`SMARTRECRUITERS`) — CERN Early Career & Studentships
   - `euraxess-rss-job-feed` (`EURAXESS`) — EURAXESS Jobs & Fellowships RSS
   - `curated-programmes-v1` (`CURATED_PROGRAM`) — Points to `DEFAULT_CURATED_PROGRAMMES_MANIFEST` (`11` baseline programmes: `Outreachy`, `Google Summer of Code (GSoC)`, `Mitacs Globalink`, `DAAD RISE`, `Science Academies SRFP`, `RBI Summer Placement`, `PRS LAMP Fellowship`, `NITI Aayog Internship`, `TIFR VSRP`, `JNCASR SRFP`, `SBI Youth for India`), storing conservative `UNKNOWN` status unless concrete verified cohort open/close dates are present.
3. **Operator enablement:** Sources execute during scheduled discovery only when registered in PostgreSQL with `enabled: true`.
4. **Worker execution:** [worker.ts](../backend/src/worker.ts) runs independently of [server.ts](../backend/src/server.ts) and exits cleanly without polling unless `INGESTION_WORKER_ENABLED=true`.

### Orchestration, Worker, Concurrency & Reliability

1. **Scheduled Discovery ([ingestionScheduler.service.ts](../backend/src/services/ingestionScheduler.service.ts)):** When enabled, polls `enabled: true` sources that have never been attempted (`lastAttemptedRunAt === null`) or have elapsed `pollIntervalMinutes * 60_000`, up to `INGESTION_WORKER_BATCH_LIMIT` (`10` default, max `100`) at bounded concurrency (`3` default, max `10`), plus periodic `expirePassedDeadlines` sweeps (`15m` default).
2. **HTTP Client & Rate Limiting:** Per-host queue ([rateLimiter.ts](../backend/src/ingestion/rateLimiter.ts), default `maxConcurrent: 1`, `minDelayMs: 1000`), `15s` request timeout, `5 MB` cap, max `3` retries honoring `Retry-After` caps (`60s`) and `AbortSignal`.
3. **Cross-Process Coordination, Leases & Stale-Run Recovery:** `claimSourceExecution` acquires `pg_advisory_xact_lock` on `ingestion:source-execution:{sourceId}`, enforces at most one `RUNNING` row per source, issues a cryptographic `leaseToken`, and renews `leaseExpiresAt` (`120s` default) every `30s`. Crashed runs are fenced by `WHERE id = ... AND leaseToken = ...` (`P2025` -> `IngestionLeaseLostError`) and recovered into `FAILED` (`EXECUTION_LEASE_EXPIRED`) after expiry.
4. **Why Missing From a Source != Automatically Closed ([opportunityStatus.ts](../backend/src/utils/opportunityStatus.ts)):** Rolling feeds (such as RSS) or transient upstream errors can temporarily omit still-open postings. Failed/incomplete runs never increment missing counters; clean omissions increment `OpportunitySourceRecord.consecutiveMissingRuns` and only transition that **source record** to `MISSING` after `>= missingThreshold` (`2` default) clean runs—without auto-closing the canonical `Opportunity`.
5. **Closure vs Deadline Expiration:** Canonical `CLOSED` requires explicit closure evidence from a source/manifest, whereas `EXPIRED` requires a valid `applicationDeadline <= now`. Neither `CLOSED` nor `EXPIRED` reopens automatically without explicit reopening evidence (`explicitReopenEvidence: true`) and a non-expired deadline.
6. **Observability & Operational Controls:** `/api/v1/admin/ingestion/*` exposes source health summaries, run history, stale runs, conflict-safe retries, and crash recovery.

---

## 8. AI & NVIDIA Nemotron Architecture

1. **CV Extraction ([nemotron.service.ts](../backend/src/services/nemotron.service.ts) & [profile.service.ts](../backend/src/services/profile.service.ts)):**
   - `uploadCvMiddleware` buffers `.pdf` uploads in memory (`<= 5 MB`), checks `%PDF-` signature bytes, extracts text via `pdf-parse`, and invokes `NemotronGateway` with `CV_EXTRACTION_JSON_SCHEMA` (`120s` default total timeout) and `.strict()` Zod validation before transactional persistence + `contentDigest` sync.
2. **Shared Resilient Gateway ([nemotronGateway.ts](../backend/src/ai/nemotronGateway.ts)):**
   - Centralizes all NVIDIA NIM Chat Completions calls with `redirect: 'manual'` (`3xx` rejected), request payload cap (`128 KB`), response streaming cap (`512 KB`), `45s` matching total deadline / `25s` per-attempt timeout, max `2` transient retries (`429`, `500`/`502`/`503`/`504`, network/attempt timeouts), and non-fallback errors for auth/model/parameter/local config failures.
3. **Outbound Sanitization & Prompt-Injection Defenses:**
   - Before semantic matching, [outboundSanitizer.ts](../backend/src/matching/outboundSanitizer.ts) strips control characters, neutralizes delimiter lookalikes (`<UNTRUSTED_*>`), and scrubs emails, URLs, social `@handle`s, formatted/10+ digit phone numbers, and secret prefixes while preserving technical tokens (`C++`, `Node.js`) and years.
   - [semanticPrompt.ts](../backend/src/matching/semanticPrompt.ts) wraps opportunity and profile catalogs inside `<UNTRUSTED_OPPORTUNITY_DATA>` and `<UNTRUSTED_CANDIDATE_PROFILE_DATA>` blocks explicitly marked as untrusted data.
   - **Remaining PII limitation:** Unstructured personal names or bare custom domains lacking schemes/handles inside free-form CV text may pass regex scrubbing; structured contact fields (`fullName`, `email`, `phone`, `profileLinks`, competitive handles) are omitted entirely from semantic catalogs and digests.
4. **Why Untrusted Model Output Cannot Control Eligibility, Scores, or Evidence:**
   - Deterministic Stage A fixes `INELIGIBLE` before Nemotron is invoked.
   - Model outputs must pass `.strict()` Zod parsing and closed-world verification against the request's synthetic `P-*` / `O-*` catalogs: ungrounded or context-disallowed citations are stripped, invalid skill signals or statements are dropped, and excessive fabrication (`> 2` or `> 50%` ungrounded) rejects the response (`AI_UNGROUNDED_OUTPUT`) and reverts safely to `M4.2.2` deterministic scoring.
   - User-facing `explanation` is synthesized deterministically from verified numeric scores and checks; `evidenceCoverage` and `confidence` remain purely deterministic.

---

## 9. Matching Architecture (M4)

```mermaid
flowchart LR
  Input["Profile + Opportunity Snapshot"] --> StageA["Stage A: Deterministic Eligibility (eligibility.ts)"]
  StageA -->|INELIGIBLE| ShortCircuit["Short-circuit: Score 0, m4.2.2-deterministic-v1, Zero AI Calls"]
  StageA -->|ELIGIBLE / ELIGIBILITY_UNKNOWN| DetScore["Stage B Deterministic Baseline (scoring.ts: 45/20/25/10)"]
  DetScore --> Catalog["PII-Scrubbed Evidence Catalog + Prompt Budgets (M4.2.3.2)"]
  Catalog -->|No Semantic Evidence Eligible| DetFallback["Exact M4.2.2 Deterministic Result (Zero AI Calls)"]
  Catalog -->|Eligible Evidence| AI["NemotronGateway (M4.2.3.1) + Strict Citation Verifier"]
  AI -->|Recoverable AI Error in Resilient Mode| DetFallback
  AI -->|Verified Semantic Citations| Hybrid["Hybrid Composition (hybridEngine.ts: 35/10/15/10/20/10)"]
  ShortCircuit --> Persist["M4.3 Transactional Re-verify + Advisory-Locked Upsert"]
  DetFallback --> Persist
  Hybrid --> Persist
```

### M4.2.1 — Matching Database Foundation
- Added `ProfilePreference`, `OpportunityMatch`, and nullable `contentDigest` columns on `Profile` and `Opportunity`.
- Established transactional digest sync in `profile.service.ts` and advisory-locked `upsertOpportunityFromSource` / `expirePassedDeadlines` digest sync in `opportunity.service.ts`.

### M4.2.2 — Deterministic Eligibility & Scoring (`m4.2.2-deterministic-v1`)
- **Conservative Eligibility (`INELIGIBLE > ELIGIBILITY_UNKNOWN > ELIGIBLE`):** Only authoritative `CLOSED`, `EXPIRED`, or `applicationDeadline <= now` triggers `INELIGIBLE`. Missing/ambiguous degree requirements, graduation years, free-text `eligibilityCriteria`, or country differences produce `UNKNOWN` rather than brittle false rejections.
- **Deterministic Weights (active components normalize over `activeWeightTotal`; unavailable components carry `score: null` and zero weight penalty):**

| Component | Weight | Rule Summary |
|---|---:|---|
| Structured skill alignment | `45` | Canonical deduplicated opportunity skill matching (`1.0` demonstrated/project tech, `0.7` claimed) |
| Keyword overlap | `20` | Token-boundary lexical overlap excluding generic stop terms (`title` weight `1.25`, `description` `1.0`, saturation `5.0`) |
| Preference alignment | `25` | Soft alignment over populated categories, work modes, country codes, and normalized locations |
| Lifecycle signal | `10` | `OPEN` status (`+40`), future deadline (`+40`), diagnostic degree/year token match (`+20`) |

- **Evidence Coverage & Confidence:** `evidenceCoverage` (`0.00–1.00`) scores observed profile/opportunity/eligibility evidence without rewarding empty arrays; `confidence` (`HIGH | MEDIUM | LOW`) remains orthogonal to numeric score.

### M4.2.3.1 — Nemotron Gateway
- Implemented [nemotronGateway.ts](../backend/src/ai/nemotronGateway.ts): host rate limiting, manual redirect rejection, request/response size bounds, deadline vs attempt timeout splitting, selective retry on transient failures, and fenced JSON extraction.

### M4.2.3.2 — Semantic Evidence Pipeline
- Projects sanitized inputs into closed-world synthetic IDs (`P-*`, `O-*`) capped at **80** total entries (`<= 44` opp / `12,288` bytes, `16,384` profile bytes) and enforces **40,960 B** total HTTP request JSON and **21,000 B** prompt+schema limits (`<= 6,000` heuristic tokens), tagged with `SEMANTIC_PROMPT_VERSION = "m4.2.3-prompt-v1"`.
- Verifies two-sided citations per section (requiring valid allowlisted profile + opportunity references) and enforces duplicate-aware ungrounded rejection thresholds.

### M4.2.3.3 — Hybrid Matching Engine (`m4.2.3-hybrid-v1`)
- Combines deterministic baselines with verified semantic scores and renormalizes cleanly when either semantic component is unavailable:

| Component | Hybrid Weight |
|---|---:|
| Structured skill alignment (`M4.2.2`) | `35` |
| Keyword overlap (`M4.2.2`) | `10` |
| Preference alignment (`M4.2.2`) | `15` |
| Lifecycle signal (`M4.2.2`) | `10` |
| Semantic project/experience alignment (`M4.2.3`) | `20` |
| Semantic domain/research alignment (`M4.2.3`) | `10` |

- If neither semantic component passes catalog/verification gates, or if a recoverable AI error occurs in `'resilient'` mode (default), `evaluateHybridMatch` falls back to exact `M4.2.2` scoring (`scoringVersion: "m4.2.2-deterministic-v1"`, `modelId: null`, `promptVersion: null`) without poisoning hybrid cache keys.

### M4.3 — Matching Persistence & Authenticated API (`/api/v1/matches`)

Implemented across [match.service.ts](../backend/src/services/match.service.ts), [match.validator.ts](../backend/src/validators/match.validator.ts), [match.controller.ts](../backend/src/controllers/match.controller.ts), and [match.routes.ts](../backend/src/routes/match.routes.ts):

- **Freshness Invariant:** A persisted `OpportunityMatch` row does not store a `freshnessStatus` database column; instead, `assessMatchFreshness` evaluates freshness dynamically on read/recompute. A persisted match is `CURRENT` **only** when its stored `profileDigest` equals the freshly computed canonical `Profile` digest **and** its `opportunityDigest` equals the freshly computed canonical `Opportunity` digest (alongside unchanged scoring/prompt versions, configured model ID when set, non-passed deadline, and non-retryable AI status). A stale result is never presented as current, legacy `null` `contentDigest` columns never trigger `null === null` cache hits, and `Profile.contentDigest` / `Opportunity.contentDigest` are backfilled atomically inside write transactions.
- **Transient Fallback Visibility:** Deterministic fallbacks from transient AI failures persist with `scoringVersion: "m4.2.2-deterministic-v1"` and `aiEvaluationStatus: "FALLBACK_DETERMINISTIC"`, evaluating dynamically to `freshnessStatus: "STALE"` (`staleReasons: ["AI_FALLBACK_PENDING"]`) so they are retried on subsequent recomputations.
- **Off-Transaction Evaluation & Concurrency Safety:**
  1. Read snapshot + fast `CURRENT` cache hit exit without calling Nemotron (`force: false`).
  2. Run `evaluateHybridMatch` outside any database transaction with `AbortSignal` propagation (`ShutdownCoordinator`).
  3. Re-enter a transaction, acquire `pg_advisory_xact_lock` on `opportunity-match:{profileId}\0{opportunityId}`, re-read fresh `Profile` & `Opportunity` digests, abort with `409 MATCH_INPUT_STALE_CONFLICT` (`1` default bounded retry) if inputs changed mid-flight, and upsert `OpportunityMatch` inside a 2-attempt `P2002` recovery wrapper.
- **API Endpoints (all require cookie JWT auth; `POST` routes enforce CSRF + rate limits + strict validation rejecting client-supplied `profileId`/scores):**

| Method & Route | Purpose | Key Rules |
|---|---|---|
| `GET /api/v1/matches` | Paginated match list for authenticated user | `.strict()` query (`eligibilityStatus`, `confidence`, `freshnessStatus`, `minScore`, `category`, `workMode`, `countryCode`, `search`, `sortBy`, `page`, `limit <= 100`). Returns `404 PROFILE_NOT_FOUND` if user has no profile. |
| `GET /api/v1/matches/:opportunityId` | Fetch persisted match detail | Returns `404 PROFILE_NOT_FOUND`, `404 OPPORTUNITY_NOT_FOUND`, or `404 MATCH_NOT_FOUND` when not yet evaluated. |
| `POST /api/v1/matches/:opportunityId/recompute` | Evaluate & persist single match | `.strict()` `{ force?: boolean, aiFailureMode?: 'resilient' \| 'strict' }`; `30 req / 15m` limiter. |
| `POST /api/v1/matches/recompute` | Bounded batch recomputation (`limit <= 20`) | Scans bounded pages (`50`/page, `250` max scan), prioritizes `OPEN`/`UNKNOWN` or existing stale non-`INELIGIBLE` matches, runs `<= 3` concurrency with per-item error isolation; `10 req / 15m` limiter. |

- **Current Persistence Limitations:** `listUserMatches` with `freshnessStatus` filter scans up to `500` match rows for a profile in memory before slicing pagination; batch recompute is synchronous and bounded per request (`<= 20` items) rather than queued asynchronously.

---

## 10. Roadmap: Milestones 1–8

| Milestone | Name | Objective & Main Deliverables | Status | Dependencies |
|---|---|---|---|---|
| **M1** | CV Extraction & Profile Intelligence | PDF ingestion (`multer` + `pdf-parse`), Nemotron CV parsing, profile tables, `/api/v1/profile`, Next.js upload & editor UI | **COMPLETE** | Neon DB, NVIDIA NIM API |
| **M2** | Authentication & Ownership | User registration/login, bcrypt cost 12, `HttpOnly` JWT cookies, CSRF Origin/Referer, per-endpoint rate limits, 1:1 User–Profile isolation | **COMPLETE** | M1 |
| **M3** | Opportunity Ingestion & Reliability | 7 source adapters, immutable registry, SSRF DNS-pinning client, orchestrator, lifecycle/leases/heartbeat recovery, standalone worker (`worker.ts`), admin ops API, structured observability, shutdown coordinator, isolated Neon test suite | **COMPLETE** | M2 |
| **M4.2–M4.3** | Matching Data Model, Engine & Persistence API | Content digests, deterministic eligibility/scoring (`M4.2.2`), `NemotronGateway` (`M4.2.3.1`), semantic catalogs & verifier (`M4.2.3.2`), hybrid scoring (`M4.2.3.3`), `OpportunityMatch` persistence & `/api/v1/matches` (`M4.3`) | **COMPLETE** | M1–M3 |
| **M4.4** | Automated Matching & Background Recalculation | Persistent `MatchFanoutRequest` / `MatchRecalculationJob` queues, `MatchFallbackSuppression`, transactional reset epoch, provider budget circuit breaker, and opt-in `matchingWorker.ts` | **COMPLETE** *(Disabled at `$0`)* | `d204ea1` |
| **M4.5** | Profile Preferences, Discovery & Match UX | `PATCH /api/v1/profile/preferences`, `GET /api/v1/opportunities`, `GET /api/v1/matches/status`, SQL freshness/deadline queries, Next.js Dashboard, Explorer, Detail & Preferences views | **COMPLETE** | `9e3d2cc` |
| **M4.6** | Production Readiness & Operational Hardening | Fail-closed prod config validation, metrics, worker health probes, migration safety auditor, Next.js security headers, CI workflows, operations runbook | **COMPLETE** *(Pre-deploy)* | `2ce47e5`, `1323f63`, `39e858e` |
| **M4.7** | Staging Deployment, Same-Origin Proxy & Validation | Staging templates (`deploy/staging/`), target identity checks, CV/ingestion/model reliability hardening, Vercel same-origin `/api/*` rewrite (`M4.7.2`) | **IN PROGRESS** *(Live validation pending `M4.7.3`)* | `72fba65` through `537bb30` |
| **M6** | Notifications & Deadline Alerts *(Scope illustrative)* | Scheduled/digest notifications for high-fit matches and upcoming deadlines (email / Telegram channels) | **PROPOSED** | M4.4–M4.7 |
| **M7** | Application Tracking & User Workflow *(Scope illustrative)* | Saved opportunities, application status workflow, feedback loop for match quality | **PROPOSED** | M4.5 |
| **M8** | Production Scale, Async CV & Worker Hosting *(Scope illustrative)* | Asynchronous CV extraction jobs (`202` + poll), distributed rate limiting, always-on worker hosting, admin web UI | **PROPOSED** | M4.7–M7 |

### M4.4 — Automated Matching & Background Recalculation (`COMPLETE — d204ea1`)

M4.4 implements automated match calculation and background recalculation reacting safely to matching-relevant `Profile`, `ProfilePreference` (`M4.5`), and `Opportunity` changes (deferred/disabled via `MATCHING_WORKER_ENABLED="false"` in the initial `$0` Vercel + Render deployment). All design behavior below is implemented and verified against [schema.prisma](../backend/prisma/schema.prisma), [matchingWorker.service.ts](../backend/src/services/matchingWorker.service.ts), [matchRecalculation.service.ts](../backend/src/services/matchRecalculation.service.ts), [matchFanout.service.ts](../backend/src/services/matchFanout.service.ts), [matchSuppression.service.ts](../backend/src/services/matchSuppression.service.ts), and [providerBudgetCoordinator.ts](../backend/src/ai/providerBudgetCoordinator.ts).

**Implemented Scope Notes:**
- Dedicated `ProfilePreference` mutation API (`PATCH /api/v1/profile/preferences`) and UI (`/preferences`) were delivered in **M4.5** (`9e3d2cc`), atomically updating `Profile.contentDigest` and enqueueing `MatchFanoutRequest` (`PROFILE_PREFERENCES_UPDATED`).
- Subsequent hardening commits (`b8d764e`, `537bb30`) aligned `reconcileMatchingState` prompt/model freshness checks and eliminated runtime `model: null`/blank worker model overrides (`assertValidExplicitModelOverride`, `resolveExecutableModelId`).

#### Architecture Overview & Coordination Boundaries

- **Hybrid Trigger + Reconciler Model:** Transactionally record coalesced `MatchFanoutRequest` / `MatchRecalculationJob` work on matching-relevant `Profile` and `Opportunity` commits, backed by bounded periodic reconciliation (`J13`) so missed triggers or expired operational states converge without unbounded queue growth.
- **Dedicated Opt-In Worker (`MATCHING_WORKER_ENABLED`):** Mirrors [worker.ts](../backend/src/worker.ts) (`INGESTION_WORKER_ENABLED`) with `ShutdownCoordinator` `AbortSignal` wiring, bounded concurrency, PostgreSQL lease fencing, and strict separation from HTTP request serving.
- **Evaluation Reuse:** Reuses `evaluateHybridMatch`, `M4.2.2` eligibility/scoring, `M4.2.3.1` `NemotronGateway`, and `M4.3` pair advisory-lock conventions (`deriveAdvisoryLockPair`, `acquireTransactionAdvisoryLocks`), running external AI HTTP calls strictly **outside** open PostgreSQL transactions.
- **Clock & Lock Guardrails:** Every lease, suppression TTL, cooldown, and backoff expiration uses PostgreSQL `clock_timestamp()` (never transaction-start `now()`). All bounded DB transactions apply `SET LOCAL statement_timeout`, `SET LOCAL lock_timeout`, and consistent parent-before-child lock ordering.

#### Proposed M4.4 Outcome Enums & Reason Codes

- **`MatchRecalculationJobStatus`:** `'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED'`
- **`MatchCancellationReason`:** `'OBSOLETE_CANCELLED' | 'MANUAL_CANCELLED' | 'OPPORTUNITY_INELIGIBLE_CANCELLED'`
- **Job `outcomeCode` / `failureCode` / `cancellationReason` Taxonomy:**
  - `HYBRID_PERSISTED` (`SUCCEEDED`) — verified hybrid evaluation committed to `OpportunityMatch`.
  - `DETERMINISTIC_INELIGIBLE_PERSISTED` (`SUCCEEDED`) — deterministic Stage A `INELIGIBLE` persisted cleanly with zero AI calls when a worker completes an evaluation on a closed/expired opportunity.
  - `COMPLETED_BY_CONCURRENT_CURRENT_MATCH` (`SUCCEEDED`) — `J9` observed an already-current match for the locked snapshot (`profileDigest`, `opportunityDigest`, `matchingConfigVersion`) and preserved it untouched without writing a fallback or suppression.
  - `SKIPPED_ALREADY_CURRENT` (`SUCCEEDED`) — worker claim re-verification confirmed an existing `CURRENT` match before AI evaluation.
  - `STALE_DEFERRAL_EXHAUSTED` (`FAILED`) — **operational terminal outcome**, **not** a deterministic fallback outcome; reached when `J8` reaches `staleDeferralCount + 1 >= maxStaleDeferrals`. Emits structured warning/error log + metric (`match_recalculation_stale_deferral_exhausted_total`), **never** inserts `MatchFallbackSuppression`, writes **no** `OpportunityMatch`, and leaves the pair eligible for future reconciliation (`J13`) or manual retry once mutations settle.
  - `AI_FALLBACK_TRANSIENT_EXHAUSTED` / `AI_FALLBACK_PROVIDER_OPEN` (`FAILED` after `J9` retry exhaustion) — terminal deterministic-fallback failure tied strictly to the exact **verified snapshot digests** evaluated during that run, creating an append-only `MatchFallbackSuppression` row for those evaluated digests only.
  - `AI_FATAL_CONFIG` (`FAILED`) — non-retryable missing/invalid API key, model config, or request payload failure; opens circuit epoch cleanly.
  - `AI_BUDGET_COORDINATOR_UNAVAILABLE` (`OPERATIONAL_TRANSIENT` in `J7`, or `FAILED` on retry exhaustion without `MatchFallbackSuppression`) — budget coordinator DB failure; fails closed without calling NVIDIA or falling back to an uncoordinated in-memory limiter.
  - `PARENT_MISSING`, `LEASE_EXPIRED_RECOVERED`, `EXECUTION_ERROR`, `TRANSIENT_EXECUTION_ERROR` (`FAILED` / retryable `J7`) — operational lifecycle/worker errors.
  - `OBSOLETE_CANCELLED` (`CANCELLED`) — superseded/obsolete job cancelled before persistence (e.g., pending parent deletion, obsolete pre-reset backlog, or programmatic invalidation).
  - `MANUAL_CANCELLED` (`CANCELLED`) — explicit operator/user cancellation (`J4` on `QUEUED`, or `J11` on `RUNNING`).
  - `OPPORTUNITY_INELIGIBLE_CANCELLED` (`CANCELLED`) — policy cancellation of queued/active hybrid backlog jobs triggered directly when an `Opportunity` transitions to `CLOSED`/`EXPIRED` and bulk-cancels pending backlog work (distinct from `J6` `DETERMINISTIC_INELIGIBLE_PERSISTED` when an evaluation runs and stores `INELIGIBLE` on `OpportunityMatch`).

#### Job State Transition Matrix (`J1–J13`)

| ID | Transition | Fence, Locking & Atomic Guarantees |
|---|---|---|
| **J1** | Enqueue / Coalesce (`NONE -> QUEUED`, or update `QUEUED` / `RUNNING`) | Upserts `("profileId", "opportunityId")` against partial unique index `"MatchRecalculationJob_active_pair_key"` (`WHERE "status" IN ('QUEUED', 'RUNNING')`). Advances `targetProfileDigest` / `targetOpportunityDigest` and trigger generation atomically. |
| **J2** | Worker Claim (`QUEUED -> RUNNING`) | Inside short tx: `WITH claimed AS MATERIALIZED (SELECT j.id FROM "MatchRecalculationJob" j WHERE j."status" = 'QUEUED' AND j."availableAt" <= clock_timestamp() ORDER BY j."priority" DESC, j."availableAt" ASC LIMIT 1 FOR UPDATE OF j SKIP LOCKED)` sets `workerId`, cryptographic `leaseToken`, `leaseExpiresAt = clock_timestamp() + leaseDuration`. Reads committed `MatchSuppressionState."currentEpoch"` (`baselineEpoch`) **before** starting off-tx evaluation, and captures the exact evaluated `snapshotProfileDigest` and `snapshotOpportunityDigest`. |
| **J3** | Heartbeat & Cancel Poll (`RUNNING -> RUNNING`) | Extends `leaseExpiresAt` using 5-field fence (`id`, `status = 'RUNNING'`, `workerId`, `leaseToken`, `leaseExpiresAt > clock_timestamp()`) and returns `cancelRequested` + `cancellationReason`. If `cancelRequested = true`, worker aborts its `AbortController` and exits via `J11`. |
| **J4** | Direct Cancel (`QUEUED -> CANCELLED`) | Single atomic statement (`WHERE id = $jobId AND status = 'QUEUED'`) setting `status = 'CANCELLED'`, `cancelRequested = true`, `cancellationReason = COALESCE("cancellationReason", $reason)`, `finishedAt = clock_timestamp()`, releasing `"MatchRecalculationJob_active_pair_key"` immediately. Preserves any first accepted `cancellationReason` and never overwrites `'RUNNING'` or terminal `'SUCCEEDED'`/`'FAILED'`. |
| **J5** | Shutdown Release (`RUNNING -> QUEUED`) | On `ShutdownAbortedError` prior to match commit: 5-field + `clock_timestamp()` + `cancelRequested = false` fence clears lease fields and restores `QUEUED` immediately (`availableAt = clock_timestamp()`) without advancing `target*Digest` beyond existing values (`CASE` preserves newer mutations); if `cancelRequested = true`, routes to `J11`. |
| **J6** | Hybrid / Authoritative-Ineligible Persist (`RUNNING -> SUCCEEDED`) | Lock order: `pg_advisory_xact_lock(pairHash)` -> `Profile FOR NO KEY UPDATE` -> `Opportunity FOR NO KEY UPDATE` -> `MatchRecalculationJob FOR UPDATE` (verify 5-field + `clock_timestamp()` fence). If `cancelRequested = true` or `status = 'CANCELLED'`, abort match write and commit `J11` (`CANCELLED`). Otherwise verify committed digests equal evaluated snapshot digests (mismatch rolls back tx1 -> routes to `J8`), lock `OpportunityMatch FOR UPDATE` and upsert, then mark job `SUCCEEDED` (`HYBRID_PERSISTED` / `DETERMINISTIC_INELIGIBLE_PERSISTED`) in the same commit. |
| **J7** | Operational / Retryable Requeue (`RUNNING -> QUEUED` or `FAILED`) | Strictly governed by failure category (never increments `staleDeferralCount`). **Category A (`OPERATIONAL_TRANSIENT`, `DB_TRANSIENT_CONFLICT`, `TX_LOCK_TIMEOUT`, `AI_BUDGET_COORDINATOR_UNAVAILABLE`, `UNEXPECTED_WORKER_ERROR`):** locks only `MatchRecalculationJob FOR UPDATE` (5-field + `clock_timestamp()` fence), leaves `targetProfileDigest` & `targetOpportunityDigest` untouched (preserving any concurrent `J1` mutation), and increments `attemptCount`. **Category B (`PROVIDER_CIRCUIT_OPEN` / pre-fallback deferral when parent digests are explicitly re-checked):** follows global lock order (**`Profile FOR SHARE` -> `Opportunity FOR SHARE`** -> `MatchRecalculationJob FOR UPDATE`), computes committed digests from those stabilized parent rows, and applies the unified two-branch `CASE` against `$snapshot*Digest`. (`FOR SHARE` is required rather than `FOR KEY SHARE` because `contentDigest` is a non-key column and ordinary updates hold `FOR NO KEY UPDATE`, which does not conflict with `FOR KEY SHARE`.) **Category C (`PARENT_MISSING`, `INVALID_JOB_STATE`, `RETRY_BUDGET_EXHAUSTED`):** marks terminal `FAILED` cleanly without changing `target*Digest` or creating `MatchFallbackSuppression`. If `cancelRequested = true`, routes to `J11`. |
| **J8** | Stale-Snapshot Deferral & Exhaustion (`RUNNING -> QUEUED` or `FAILED`) | Two-transaction boundary: `tx1` detects committed vs snapshot digest mismatch (under `FOR NO KEY UPDATE` parent locks) and rolls back any match write; `tx2` follows global lock order (**`Profile FOR SHARE` -> `Opportunity FOR SHARE`** -> `MatchRecalculationJob FOR UPDATE` under 5-field + `clock_timestamp()` fence, `cancelRequested = false` else `J11`), reads committed fresh digests from the `FOR SHARE`-stabilized parents (blocking concurrent `FOR NO KEY UPDATE` parent digest updates until commit while remaining shareable across readers), executes two-branch `CASE` advancement (`WHEN target IS NULL OR target = $snapshot THEN $fresh ELSE target END` for both profile and opportunity), and increments `staleDeferralCount`. If `< maxStaleDeferrals`, transitions to `QUEUED` (`failureCode = NULL`). If `>= maxStaleDeferrals`, transitions to operational terminal `FAILED` (`failureCode = 'STALE_DEFERRAL_EXHAUSTED'`), clears lease fields, writes **no** `MatchFallbackSuppression` row, writes **no** `OpportunityMatch`, and emits operational metric/alert so future reconciliation or manual retry can pick up the settled pair. |
| **J9** | Atomic Fallback Persist + Requeue / Suppression (`RUNNING -> QUEUED`, `FAILED`, or `SUCCEEDED`) | Executes inside **one single fenced transaction**: (1) `pg_advisory_xact_lock(pairHash)`; (2) lock `Profile FOR NO KEY UPDATE` & `Opportunity FOR NO KEY UPDATE`; (3) re-verify committed digests equal evaluated snapshot digests (if stale, abort `J9` cleanly and route to `J8`); (4) lock `MatchRecalculationJob FOR UPDATE` (5-field + `clock_timestamp()`; if `cancelRequested = true`, write zero match/suppression and transition via `J11`); (5) lock `OpportunityMatch FOR UPDATE` and enforce the exact non-overwrite invariant (if concurrent current match exists, preserve it and transition job to `SUCCEEDED` `COMPLETED_BY_CONCURRENT_CURRENT_MATCH`); (6) otherwise persist fallback `OpportunityMatch`, and either requeue (`QUEUED`, backoff `availableAt`) or transition `FAILED` + acquire `MatchSuppressionState FOR SHARE` + insert `MatchFallbackSuppression` strictly for the **evaluated snapshot digests**. |
| **J10** | Expired Lease Recovery (`RUNNING -> QUEUED`, `FAILED`, or `CANCELLED`) | Reclaimer selects `status = 'RUNNING' AND leaseExpiresAt <= clock_timestamp() FOR UPDATE SKIP LOCKED`, checks `cancelRequested` (routes to `CANCELLED` preserving `cancellationReason` if true) / remaining attempts, and recovers cleanly (`QUEUED` or `FAILED` `'LEASE_EXPIRED_RECOVERED'`). |
| **J11** | Cooperative Cancellation & Commit-Race Fence (`RUNNING` `cancelRequested = true -> CANCELLED`) | `UPDATE ... SET cancelRequested = true, cancellationReason = COALESCE(cancellationReason, $reason)` locks the job row when `status = 'RUNNING'`. Any persistence (`J6`/`J9`) locks `MatchRecalculationJob FOR UPDATE` *before* writing `OpportunityMatch`: if cancellation won the lock, zero match writes commit and the job transitions to `CANCELLED`; if `J6` committed `SUCCEEDED` first, late cancellation updates `0` rows (`JOB_ALREADY_TERMINATED`) and never marks a committed match as cancelled. |
| **J12** | Global-Ordered Fan-Out Chunk Expansion (`MatchFanoutRequest -> J1`) | Pre-reads chunk candidate IDs cleanly, then locks **in one global order regardless of target type**: **`Profile` (`ORDER BY id ASC FOR NO KEY UPDATE`) -> `Opportunity` (`ORDER BY id ASC FOR NO KEY UPDATE`) -> `MatchFanoutRequest FOR UPDATE`** -> verifies lease & `generation` -> upserts `MatchRecalculationJob` (`ORDER BY profileId ASC, opportunityId ASC`) + advances `cursorId` atomically. Bounded retry on `40P01`/`40001`/`lock_timeout`. |
| **J13** | Bounded Periodic Reconciler (`Scan -> J1`) | Enqueues missing/stale pairs excluding: (a) pairs with active `QUEUED`/`RUNNING` job (`NOT EXISTS` backed by `"MatchRecalculationJob_active_pair_key"`), (b) `CURRENT` `OpportunityMatch` pairs (including non-AI deterministic `NO_SEMANTIC_COMPONENTS_AVAILABLE` where digests/versions match), and (c) pairs matched by an active un-reset `MatchFallbackSuppression`. **Explicitly includes** pairs whose prior job ended in `STALE_DEFERRAL_EXHAUSTED` (unless already superseded by a `CURRENT` match or active job). |

#### `J12` Global Parent-Lock Order, Disappearance Handling & Retry Policy

Locking `Profile -> Opportunity` for profile-targeted fan-out while locking `Opportunity -> Profile` for opportunity-targeted fan-out introduces direct cross-table lock inversion. Locking `MatchFanoutRequest` before parents also inverts against PostgreSQL parent deletions (`DELETE FROM Profile/Opportunity` locks the parent first, then cascades onto `MatchFanoutRequest`). M4.4 eliminates both inversions with **one universal global lock order**, independent of whether `MatchFanoutRequest` is profile-targeted or opportunity-targeted:

1. **Universal Global Lock Hierarchy (every chunk & pair writer):**
   - Optional Pair Advisory Lock (pair persistence `J6`/`J9`/`M4.3` only; `J12` does not acquire `opportunity-match:*` advisory locks): `pg_advisory_xact_lock('opportunity-match:' + profileId + '\0' + opportunityId)`.
   - Tier 1: **`Profile` rows** locked in ascending **`"id" ASC`** order (`FOR NO KEY UPDATE` when coordinating/writing in `J6`/`J9`/`J12`/`M4.3`; **`FOR SHARE`** in `J7` Category B and `J8` `tx2` where non-key `contentDigest` columns are read and must remain stable through commit—note `FOR KEY SHARE` is reserved strictly for FK-existence-only checks that do not stabilize non-key columns, because PostgreSQL `FOR NO KEY UPDATE` updates do not conflict with `FOR KEY SHARE`).
   - Tier 2: **`Opportunity` rows** locked in ascending **`"id" ASC`** order (`FOR NO KEY UPDATE` in `J6`/`J9`/`J12`/`M4.3`; **`FOR SHARE`** in `J7` Category B and `J8` `tx2`).
   - *(Parent mutation compatibility: existing [profile.service.ts](../backend/src/services/profile.service.ts) and [opportunity.service.ts](../backend/src/services/opportunity.service.ts) `UPDATE` mutations acquire PostgreSQL `FOR NO KEY UPDATE` on `Profile`/`Opportunity`, which conflicts with both `FOR SHARE` and `FOR NO KEY UPDATE`—serializing digest mutations cleanly against digest readers and writers without modifying `M4.3` parent services' lock order.)*
   - Tier 3: **`MatchFanoutRequest` row** (`FOR UPDATE`).
   - Tier 4: **`MatchRecalculationJob` rows** (upserted in canonical `("profileId" ASC, "opportunityId" ASC)` order).
   - Tier 5: **`OpportunityMatch` row** (`FOR UPDATE`, single pair only inside `J6`/`J9`/`M4.3`).
   - Tier 6: **`MatchSuppressionState`** (`FOR UPDATE` reset / `FOR SHARE` `J9` insert) -> reset/suppression tables.

2. **Chunk Pre-Read & Parent Lock Execution (`J12`):**
   - **Pre-transaction snapshot read (no row locks held):** Read `MatchFanoutRequest` header (`id`, `targetType`, `profileId`, `opportunityId`, `generation`, `cursorId`, `leaseToken`, `workerId`) and query sorted chunk IDs from the target table (`WHERE id > $cursorId ORDER BY id ASC LIMIT $chunkSize`), recording `chunkMaxId = max(candidateIds)` (if non-empty).
   - **Chunk Transaction (`SET LOCAL lock_timeout`, `SET LOCAL statement_timeout`):**
     - **If profile-targeted (`profileId` -> `candidateOppIds`):**
       Lock `Profile(profileId)` (`FOR NO KEY UPDATE`) **->** lock `Opportunity WHERE id = ANY($candidateOppIds) ORDER BY id ASC FOR NO KEY UPDATE` **->** lock `MatchFanoutRequest(fanoutId) FOR UPDATE`.
     - **If opportunity-targeted (`opportunityId` -> `candidateProfileIds`):**
       Lock `Profile WHERE id = ANY($candidateProfileIds) ORDER BY id ASC FOR NO KEY UPDATE` **->** lock `Opportunity(opportunityId)` (`FOR NO KEY UPDATE`) **->** lock `MatchFanoutRequest(fanoutId) FOR UPDATE`.

3. **Disappearing Parents, Generation/Lease Verification & Atomic Cursor Commit:**
   - **Anchor parent deleted before Tier 1/2:** `FOR NO KEY UPDATE` on the anchor `profileId` or `opportunityId` returns `0` rows (and `ON DELETE CASCADE` deletes `MatchFanoutRequest`). Roll back cleanly and exit with zero jobs written (`FANOUT_PARENT_DELETED`).
   - **Subset of chunk targets deleted before Tier 1/2:** Only IDs returned by the locked `FOR NO KEY UPDATE` query (`survivingTargetIds`) participate in job expansion (preventing FK errors), while `cursorId` still advances to `chunkMaxId` (out-of-order concurrent inserts with lower CUID/IDs receive their own entity fan-out / `J13` reconciliation).
   - **When generation and lease ownership are verified:** Verified **after** acquiring `MatchFanoutRequest FOR UPDATE` (`WHERE id = $fanoutId AND status = 'PROCESSING' AND workerId = $workerId AND leaseToken = $leaseToken AND leaseExpiresAt > clock_timestamp() AND generation = $expectedGeneration`).
     - Lease mismatch -> roll back transaction (`FANOUT_LEASE_LOST`).
     - Generation mismatch -> roll back chunk completely (`GENERATION_SUPERSEDED`), emitting zero stale-generation jobs and leaving `cursorId = NULL` / untouched for the next claim of the newer generation.
   - **Atomic expansion & cursor advance:** Filter out pairs with matching `CURRENT` `OpportunityMatch` or active un-reset `MatchFallbackSuppression`, execute batched `INSERT INTO "MatchRecalculationJob" ... ON CONFLICT ... DO UPDATE` ordered by `("profileId" ASC, "opportunityId" ASC)`, and atomically `UPDATE "MatchFanoutRequest" SET "cursorId" = $chunkMaxId, "status" = CASE WHEN $hasMore THEN 'PENDING' ELSE 'COMPLETED' END` in the same commit.

4. **Lock-Order Analysis, `40P01` / `40001` Bounded Retries & Exhaustion:**
   - Locking `Profile` (`id ASC`) always before `Opportunity` (`id ASC`) always before `MatchFanoutRequest` prevents profile- vs opportunity-targeted inversion as well as `Profile/Opportunity DELETE -> CASCADE MatchFanoutRequest` inversion. However, because PostgreSQL concurrent index/unique-index splits, `DELETE FROM "Opportunity"` cascading into `MatchRecalculationJob`, `READ COMMITTED` snapshot interactions, or `lock_timeout` limits can still trigger **`40P01` (`deadlock_detected`)**, **`40001` (`serialization_failure`)**, or `55P03`, M4.4 does **not** claim runtime deadlock immunity:
   - The chunk executor runs a **bounded retry loop** (`maxChunkTxRetries = 3`, jittered exponential backoff) on `40P01` / `40001` / `55P03`.
   - **On retry exhaustion:** Roll back cleanly, emit structured warning + metric (`match_fanout_retry_exhausted_total`), run a short fenced lease-release update (`MatchFanoutRequest` `PROCESSING -> PENDING` with incremented `retryCount` & backoff `availableAt`, or terminal `FAILED` if `retryCount >= maxFanoutRetries`), leaving unexpanded pairs covered safely by `J13` reconciliation.

#### `J7` Failure Categories & `target*Digest` Advancement Rules

Generic operational errors must never silently modify `targetProfileDigest`/`targetOpportunityDigest` or count toward `STALE_DEFERRAL_EXHAUSTED`.

| `J7` Failure Category | Example Codes | Reads Fresh Parent Digests? | Advances `target*Digest`? | Increments `staleDeferralCount`? |
|---|---|---|---|---|
| **A. Non-AI Operational Errors** | `DB_TRANSIENT_CONFLICT`, `TX_LOCK_TIMEOUT`, `AI_BUDGET_COORDINATOR_UNAVAILABLE`, `TRANSIENT_EXECUTION_ERROR`, `UNEXPECTED_WORKER_ERROR` | **No** | **No** — preserves existing `j."target*Digest"` unchanged so concurrent `J1` writes are never lost | **No** (`attemptCount` only) |
| **B. Retryable Provider/Pre-Fallback Deferral (Explicit Re-check)** | `PROVIDER_CIRCUIT_OPEN`, `AI_TRANSIENT_PRE_PERSIST` | **Yes** — inside the `J7` tx under `Profile FOR SHARE` -> `Opportunity FOR SHARE` -> `MatchRecalculationJob FOR UPDATE` | **Yes (via unified `CASE`)** — advances `NULL` or `$snapshot*Digest` to tx-locked `$fresh*Digest`, preserving newer `J1` values | **No** (`attemptCount` only) |
| **C. Terminal Operational Failures** | `PARENT_MISSING`, `INVALID_JOB_STATE`, `RETRY_BUDGET_EXHAUSTED`, `LEASE_EXPIRED_RECOVERED` | **No** | **No** | **No** (transitions `FAILED`) |

#### Stale-Deferral `target*Digest` Advancement (`J8` `tx2` SQL)

In `J8`, `tx1` detects snapshot vs committed digest mismatch under parent locks (`Profile FOR NO KEY UPDATE`, `Opportunity FOR NO KEY UPDATE`) and rolls back any match write. `tx2` follows the global lock order (**`Profile FOR SHARE` -> `Opportunity FOR SHARE`** -> `MatchRecalculationJob FOR UPDATE` with `5-field + clock_timestamp() + cancelRequested = false`), obtains committed `$freshProfileDigest` & `$freshOpportunityDigest` from those stabilized parents (preventing concurrent `FOR NO KEY UPDATE` updates to `contentDigest` until `tx2` commits), and applies the two-branch `CASE` using the original `J2`-captured `$snapshot*Digest`:

```sql
UPDATE "MatchRecalculationJob" j
SET
  "targetProfileDigest" = CASE
    WHEN j."targetProfileDigest" IS NULL
      OR j."targetProfileDigest" = $snapshotProfileDigest
    THEN $freshProfileDigest
    ELSE j."targetProfileDigest"
  END,
  "targetOpportunityDigest" = CASE
    WHEN j."targetOpportunityDigest" IS NULL
      OR j."targetOpportunityDigest" = $snapshotOpportunityDigest
    THEN $freshOpportunityDigest
    ELSE j."targetOpportunityDigest"
  END,
  "staleDeferralCount" = j."staleDeferralCount" + 1,
  "status" = CASE
    WHEN j."staleDeferralCount" + 1 >= $maxStaleDeferrals THEN 'FAILED'::"MatchRecalculationJobStatus"
    ELSE 'QUEUED'::"MatchRecalculationJobStatus"
  END,
  "failureCode" = CASE
    WHEN j."staleDeferralCount" + 1 >= $maxStaleDeferrals THEN 'STALE_DEFERRAL_EXHAUSTED'
    ELSE NULL
  END,
  "availableAt" = CASE
    WHEN j."staleDeferralCount" + 1 >= $maxStaleDeferrals THEN j."availableAt"
    ELSE clock_timestamp() + ($deferralDelayMs * interval '1 millisecond')
  END,
  "leaseToken" = NULL,
  "workerId" = NULL,
  "leaseExpiresAt" = NULL,
  "finishedAt" = CASE
    WHEN j."staleDeferralCount" + 1 >= $maxStaleDeferrals THEN clock_timestamp()
    ELSE NULL
  END,
  "updatedAt" = clock_timestamp()
WHERE j."id" = $jobId
  AND j."status" = 'RUNNING'
  AND j."workerId" = $workerId
  AND j."leaseToken" = $leaseToken
  AND j."leaseExpiresAt" > clock_timestamp()
  AND j."cancelRequested" = false
RETURNING j."status", j."staleDeferralCount", j."targetProfileDigest", j."targetOpportunityDigest";
```

*(If `cancelRequested = true` is observed on the locked job row in `tx2`, route cleanly to `J11` `CANCELLED` without overwriting `cancellationReason`.)*

#### `J11` Cancellation Reasons & Persistence Commit-Race Semantics

- **Reason Assignment & Preservation (First Accepted Reason Wins):**
  - `J4` (direct `QUEUED` cancel): `WHERE "id" = $jobId AND "status" = 'QUEUED'` atomically sets `"status" = 'CANCELLED'`, `"cancelRequested" = true`, `"cancellationReason" = COALESCE("cancellationReason", $reason::"MatchCancellationReason")`, `"finishedAt" = clock_timestamp()`.
  - Active `RUNNING` cancellation signal: executes atomic `UPDATE "MatchRecalculationJob" SET "cancelRequested" = true, "cancellationReason" = CASE WHEN "cancelRequested" = false THEN $reason::"MatchCancellationReason" ELSE COALESCE("cancellationReason", $reason::"MatchCancellationReason") END, "updatedAt" = clock_timestamp() WHERE "id" = $jobId AND "status" = 'RUNNING'`.
  - **First-writer preservation:** Once any cancellation request sets `cancelRequested = true` and records `cancellationReason`, subsequent `QUEUED`, `RUNNING`, `J10`, or `J11` transitions **must preserve that first accepted reason** (`COALESCE("cancellationReason", ...)`) and must never overwrite it with a later reason.
- **ACID Commit-Race Resolution Between Cancellation and `J6`/`J9` Persistence:**
  Both the cancellation request and `J6`/`J9` persistence serialize directly on **`MatchRecalculationJob FOR UPDATE`** within PostgreSQL:
  - **Cancellation wins `MatchRecalculationJob FOR UPDATE` first:** `J6`/`J9` acquires `MatchRecalculationJob FOR UPDATE` *before* touching `OpportunityMatch` or `MatchFallbackSuppression`. Upon seeing `cancelRequested = true` (or `status = 'CANCELLED'`), `J6`/`J9` aborts any `OpportunityMatch` / suppression write, updates the job (`status = 'CANCELLED'`, clears lease fields, preserves `cancellationReason`, sets `finishedAt`), and commits. **Zero match write can commit.**
  - **`J6` wins `MatchRecalculationJob FOR UPDATE` first (`cancelRequested = false`, valid 5-field lease):** The cancellation `UPDATE` waits on the job row lock until `J6` commits both `OpportunityMatch` and `MatchRecalculationJob.status = 'SUCCEEDED'`. Once unlocked, cancellation's `WHERE "status" IN ('QUEUED', 'RUNNING')` matches **`0` rows** (`JOB_ALREADY_TERMINATED`), leaving the job `SUCCEEDED`. **No job can ever be reported as cancelled after its match write committed.**
  - **Reconciler-canceled vs Stage-A persisted `INELIGIBLE`:** When an opportunity closes/expires and the operator/lifecycle trigger cancels queued/running background work directly, it records `OPPORTUNITY_INELIGIBLE_CANCELLED`; when a job instead runs Stage A and writes `eligibilityStatus = 'INELIGIBLE'` onto `OpportunityMatch`, `J6` records `DETERMINISTIC_INELIGIBLE_PERSISTED`.

#### Atomic `J9` Non-Overwrite Invariant & M4.3 Writer Serialization Evidence

- **Actual M4.3 Source Audit ([match.service.ts](../backend/src/services/match.service.ts)):**
  - Direct repository search confirmed `persistEvaluatedMatchTransaction` (`match.service.ts:596–721`) is currently the **only** `OpportunityMatch` writer (`recomputeUserMatchForOpportunity` line `964` and `recomputeDueMatchesForUser` line `1223` both invoke it).
  - **Verified advisory lock in M4.3:** `persistEvaluatedMatchTransaction` (`lines 607–614`) acquires `pg_advisory_xact_lock` on `deriveAdvisoryLockPair('opportunity-match:' + input.profileId + '\0' + input.opportunityId)`.
  - **Verified M4.3 gaps requiring compatibility fixes in M4.4:**
    1. Lines `616–624` and `686–690` perform plain `findUnique` reads without `FOR NO KEY UPDATE` (parents) or `FOR UPDATE` (`OpportunityMatch`).
    2. Lines `697–700` blindly execute `tx.opportunityMatch.update` whenever `freshProfileDigest === expectedProfileDigest && freshOpportunityDigest === expectedOpportunityDigest`—**without** guarding against a `FALLBACK_DETERMINISTIC` evaluation overwriting an existing `CURRENT` hybrid match (`EVALUATED` / `HYBRID_SCORING_VERSION`) committed concurrently by another M4.3 call or M4.4 `J6` worker!
    3. M4.3 does not yet persist top-level `matchingConfigVersion` or indexed `aiEvaluationStatus` columns (currently only inside `verifiedEvidence` JSON).
- **Required M4.4 Unified Serialization & Non-Overwrite Contract (`M4.3`, `J6`, `J9`):**
  - Every `OpportunityMatch` writer (`persistEvaluatedMatchTransaction` in M4.3, `J6`, and `J9`) must acquire the exact sequence: **`pg_advisory_xact_lock('opportunity-match:' + profileId + '\0' + opportunityId)` -> `Profile FOR NO KEY UPDATE` -> `Opportunity FOR NO KEY UPDATE` -> (`MatchRecalculationJob FOR UPDATE` in `J6`/`J9`) -> `OpportunityMatch FOR UPDATE`**.
  - **Invariant:** Whenever an incoming evaluation is deterministic fallback (`FALLBACK_DETERMINISTIC`, in either `J9` or `persistEvaluatedMatchTransaction`—even if `force: true` hit an AI failure), it must **never** overwrite an existing `OpportunityMatch` matching locked inputs where:
    1. `existing."profileDigest" = $freshProfileDigest`, AND
    2. `existing."opportunityDigest" = $freshOpportunityDigest`, AND
    3. `existing."matchingConfigVersion" = $matchingConfigVersion`, AND
    4. Either (`existing."scoringVersion" = $HYBRID_SCORING_VERSION` AND `existing."aiEvaluationStatus" = 'EVALUATED'`) OR (`existing."eligibilityStatus" = 'INELIGIBLE'` AND `existing."scoringVersion" = $DETERMINISTIC_SCORING_VERSION`), AND
    5. (`existing."eligibilityStatus" = 'INELIGIBLE'` OR `freshOpportunity."applicationDeadline" IS NULL` OR `freshOpportunity."applicationDeadline" > clock_timestamp()`).
  - **Precedence & Role of `computedAt`:** `computedAt` is purely observational metadata—**never** compare `computedAt` across processes to resolve concurrent overwrites. Under shared pair advisory + row locks, the first committed current hybrid/ineligible write always wins over any concurrent or slower fallback write (`J9` completes as `SUCCEEDED` `COMPLETED_BY_CONCURRENT_CURRENT_MATCH` with zero suppression; updated `persistEvaluatedMatchTransaction` preserves and returns `existing` unchanged).
  - **Reconciler Invariant During `AI_FALLBACK_PENDING`:** When `J9` persists a retryable fallback (`FALLBACK_DETERMINISTIC`) and requeues (`QUEUED`), `OpportunityMatch` reads `STALE` (`AI_FALLBACK_PENDING`) while `J13` excludes the pair via `NOT EXISTS` active `QUEUED`/`RUNNING` job backed by `"MatchRecalculationJob_active_pair_key"`.

#### Transactional Suppression Reset Coordination (`MatchSuppressionState`)

Non-transactional `nextval()` sequences cannot order transaction commits across concurrent sessions. M4.4 replaces sequence counters with a singleton coordination row `MatchSuppressionState(key = 'default', currentEpoch BigInt @default(0), updatedAt DateTime)` seeded in migration SQL:

- **Worker Baseline Capture:** Outside long locks (at `J2` claim, immediately prior to off-tx evaluation), read `SELECT "currentEpoch" FROM "MatchSuppressionState" WHERE "key" = 'default'` into `baselineEpoch`.
- **Operator Reset Transaction (`GLOBAL | PAIR | CONFIG`):** Acquires locks strictly on **`MatchSuppressionState FOR UPDATE` -> `MatchSuppressionResetEvent INSERT`** (touching zero parent, job, or match rows):
  ```sql
  UPDATE "MatchSuppressionState"
  SET "currentEpoch" = "currentEpoch" + 1,
      "updatedAt" = clock_timestamp()
  WHERE "key" = 'default'
  RETURNING "currentEpoch";
  ```
- **Worker Suppression Insert (`J9` Terminal `FAILED` only, never `J8`):** Already holds global parent locks from `J9` Step 2 (**`Profile FOR NO KEY UPDATE` -> `Opportunity FOR NO KEY UPDATE` -> `MatchRecalculationJob FOR UPDATE` -> `OpportunityMatch FOR UPDATE` -> `MatchSuppressionState FOR SHARE` -> `MatchFallbackSuppression INSERT`**) and records `baselineEpoch` and `observedCommitEpoch`:
  - Reset before insert (`FOR UPDATE` -> `FOR SHARE`) leaves `r.epoch > s.baselineEpoch`.
  - Insert before reset (`FOR SHARE` -> `FOR UPDATE`) still leaves `r.epoch > s.baselineEpoch`.
  - Multiple failing workers hold `FOR SHARE` concurrently without blocking each other.

##### Append-Only Reset Audit Semantics (`MatchSuppressionResetEvent`)

- **Strict Append-Only History with `ON DELETE SET NULL`:** `MatchSuppressionResetEvent` rows are never deleted or modified on `Profile`/`Opportunity` deletion. Nullable FKs `profileId String?` and `opportunityId String?` use **`ON DELETE SET NULL`**, paired with immutable snapshot identifiers populated at insertion time:
  - `targetProfileIdSnapshot String?`
  - `targetOpportunityIdSnapshot String?`
  - `matchingConfigVersion String?`
  - `epoch BigInt @unique`
  - `reason String`, `triggeredByUserId String?`, `triggeredByEmailSnapshot String?`, `createdAt DateTime @default(now())`
- **Audit Traceability After Parent Deletion:** When one or both referenced parents are deleted, PostgreSQL sets `profileId` / `opportunityId` to `NULL` via `ON DELETE SET NULL` while `targetProfileIdSnapshot` and `targetOpportunityIdSnapshot` preserve forensic identity of the targeted `PAIR` reset.
- **Constraints & Append-Only Enforcement:**
  - `CHECK` constraint enforces scope invariants while allowing `ON DELETE SET NULL` after insert:
    - `GLOBAL`: `profileId IS NULL AND opportunityId IS NULL AND targetProfileIdSnapshot IS NULL AND targetOpportunityIdSnapshot IS NULL AND matchingConfigVersion IS NULL`
    - `CONFIG`: `matchingConfigVersion IS NOT NULL AND profileId IS NULL AND opportunityId IS NULL AND targetProfileIdSnapshot IS NULL AND targetOpportunityIdSnapshot IS NULL`
    - `PAIR`: `targetProfileIdSnapshot IS NOT NULL AND targetOpportunityIdSnapshot IS NOT NULL AND (profileId IS NULL OR profileId = targetProfileIdSnapshot) AND (opportunityId IS NULL OR opportunityId = targetOpportunityIdSnapshot)`
  - A `BEFORE INSERT` trigger guarantees `PAIR` rows start with non-null `profileId = targetProfileIdSnapshot` and `opportunityId = targetOpportunityIdSnapshot`. Application services never issue `UPDATE` or `DELETE` against `MatchSuppressionResetEvent` (and DB privileges revoke `DELETE` and non-FK updates so referential `ON DELETE SET NULL` on `profileId`/`opportunityId` functions cleanly).
- **Suppression Query When Parents Are Deleted:** `MatchFallbackSuppression` retains `ON DELETE CASCADE` on `profileId` and `opportunityId`. Deleted parents automatically cascade-delete their `MatchFallbackSuppression` rows and fall out of reconciler candidacy, while detached historical `MatchSuppressionResetEvent` rows (`profileId IS NULL` or `opportunityId IS NULL`) remain safely in the audit log (`r."profileId" = s."profileId" AND r."opportunityId" = s."opportunityId"` evaluates to `FALSE` on `NULL`).

##### `CONFIG`, `PAIR`, and `GLOBAL` Reset Scope Semantics

- **Active Suppression Lookup:** An active suppression blocks background evaluation iff **all** match: `s.profileDigest = $curP`, `s.opportunityDigest = $curO`, `s.matchingConfigVersion = $curCfg`, `s.suppressUntil > clock_timestamp()`, and `NOT EXISTS` a `MatchSuppressionResetEvent r` with `r.epoch > s.baselineEpoch` matching `GLOBAL`, or (`CONFIG` with `r.matchingConfigVersion = s.matchingConfigVersion`), or (`PAIR` with `r.profileId = s.profileId AND r.opportunityId = s.opportunityId AND (r.matchingConfigVersion IS NULL OR r.matchingConfigVersion = s.matchingConfigVersion)`).
- **`CONFIG` Isolation:** Resetting `matchingConfigVersion = 'cfgA'` invalidates only suppressions with `matchingConfigVersion = 'cfgA'` captured prior to the reset (`baselineEpoch < r.epoch`); suppressions for other configs (`'cfgB'`) and any post-reset `'cfgA'` jobs (`baselineEpoch >= r.epoch`) remain unaffected. Natural digest changes, config version bumps, or `suppressUntil <= clock_timestamp()` supersede old suppressions cleanly without requiring a reset.

#### Provider Budget Reservation, Circuit & Coordinator Failure Rules (`AiProviderBudgetState` / `AiProviderRequestLease`)

- **Strict Coordinator Transaction Lock Order (Identical Across `reserveRequest` and `recordOutcome`):**
  Every provider budget transaction acquires locks in one fixed order inside a single bounded ACID transaction (`SET LOCAL lock_timeout`, `SET LOCAL statement_timeout`):
  1. **First:** Lock **`"AiProviderBudgetState"`** row (`WHERE "providerKey" = $providerKey FOR UPDATE`).
  2. **Second:** Lock/mutate/delete/insert relevant **`"AiProviderRequestLease"`** rows only *after* `"AiProviderBudgetState"` is locked.
  3. **Atomic Commit:** State transition (`OPEN -> HALF_OPEN`, `HALF_OPEN` probe replacement, `CLOSED -> OPEN`, `HALF_OPEN -> CLOSED`), `circuitEpoch` increment (`+ 1`), epoch capture onto the lease row, and lease row insert/delete commit together atomically in that single transaction. Never lock or mutate `"AiProviderRequestLease"` before `"AiProviderBudgetState FOR UPDATE"`.

- **Reservation Quota & Priority Model (`reserveRequest`):**
  - Lock `"AiProviderBudgetState" WHERE "providerKey" = $providerKey FOR UPDATE` first, then purge expired leases (`expiresAt <= clock_timestamp()`) when counting active concurrency.
  - **`CLOSED`:** Permits normal reservations subject to global RPM/TPM/concurrency limits (`maxConcurrent`). `'INTERACTIVE'` receives an explicitly reserved headroom slice (`interactiveReservedSlice`, e.g., `'BACKGROUND'` capped at `globalLimit - interactiveReservedSlice`), while `'INTERACTIVE'` itself remains strictly bounded by `globalLimit`, RPM/TPM budgets, and circuit state (`OPEN`/`HALF_OPEN` never bypassed). Newly inserted leases capture `state.circuitEpoch` (unchanged for `CLOSED`).
  - **`OPEN`:** Rejects **all** ordinary `'BACKGROUND'` and `'INTERACTIVE'` reservations while `clock_timestamp() < state.openUntil` (`PROVIDER_CIRCUIT_OPEN`). Once `clock_timestamp() >= state.openUntil`, atomically executes `OPEN -> HALF_OPEN` and increments `circuitEpoch = circuitEpoch + 1` **before** capturing that post-increment epoch onto the single new probe `AiProviderRequestLease` (`halfOpenProbeInFlight = true`, `halfOpenProbeLeaseId = lease.id`).
  - **`HALF_OPEN`:** Permits **at most one valid probe**. Rejects all concurrent `'BACKGROUND'` and `'INTERACTIVE'` requests (`HALF_OPEN_PROBE_IN_FLIGHT`) whenever `halfOpenProbeInFlight = true` and lease `halfOpenProbeLeaseId` exists with `expiresAt > clock_timestamp()`. If `!halfOpenProbeInFlight` (after `ShutdownAbortedError`) OR the active probe lease expired (`expiresAt <= clock_timestamp()`), deletes the expired probe lease, increments `circuitEpoch = circuitEpoch + 1` **before** inserting the replacement probe lease, and captures that new post-increment epoch onto the replacement probe lease (`halfOpenProbeLeaseId = replacementLease.id`)—so late outcomes from the replaced probe are doubly fenced by deleted lease + stale epoch.
- **Database Budget Coordinator Failure Semantics (Fail Closed):**
  - If `"AiProviderBudgetState"` / `"AiProviderRequestLease"` transactions fail due to PostgreSQL unavailability or `lock_timeout`: **fail closed (`AI_BUDGET_COORDINATOR_UNAVAILABLE`) — NEVER call NVIDIA NIM and NEVER fall back to an uncoordinated per-process in-memory limiter** across replicas.
  - Background worker treats coordinator outage as `J7` Category A (`OPERATIONAL_TRANSIENT` backoff requeue with zero circuit or suppression mutation, pausing poll loops until DB readiness recovers). Interactive M4.3 returns `503` in `'strict'` mode or deterministic `FALLBACK_DETERMINISTIC` (`AI_BUDGET_COORDINATOR_UNAVAILABLE`) in `'resilient'` mode (`AI_FALLBACK_PENDING`).
- **Outcome Epoch Fence (`recordOutcome`):**
  1. Lock `"AiProviderBudgetState" WHERE "providerKey" = $providerKey FOR UPDATE`.
  2. Consume the lease atomically: `DELETE FROM "AiProviderRequestLease" WHERE "id" = $leaseId AND "leaseToken" = $leaseToken AND "providerKey" = $providerKey AND "priorityClass" = $priorityClass AND "expiresAt" > clock_timestamp() RETURNING "circuitEpoch"`.
  3. Exit cleanly with **zero mutation** to `circuitState`, `openUntil`, failure counters, or half-open fields if `0` rows returned or `deleted.circuitEpoch !== state.circuitEpoch` (plus requiring `state.halfOpenProbeInFlight && state.halfOpenProbeLeaseId === $leaseId` when `state.circuitState === 'HALF_OPEN'`).
  4. Apply valid outcome counter/state transitions (incrementing `circuitEpoch = circuitEpoch + 1` on any boundary transition) atomically within the same transaction.

| Current State | Event / Outcome | Epoch Check / Probe Fence | Next State | `circuitEpoch` Change | Counter & Probe Effect |
|---|---|---|---|---|---|
| `CLOSED` | Normal `200` success | `deleted.circuitEpoch === state.circuitEpoch` | `CLOSED` | Unchanged (concurrent `CLOSED` calls share epoch) | Reset `consecutiveFailures = 0`, `consecutive429s = 0` |
| `CLOSED` | Transient failure (`< openThreshold`) | `deleted.circuitEpoch === state.circuitEpoch` | `CLOSED` | Unchanged | Increment failure / 429 counters |
| `CLOSED` | Transient failure crosses `>= openThreshold` | `deleted.circuitEpoch === state.circuitEpoch` | `OPEN` | **`+ 1`** | Set `openUntil`, clear probe flags |
| `CLOSED` | Fatal config error (`AI_MISSING_API_KEY`, `AI_INVALID_REQUEST_PAYLOAD`, `AI_INVALID_MODEL_CONFIG`) | `deleted.circuitEpoch === state.circuitEpoch` | `OPEN` | **`+ 1`** | Set fatal/extended `openUntil` |
| `CLOSED` | `ShutdownAbortedError` cancellation | `deleted.circuitEpoch === state.circuitEpoch` | `CLOSED` | Unchanged | Delete lease only; zero failure penalty |
| `OPEN` | Cooldown expired -> `reserveRequest()` probe claim | `openUntil <= clock_timestamp()` | `HALF_OPEN` | **`+ 1`** | Set `halfOpenProbeInFlight = true`, `halfOpenProbeLeaseId = $newId` |
| `OPEN` | Fatal config error (while already `OPEN`) | If `deleted.circuitEpoch !== state.circuitEpoch`: ignored; else monotonic cooldown >= existing `openUntil` | `OPEN` | Unchanged if stale epoch; **`+ 1`** only if active fence extends cooldown | Preserve `OPEN`; never shorten `openUntil` |
| Any (`OPEN` / `HALF_OPEN` / `CLOSED`) | Late outcome from older epoch (or expired lease) | `0` rows or `deleted.circuitEpoch !== state.circuitEpoch` | Unchanged | Unchanged | **No mutation** (`STALE_EPOCH_OR_EXPIRED_LEASE`) |
| `HALF_OPEN` | Probe `200` success | Epoch match **AND** `halfOpenProbeInFlight && halfOpenProbeLeaseId === $leaseId` | `CLOSED` | **`+ 1`** | Reset counters, `halfOpenProbeInFlight = false`, `halfOpenProbeLeaseId = null` |
| `HALF_OPEN` | Probe failure (transient or fatal config) | Epoch match **AND** `halfOpenProbeLeaseId === $leaseId` | `OPEN` | **`+ 1`** | Set `openUntil`, clear probe fields |
| `HALF_OPEN` | Probe lease expired -> `reserveRequest()` replacement | Existing probe `expiresAt <= clock_timestamp()` | `HALF_OPEN` | **`+ 1`** | Delete expired probe lease, bind `halfOpenProbeLeaseId = $replacementId` |
| `HALF_OPEN` | Probe aborted by `ShutdownAbortedError` | Epoch match **AND** `halfOpenProbeLeaseId === $leaseId` | `HALF_OPEN` | **`+ 1`** | Release `halfOpenProbeInFlight = false`, `halfOpenProbeLeaseId = null`; zero failure penalty |

#### Prisma 7 & PostgreSQL Implementation Feasibility Boundary

Verified directly against [schema.prisma](../backend/prisma/schema.prisma) (`provider = "prisma-client"`), [prisma.config.ts](../backend/prisma.config.ts), and [m3.6.5.4 migration](../backend/prisma/migrations/20261217000000_m3_6_5_4_ingestion_run_lease_recovery/migration.sql):

- **Declarative `schema.prisma`:** Expresses M4.4 models, enums, relations (`onDelete: Cascade` on `MatchFallbackSuppression` and parent-targeted `MatchFanoutRequest` / `MatchRecalculationJob`, `onDelete: SetNull` on `MatchSuppressionResetEvent`), and standard `@unique` / `@@index`. Also adds `matchingConfigVersion` and indexed `aiEvaluationStatus` support on `OpportunityMatch`.
- **Custom SQL in `migration.sql`:** Prisma 7 cannot declaratively express partial unique indexes (`WHERE "status" IN ('QUEUED', 'RUNNING')`), conditional `CHECK` constraints, `BEFORE INSERT` pair-FK integrity triggers for `ON DELETE SET NULL` reset rows, or `MatchSuppressionState ('default')` row seeding; these belong explicitly in custom migration SQL.
- **Runtime Raw SQL (`$queryRaw` / `$executeRaw` inside `$transaction`):** Required for `SET LOCAL statement_timeout` / `lock_timeout`, `clock_timestamp()` comparisons, `MATERIALIZED` `FOR UPDATE OF j SKIP LOCKED` claims, explicit `FOR NO KEY UPDATE` / `FOR SHARE` / `FOR UPDATE` global lock ordering (and `FOR KEY SHARE` where FK existence-only checks apply without digest stabilization), conditional `J4`/`J11` cancellations, two-branch `CASE` stale-deferral updates, and atomic `DELETE ... RETURNING "circuitEpoch"` lease consumption.

#### M4.4 Operational Runbook, Deployment, Observability & Security Boundaries

M4.4 is committed at `d204ea1` and verified on the isolated Neon test project (`opportunity-scout-test`, branch `aos-m3-6-1-test`). All 8 database-level migrations are applied.

- **Worker Configuration & Startup ([matchingWorker.ts](../backend/src/matchingWorker.ts), [matchingWorker.service.ts](../backend/src/services/matchingWorker.service.ts)):**
  - `MATCHING_WORKER_ENABLED` defaults safely to `"false"`. Starting the HTTP API server (`src/server.ts`) never starts the matching worker.
  - Run manually via `npm --prefix backend run matching-worker:dev` (development) or `npm --prefix backend run matching-worker:start` (built `dist/matchingWorker.js`).
  - Bounded knobs in [env.ts](../backend/src/config/env.ts): `MATCHING_WORKER_POLL_INTERVAL_MS` (`10000`), `MATCHING_WORKER_FANOUT_CHUNK_SIZE` (`50`), `MATCHING_WORKER_JOB_BATCH_LIMIT` (`10`), `MATCHING_WORKER_CONCURRENCY` (`2`), `MATCHING_WORKER_LEASE_DURATION_MS` (`90000`), `MATCHING_WORKER_HEARTBEAT_INTERVAL_MS` (`20000`, strictly `< LEASE_DURATION_MS`), `MATCHING_WORKER_RECONCILE_INTERVAL_MS` (`300000`), `MATCHING_WORKER_RECONCILE_BATCH_LIMIT` (`50`), `MATCHING_WORKER_SUPPRESSION_TTL_MS` (`21600000`), `MATCHING_WORKER_MAX_STALE_DEFERRALS` (`5`), `MATCHING_WORKER_MAX_ATTEMPTS` (`3`).
  - Shutdown safety: registers `SIGINT`/`SIGTERM` handlers via `ShutdownCoordinator` before DB startup checks; passes `AbortSignal` to `NemotronGateway` and retry delays; releases interrupted `RUNNING` jobs cleanly (`J5`) before disconnecting Prisma.
- **Database Migration & Deployment Sequence:**
  1. Deploy [20261227000000_m4_4_automated_match_recalculation/migration.sql](../backend/prisma/migrations/20261227000000_m4_4_automated_match_recalculation/migration.sql) using direct non-pooled `DIRECT_URL` (`npm --prefix backend run db:migrate:deploy`) **before** deploying updated API servers or enabling `MATCHING_WORKER_ENABLED=true` (backfills `OpportunityMatch.aiEvaluationStatus` and seeds `MatchSuppressionState ('default', currentEpoch = 0)` safely).
  2. Roll API servers (`src/server.ts`) using M4.3 compatibility persistence + `ProviderBudgetCoordinator` (`INTERACTIVE` priority).
  3. Enable standalone matching worker replicas with `MATCHING_WORKER_ENABLED=true`.
- **Isolated Neon Integration Test Execution:**
  - Migrate test branch strictly through identity-gated script: `INTEGRATION_TEST_DB_ENABLED=true npm --prefix backend run db:migrate:test`.
  - Run all Neon integration suites (M3.6 + 8 M4.4 multi-connection suites): `INTEGRATION_TEST_DB_ENABLED=true npm --prefix backend run test:integration`.
- **Recovery, Retry Behavior, Failure Modes & Manual Recovery:**
  - **Deadlocks / serialization conflicts (`40P01`, `40001`, `55P03`, `P2034`):** `runWithTransientDbRetry` performs bounded jittered retries (`maxRetries = 3`); exhausted `J12` fanout chunks release leases safely (`retryCount += 1`, backoff, or `FAILED` `FANOUT_TX_RETRY_EXHAUSTED`) while `J13` heals gaps.
  - **Coordinator DB outage (`AI_BUDGET_COORDINATOR_UNAVAILABLE`):** Fails closed without calling NVIDIA or using uncoordinated in-memory limiters; background jobs route to `J7` Category A (`OPERATIONAL_TRANSIENT` backoff, zero suppression) and interactive M4.3 returns `503` (`strict`) or deterministic fallback (`resilient`).
  - **Stale snapshot churn (`STALE_DEFERRAL_EXHAUSTED`):** `J8` marks terminal operational failure without writing `MatchFallbackSuppression`; settled pairs remain eligible for `J13` periodic reconciliation or manual enqueue (`enqueueManualPairRecalculation`).
  - **Suppression resets & manual intervention:** Operators invoke `resetMatchSuppressions` (`GLOBAL`, `CONFIG`, or `PAIR` with non-empty `reason` and audit actor metadata), `cancelMatchRecalculationJob` (`MANUAL_CANCELLED` / `OBSOLETE_CANCELLED`), or `enqueueManualPairRecalculation` cleanly without altering append-only `MatchSuppressionResetEvent` history.
- **Structured Logs & Metrics Events:**
  - `matching.worker.cycle_completed`, `match_recalculation_stale_deferral_exhausted_total`, `match_fanout_retry_exhausted_total`, `ai.provider_budget.coordinator_unavailable`, `ai.provider_budget.circuit_opened`, `ai.provider_budget.circuit_opened_fatal_config`, `ai.provider_budget.circuit_half_open_probe_started`, `ai.provider_budget.circuit_closed`, `matching.suppression.reset_recorded`.
- **Security & Privacy Boundaries:**
  - All raw SQL queries (`providerBudgetCoordinator.ts`, `matchSuppression.service.ts`, `matchFanout.service.ts`, `matchRecalculation.service.ts`, `matchPersistenceHelper.ts`) use parameterized Prisma tagged templates (`$queryRaw` / `$executeRaw`) with bounded transaction timeouts (`lock_timeout`, `statement_timeout`).
  - External AI calls (`NemotronGateway`) occur strictly outside open database transactions; logs record IDs, epochs, and counts only—never CV text, prompts, API keys, or DB connection strings.

#### Completed Neon PostgreSQL Concurrency & Integration Verification

The live Neon PostgreSQL concurrency & API integration suites in [m4_4_matching.integration.test.ts](../backend/tests/integration/m4_4_matching.integration.test.ts) and [m4_5_api.integration.test.ts](../backend/tests/integration/m4_5_api.integration.test.ts) execute against the dedicated isolated Neon test project (`opportunity-scout-test`, branch `aos-m3-6-1-test`):

1. **Reset vs. Suppression Insert (2-Connection):** Both commit orders (`Reset commits before Suppression Insert acquires FOR SHARE` and `Suppression Insert acquires FOR SHARE before Reset acquires FOR UPDATE`), asserting baseline epoch invalidation without suppressing post-reset evaluations.
2. **`MatchSuppressionResetEvent` Parent Deletion (`ON DELETE SET NULL`):** Deleting `Profile` and/or `Opportunity` nulls FKs while keeping the append-only audit row, preserving `targetProfileIdSnapshot` / `targetOpportunityIdSnapshot`, cascading `MatchFallbackSuppression`, and leaving unrelated suppressions intact.
3. **`CONFIG` Reset Scope Isolation:** Resetting config `cfgA` invalidates prior `cfgA` suppressions while leaving `cfgB` suppressions and post-reset `cfgA` suppressions (`baselineEpoch >= r.epoch`) intact.
4. **Stale-Deferral `target*Digest` Race, `FOR SHARE` Stability & Operational Exhaustion (2-Connection):** Both commit orders (`Mutation D2 before tx2` and `tx2 before D2`) proving non-regression of `target*Digest` and proving `FOR SHARE` blocks concurrent `FOR NO KEY UPDATE` `contentDigest` mutations until `tx2` commits; plus reaching `maxStaleDeferrals` transitions to `FAILED` (`STALE_DEFERRAL_EXHAUSTED`), writes **zero** `MatchFallbackSuppression` and **zero** `OpportunityMatch`, emits alerting/metric telemetry, and keeps the pair reconcilable (`J13`). Also verifies `J7` Category A operational retries leave `target*Digest` and `staleDeferralCount` untouched.
5. **`J9` vs M4.3 Interactive & `J6` Hybrid Non-Overwrite Race (2-Connection):** Both persistence orders between a current hybrid evaluation (`M4.3` or `J6`) and a concurrent fallback evaluation (`J9` or `M4.3` `FALLBACK_DETERMINISTIC`), proving neither overwrites an existing current match (regardless of `computedAt` wall-clock skew) and `J9` records `COMPLETED_BY_CONCURRENT_CURRENT_MATCH` with zero suppression.
6. **`J11` Cancellation vs `J6`/`J9` Commit Race & First-Reason Preservation (2-Connection):** Both serialization orders (`cancelRequested = true` / `J4` wins `MatchRecalculationJob FOR UPDATE` before `J6`/`J9` vs `J6` wins first and commits `SUCCEEDED` + `OpportunityMatch`), verifying zero match writes commit on cancellation win, late cancellation never marks a committed `SUCCEEDED` job as `CANCELLED`, and subsequent cancel signals preserve the first accepted `cancellationReason`.
7. **Complete `circuitEpoch` & Coordinator Outage Matrix:** Concurrent `CLOSED` calls (`200` & below-threshold failures sharing epoch), `'INTERACTIVE'` quota vs global cap enforcement, threshold breach advancing epoch, late `200`/`500` from prior epoch ignored after `OPEN`, fatal config errors in `CLOSED` & `OPEN`, `HALF_OPEN` probe claim, expiry + replacement, late expired-probe rejection, `ShutdownAbortedError` recovery, and fail-closed `AI_BUDGET_COORDINATOR_UNAVAILABLE` during simulated DB coordinator failure (zero uncoordinated NVIDIA calls).
8. **`J12` Global Lock Order, Disappearing Parents & Retry Exhaustion Stress:** Concurrent Profile-targeted `J12`, Opportunity-targeted `J12`, `Profile`/`Opportunity` deletions, generation bumps (`GENERATION_SUPERSEDED` rollback), missing chunk subsets without FK errors, and `40P01`/`40001` bounded retries + clean exhaustion release.

### M4.5 — Matching & Opportunity Discovery Experience (`COMPLETE`)

M4.5 completes the authenticated user discovery API, transactional preferences mutation flow, DB-aggregated status & SQL freshness/deadline queries, and the Next.js user workbench:

- **Authenticated Discovery API ([opportunity.routes.ts](../backend/src/routes/opportunity.routes.ts), `/api/v1/opportunities`):**
  - `GET /api/v1/opportunities`: cookie-authenticated, Zod-validated (`.strict()`) search, filters (`category`, `workMode`, `countryCode`, `status`, `deadlineWithinDays`), deterministic sorting (`publishedAt` or `deadline` with `NULLS LAST`), pagination, and optional strictly user-scoped `matchSummary` (`null` when unevaluated or before CV upload).
  - `GET /api/v1/opportunities/:opportunityId`: returns full opportunity details, extracted skills, safe source provenance (never raw payloads/configs), and nullable user-scoped `matchSummary`.
- **Transactional Preferences API ([profile.routes.ts](../backend/src/routes/profile.routes.ts), `PATCH /api/v1/profile/preferences`):**
  - Validates all 9 `ProfilePreference` fields with explicit PATCH semantics (`undefined` preserves, `null` clears nullable fields including tri-state `willingToRelocate`, `[]` clears arrays), CSRF protection, and rate limiting.
  - Updates `ProfilePreference` and calls `syncProfileContentDigestInTransaction` inside one database transaction, updating `Profile.contentDigest` and atomically enqueueing a coalesced `MatchFanoutRequest` (`PROFILE_PREFERENCES_UPDATED`) when the digest changes.
- **Matching Status & SQL Query Upgrades ([match.routes.ts](../backend/src/routes/match.routes.ts), [match.service.ts](../backend/src/services/match.service.ts)):**
  - `GET /api/v1/matches/status` (mounted before `/:opportunityId`): computes `total`, `current`, `stale`, `eligible`, `eligibilityUnknown`, `ineligible`, upcoming open deadlines, and `MatchFanoutRequest` / `MatchRecalculationJob` backlog counts via PostgreSQL SQL aggregation (`COUNT(*) FILTER`) without loading matches into Node memory, and returns `hasProfile: false` cleanly before CV upload.
  - `GET /api/v1/matches`: eliminates the `LIST_FRESHNESS_SCAN_LIMIT = 500` in-memory scan cap via parameterized SQL `COUNT` and ID pagination for `freshnessStatus`, adding `deadlineWithinDays` filtering and deterministic `sortBy: 'deadline'` (`ASC NULLS LAST`, tie-broken by `overallScore DESC`, `computedAt DESC`, `id ASC`).
- **Frontend Routes & UX Safeguards (`frontend/src/app/` & `frontend/src/components/`):**
  - `/dashboard` ([MatchingDashboardView.tsx](../frontend/src/components/MatchingDashboardView.tsx)): KPI cards, queue backlog disclosure, bounded backoff polling (`5s -> 10s -> ... -> 60s`, hidden-tab pause, stops on idle or cycle cap), `<= 20` batch recompute trigger & summary, filtering/sorting, and clean empty/onboarding states.
  - `/opportunities` ([OpportunityDiscoveryView.tsx](../frontend/src/components/OpportunityDiscoveryView.tsx)): unified evaluated & unevaluated feed (explicit `"Not yet evaluated"` badges without fabricated scores), filters, `Evaluate Fit` actions, and 429/503 feedback.
  - `/opportunities/[opportunityId]` & `/matches/[opportunityId]` ([OpportunityMatchDetailView.tsx](../frontend/src/components/OpportunityMatchDetailView.tsx), [EvidenceProvenancePanel.tsx](../frontend/src/components/EvidenceProvenancePanel.tsx)): combined posting details + personalized match evidence, rule diagnostics, `UNAVAILABLE` score rendering (never `0`), conservative `ELIGIBILITY_UNKNOWN` and `STALE`/`FALLBACK_DETERMINISTIC` disclosures, verified citations, and strict `http:`/`https:`-only external apply links (`rel="noopener noreferrer"`).
  - `/preferences` ([PreferencesEditorView.tsx](../frontend/src/components/PreferencesEditorView.tsx)): edits all 9 preference fields preserving `null` / `[]` / tri-state `willingToRelocate`, duplicate-submit guard, and post-save digest/queue notice.

### M4.6 — Production Readiness & Deployment Hardening (`COMPLETE` — Pre-Deployment Hardening)

M4.6 hardens production operations, security configuration, worker monitoring, migration safety, and CI verification (live cloud infrastructure provisioning remains unexecuted):

- **Fail-Closed Environment Validation ([env.ts](../backend/src/config/env.ts)):** Rejects template placeholder credentials, weak repeated `JWT_SECRET` values, `http://` AI transport (`NVIDIA_BASE_URL`), localhost or TLS-downgraded (`sslmode=disable`/`allow`/`prefer`) production database URLs, malformed `ADMIN_EMAILS`, port collisions across API/worker health ports, `INTEGRATION_TEST_DB_ENABLED="true"` in `NODE_ENV=production`, and any test DB URL matching runtime DB URLs.
- **Worker Health State & Optional HTTP Probes ([workerHealth.ts](../backend/src/config/workerHealth.ts), [worker.ts](../backend/src/worker.ts), [matchingWorker.ts](../backend/src/matchingWorker.ts)):** Tracks worker lifecycle states (`DISABLED`, `STARTING`, `HEALTHY_IDLE`, `PROCESSING`, `DB_UNAVAILABLE`, `DEGRADED_REPEATED_FAILURES`, `STOPPING`, `STOPPED`), emits structured `worker.db_unavailable` / `worker.repeated_failures_detected` logs, cleans up Prisma connections cleanly on startup aborts/probe failures, and exposes optional bounded `/health` + `/ready` HTTP probes when `INGESTION_WORKER_HEALTH_PORT` / `MATCHING_WORKER_HEALTH_PORT` is configured.
- **Low-Cardinality Metrics & Frontend Security Headers ([metrics.ts](../backend/src/config/metrics.ts), [next.config.ts](../frontend/next.config.ts)):** Tracks HTTP request/error buckets, readiness checks, worker cycles, and AI gateway/budget failures with zero PII/dynamic-ID leakage (`metrics.snapshot` on shutdown and optional `METRICS_LOG_INTERVAL_MS`); disables Next.js `x-powered-by` and enforces `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, and `Permissions-Policy`.
- **Static Migration Auditor & CI/CD Workflows ([check-migration-safety.ts](../backend/scripts/check-migration-safety.ts), [ci.yml](../.github/workflows/ci.yml), [isolated-integration.yml](../.github/workflows/isolated-integration.yml)):** Offline audit preventing unguarded destructive SQL (`DROP TABLE`/`DROP COLUMN`/`TRUNCATE`/`DELETE FROM`) without explicit override justification, automated secret/lint/typecheck/unit/build/audit CI on PRs and pushes without prod secrets, and manual `workflow_dispatch` isolated Neon test workflow (`aos-m3-6-1-test`).
- **Operational Runbook ([PRODUCTION_DEPLOYMENT_AND_OPERATIONS.md](PRODUCTION_DEPLOYMENT_AND_OPERATIONS.md)):** Full deployment architecture, environment matrix, migration/backup recovery, secret rotation, monitoring/alert thresholds, and incident response playbooks.

---

## 11. Final Product Vision

AI Opportunity Scout aims to be a reliable, global opportunity intelligence platform that continuously discovers internships, fellowships, and research programmes, models candidate strengths and preferences accurately, evaluates eligibility conservatively without hallucination, explains relevance with verifiable citations, and alerts candidates early enough to act before deadlines.

- **Existing Capabilities (`M1–M4.6`):** Authenticated account/profile workspace with PDF CV extraction and transactional matching preferences; production-hardened multi-source ingestion backend (operator-enabled sources and opt-in worker); conservative deterministic + grounded Nemotron hybrid matching engine; M4.4 automated background recalculation worker with suppression & budget coordination; M4.5 Next.js Dashboard, Opportunity Explorer, Evidence Detail, and Preferences UI; and M4.6 fail-closed production configuration, worker health probes, metrics, static migration auditing, CI workflows, and operations runbook.
- **Proposed Future Milestones (`M5–M8`):** Email/Telegram deadline notifications, application status tracking, saved bookmarks, and multi-replica rate-limit/scaling hardening.

---

## 12. Related Documentation & How to Keep This Document Updated

### Subsystem Documentation Index

- [matching-data-model.md](matching-data-model.md) — `M4.2.1` schema contracts, digest fields, and `ProfilePreference` transactional sync rules
- [matching-deterministic-engine.md](matching-deterministic-engine.md) — `M4.2.2` eligibility rules, weights, evidence coverage, and confidence thresholds
- [matching-semantic-engine.md](matching-semantic-engine.md) — `M4.2.3.2` outbound sanitizer, catalog caps, budgets, and closed-world citation verifier
- [matching-hybrid-engine.md](matching-hybrid-engine.md) — `M4.2.3.3` hybrid scoring composition, fallback matrix, and HTTP `400` sub-classification
- [matching-persistence-and-api.md](matching-persistence-and-api.md) — `M4.3` digest freshness, concurrency controls, and `/api/v1/matches` API details
- [worker-architecture.md](worker-architecture.md) — `M3.6.6.3` standalone ingestion worker scheduling and replica locking
- [shutdown-and-recovery.md](shutdown-and-recovery.md) — `M3.6.6.4` bounded graceful drain and recovery semantics
- [observability.md](observability.md) — `M3.6.6.5` structured logging, `requestId`, redaction, and `/api/v1/ready`
- [deployment-security.md](deployment-security.md) — `M3.6.6.2` proxy trust, SameSite cookies, CSRF, and SSRF controls
- [database-backup-and-restore.md](database-backup-and-restore.md) — `M3.6.6.1` migration safety and Neon backup/restore procedures
- [PRODUCTION_DEPLOYMENT_AND_OPERATIONS.md](PRODUCTION_DEPLOYMENT_AND_OPERATIONS.md) — `M4.6` production deployment architecture, env reference, monitoring, secret rotation, and failure playbooks
- [m3-4-1-source-audit.md](research/m3-4-1-source-audit.md) & [m3-4-1-implementation-roadmap.md](research/m3-4-1-implementation-roadmap.md) — Opportunity source feasibility & legal/robots audit

### How to Keep This Document Updated

Whenever a milestone is completed, update every affected section below **only after inspecting merged code, migrations, tests, and Git commits** (never update statuses based on intent or draft plans alone):

1. **Current Project Status (Section 1):** Update `Last Verified Commit`, `Latest Completed Milestone`, milestone status table, and resolved/newly introduced limitations.
2. **Product Overview & UX Status (Sections 2–3):** Reclassify features strictly between `PLANNED`, `PARTIALLY IMPLEMENTED`, and `IMPLEMENTED` based on verified API routes and frontend views.
3. **Architecture & Diagrams (Sections 4, 7–9):** Move newly implemented subsystems out of planned groups in Mermaid diagrams and keep weights, version strings, and API paths exact.
4. **Database Architecture (Section 5):** Reflect new Prisma models, enums, unique constraints, indexes, and digest synchronization contracts from `schema.prisma`.
5. **Security & Operations (Sections 6–8):** Document newly added endpoints, rate limiters, validation rules, background loops, and failure modes.
6. **Roadmap (Section 10):** Record completed milestone commits and advance only formally approved next milestone definitions.
