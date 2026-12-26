# Hybrid Matching Engine (`M4.2.3.3`)

This document describes the complete hybrid matching pipeline (`scoringVersion: "m4.2.3-hybrid-v1"`) implemented in [hybridEngine.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/matching/hybridEngine.ts), integrating `M4.2.2` deterministic eligibility/scoring with `M4.2.3.1` (`NemotronGateway`) and `M4.2.3.2` (sanitization, evidence catalogs, and closed-world citation verification).

---

## 1. Execution Sequence (`evaluateHybridMatch`)

1. **Input & Clock Validation:** Validates `now` via `assertValidClock` (`TypeError` on invalid `Date`), parses input against `deterministicEngineInputSchema` (`ZodError`), validates `aiFailureMode` (`'resilient' | 'strict'`), and rejects pre-aborted `AbortSignal`s before performing any work.
2. **Stage A Deterministic Eligibility (`evaluateEligibility`):**
   - Authoritative `CLOSED`, `EXPIRED`, or `applicationDeadline <= now` produces `INELIGIBLE`.
   - `INELIGIBLE` short-circuits immediately (`overallScore: 0`, `componentScores: null`, `scoringVersion: "m4.2.2-deterministic-v1"`, `modelId: null`, `promptVersion: null`, `aiEvaluationStatus: "SKIPPED_INELIGIBLE"`), building **zero** semantic catalogs and dispatching **zero** HTTP requests.
   - `ELIGIBLE` and `ELIGIBILITY_UNKNOWN` proceed to Stage B + semantic evaluation without letting AI alter `eligibilityStatus`.
3. **Deterministic Scoring Baseline (`evaluateDeterministicScore`):** Computes exact `M4.2.2` `evidenceCoverage`, `confidence`, `matchingSkills`, `missingSkills`, deterministic `componentScores`, `strengths`, `weaknesses`, and fallback `overallScore`.
4. **Catalog, Prompt & Sparse-Evidence Gate (`buildSemanticMatchPrompt` + `inspectSemanticCatalogEligibility`):** Generates PII-scrubbed `O-*`/`P-*` catalogs (`<= 80` total entries, `<= 44` opp entries, `<= 12,288` opp bytes, `<= 16,384` profile bytes) and enforces `fullRequestBodyBytes <= 40,960` and `estimatedPromptBytes <= 21,000` (`<= 6,000` heuristic tokens). Local budget violations throw `LOCAL_BUDGET_CONFIG_INVALID` / `LOCAL_BUDGET_EXCEEDED` in both modes. If neither semantic alignment component has catalog-eligible evidence (`!anyEligible`), `evaluateHybridMatch` short-circuits **before** calling `NemotronGateway` and returns exact `M4.2.2` deterministic scoring (`FALLBACK_DETERMINISTIC`, `reasonCode: "NO_SEMANTIC_COMPONENTS_AVAILABLE"`, `modelId: null`, `promptVersion: null`) in **both** `'resilient'` and `'strict'` modes with zero HTTP calls.
5. **Gateway Execution (`NemotronGateway.completeJson`):** Sends strict `json_schema` POST requests (`temperature: 0`, `maxTokens: 2048`, `reasoningEffort: 'low'`, `redirect: 'manual'`, up to 2 transient retries, 45s default total timeout, 25s default attempt timeout).
6. **Strict Parsing & Citation Grounding (`parseSemanticModelOutput` + `verifySemanticOutput`):** Validates `.strict()` Zod schema and enforces per-section profile/opportunity citation allowlists, canonical opportunity skill checks, and global ungrounded thresholds.
7. **Component Projection & Hybrid Score Calculation:** Combines deterministic and verified semantic component scores into `HybridMatchResult`.

---

## 2. Hybrid Component Weights & Renormalization

When at least one semantic alignment component passes evidence verification:

| Component | Source | Hybrid Weight | Availability Condition |
|---|---|---:|---|
| `structuredSkillAlignment` | `M4.2.2` | 35 | `UNAVAILABLE` if `Opportunity.skills` is empty |
| `keywordOverlap` | `M4.2.2` | 10 | `UNAVAILABLE` if no non-generic terms or empty title+description |
| `preferenceAlignment` | `M4.2.2` | 15 | `UNAVAILABLE` if no category/workMode/country/location preference populated |
| `lifecycleSignal` | `M4.2.2` | 10 | Always `EVALUATED` for non-`INELIGIBLE` |
| `semanticAlignment.projectExperienceAlignment` | `M4.2.3.2` | 20 | `UNAVAILABLE` if `!catalogEligible` or failed citations |
| `semanticAlignment.domainResearchAlignment` | `M4.2.3.2` | 10 | `UNAVAILABLE` if `!catalogEligible` or failed citations |

- **Formula:**
  $$\text{overallScore} = \operatorname{clamp}_{0..100}\!\left(\operatorname{round}\!\left(\frac{\sum_{c \in \text{Evaluated}} w_c \cdot s_c}{\sum_{c \in \text{Evaluated}} w_c}\right)\right)$$
- **No zero-penalization:** `UNAVAILABLE` components carry `score: null` and their weight is excluded cleanly from `activeWeightTotal`.
- **Single-semantic-component availability:** When only one semantic component is `EVALUATED` (e.g., `activeWeightTotal = 90` or `80`), the engine still uses `m4.2.3-hybrid-v1` with the unavailable semantic weight excluded.
- **Both semantic components unavailable:** When neither `projectExperienceAlignment` nor `domainResearchAlignment` has eligible catalog evidence (`!inspectSemanticCatalogEligibility(catalog).anyEligible`), no gateway call is made and exact `M4.2.2` deterministic scoring (`45/20/25/10` weights, `scoringVersion: "m4.2.2-deterministic-v1"`, `modelId: null`, `promptVersion: null`, `aiEvaluationStatus: "FALLBACK_DETERMINISTIC"`) is returned in both `'resilient'` and `'strict'` modes. Post-verification unavailability on both components likewise reverts cleanly to deterministic `M4.2.2`.

---

## 3. Confidence, Evidence Coverage, and Explanations

- **Coverage & confidence invariance:** `evidenceCoverage` (`0.00–1.00`) and `confidence` (`HIGH | MEDIUM | LOW`) follow `M4.2.2` rules identically. High semantic scores, persuasive rationales, or `proseEligibilityAssessment` never inflate `evidenceCoverage` or override `confidence`.
- **Skill list isolation:** `matchingSkills` and `missingSkills` remain purely deterministic `M4.2.2` outputs; verified `skillEvidenceSignals` are surfaced separately under `semanticEvaluation.skillEvidenceSignals` and `verifiedSemanticEvidence`.
- **User-facing explanation:** `HybridMatchResult.explanation` is synthesized deterministically from verified numeric scores, confidence, coverage, eligibility check counts, and evaluated component names. Model-generated `overallAssessment` is sanitized and kept strictly inside `semanticEvaluation.overallAssessmentDiagnostic`.

---

## 4. Failure Policy (`resilient` vs `strict`)

| Error Class / Condition | Examples / Codes | `aiFailureMode: 'resilient'` (default) | `aiFailureMode: 'strict'` |
|---|---|---|---|
| **Caller / Shutdown Cancellation** | `AbortSignal`, `ShutdownAbortedError`, `REQUEST_ABORTED` | Propagates immediately (no fallback) | Propagates immediately |
| **Local Input / Budget / Config Bug** | `TypeError`, `ZodError`, `LOCAL_REQUEST_INVALID`, `LOCAL_BUDGET_*`, untyped programming errors | Propagates immediately (no HTTP / no fallback) | Propagates immediately |
| **Auth / Provider Config Error** | `401 AI_AUTH_ERROR`, `403 AI_PERMISSION_DENIED`, `404` or model-error `400` (`AI_MODEL_UNAVAILABLE`), param `400` (`AI_UNSUPPORTED_PARAMETER`), other `400`/`422` (`AI_INVALID_REQUEST_PAYLOAD`) | Propagates immediately | Propagates immediately |
| **Recoverable Provider / Transport Error** | `429 AI_QUOTA_EXCEEDED`, `5xx/network AI_UPSTREAM_ERROR`, `GatewayTimeoutError` | Deterministic `M4.2.2` fallback (`FALLBACK_DETERMINISTIC`) | Throws original error |
| **Recoverable Upstream / Model Output Error** | `3xx AI_REDIRECT_REJECTED`, `AI_RESPONSE_TOO_LARGE`, `AI_MALFORMED_OUTPUT`, `AI_TRUNCATED_RESPONSE`, `AI_EMPTY_RESPONSE`, `AI_SCHEMA_VALIDATION_FAILED`, `AI_UNGROUNDED_OUTPUT` | Deterministic `M4.2.2` fallback (`FALLBACK_DETERMINISTIC`) | Throws original error |

Every fallback sets:
- `scoringVersion: "m4.2.2-deterministic-v1"`
- `promptVersion: null`
- `modelId: null`
- `aiEvaluationStatus: "FALLBACK_DETERMINISTIC"`
- `aiFallback: { used: true, reasonCode, failureCategory, mode }`

### HTTP `400` Sub-Classification in `NemotronGateway`

`classifyGatewayHttpError` inspects bounded provider error text (`<= 16 KB`) rather than mapping all HTTP `400` errors uniformly:
- Matches `INVALID_MODEL_PATTERN` (e.g., `"model ... not found"`, `"does not exist"`, `"unavailable"`, `"not supported"`, `"invalid model"`, `"unknown model"`) → `AI_MODEL_UNAVAILABLE`.
- Matches `UNSUPPORTED_PARAM_PATTERN` (e.g., `"unsupported parameter reasoning_effort"`, `"response_format"`, `"json_schema"`, `"extra_forbidden"`) → `AI_UNSUPPORTED_PARAMETER`.
- Any other HTTP `400` (including empty bodies or generic schema/token complaints) or HTTP `422` → `AI_INVALID_REQUEST_PAYLOAD`.

All `provider_config` errors carry `retryable: false` and `fallbackEligible: false` and propagate without fallback in both `'resilient'` and `'strict'` modes.

---

## 5. Versioning & Consumption Contract for `M4.3+` Persistence

`evaluateHybridMatch` is pure with respect to databases and HTTP servers, accepting `HybridMatchInput` (`profile`, `opportunity`, `now`, optional `profileDigest`/`opportunityDigest`, injectable `gateway`, `signal`, `aiFailureMode`, `logger`).

Future `M4.3` persistence services writing `OpportunityMatch` records should:
1. Pass transactional `profile.contentDigest` and `opportunity.contentDigest` into `evaluateHybridMatch`.
2. Persist `scoringVersion`, `promptVersion`, and `modelId` directly from `HybridMatchResult`:
   - Hybrid hits persist `"m4.2.3-hybrid-v1"` with non-null `modelId` and `promptVersion`.
   - `SKIPPED_INELIGIBLE` and `FALLBACK_DETERMINISTIC` rows persist `"m4.2.2-deterministic-v1"` with `modelId: null` and `promptVersion: null` (never poisoning hybrid cache keys).
3. Persist structured provenance cleanly (`verifiedEvidence` + `verifiedSemanticEvidence`) and never log raw profiles, CV text, or raw model JSON responses.

---

## 6. Known Limitations

1. **Free-text institutional/name prose:** `outboundSanitizer` strips structured secrets, emails, URLs, social `@handle`s, and phone numbers, while preserving institution, project, and domain context; unstructured names or bare domains without scheme/`www.`/slash inside prose are residual risks.
2. **Diagnostic prose eligibility:** `proseEligibilityAssessment` cannot promote `ELIGIBILITY_UNKNOWN` to `ELIGIBLE` or override Stage A `INELIGIBLE` while `Opportunity` lacks explicit unrestricted-eligibility contracts.
3. **Offline mocked gateway in automated suite:** Automated CI tests inject mocked `fetchImpl` / `gateway` responses; live NVIDIA NIM endpoint schema adherence requires explicit manual verification with `NVIDIA_API_KEY`.
