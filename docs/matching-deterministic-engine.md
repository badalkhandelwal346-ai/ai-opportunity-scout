# Deterministic Eligibility & Scoring Engine (`M4.2.2`)

This document describes the pure, deterministic matching foundation (`scoringVersion: "m4.2.2-deterministic-v1"`) implemented under `backend/src/matching/`.

---

## 1. Scope & Design Invariants

- **Pure evaluation:** `evaluateDeterministicMatch` accepts normalized `ProfileContentDigestInput`, `OpportunityContentDigestInput`, and a mandatory injected `now: Date` (validated strictly via `assertValidClock`). It never calls `new Date()`, reads Prisma, makes HTTP requests, or invokes NVIDIA Nemotron (`modelId: null`, `promptVersion: null`).
- **Strict Stage A precedence:** `INELIGIBLE > ELIGIBILITY_UNKNOWN > ELIGIBLE`.
- **Zero false rejections or false unrestricted claims:**
  - Only authoritative `status` (`CLOSED` / `EXPIRED`) or valid `applicationDeadline <= now` produces `INELIGIBLE` in `M4.2.2`.
  - Null/empty opportunity fields (`eligibilityCriteria: null`, `degreeRequirements: []`, `graduationYears: []`, `applicationDeadline: null`) return `UNKNOWN`—never `NOT_APPLICABLE`—because no schema contract currently asserts unrestricted eligibility.
  - Neither `Education[]` nor scalar `ProfilePreference.currentDegreeLevel` produces `FAIL` on `degree_requirement`; universal academic ranking (`PHD > BACHELORS`) is intentionally excluded because qualification state (`completed` vs `enrolled`) and `degreeRequirements` array combinator semantics (`OR` vs `AND` vs `enrolled`) are unestablished.
  - `graduation_year` mismatches never produce `FAIL` because `Opportunity.graduationYears` array semantics (discrete set vs inclusive range) and `ProfilePreference.targetGraduationYear` degree association are unestablished.
  - `work_authorization` and free-text `eligibilityCriteria` remain `UNKNOWN` in `M4.2.2` (no regex hard rejection).

---

## 2. Stage B Scoring (`m4.2.2-deterministic-v1`)

`INELIGIBLE` short-circuits Stage B (`overallScore: 0`, `componentScores: null`).

For non-`INELIGIBLE` candidates, active components normalize over `activeWeightTotal` (`UNAVAILABLE` components are excluded cleanly):

| Component | Weight | Rule Summary |
| :--- | ---: | :--- |
| `structuredSkillAlignment` | 45 | Deduplicates `Opportunity.skills` canonically (`TypeScript`/`TS`, `C++`/`C#`/`.NET` preserved). Demonstrated skills & project technologies receive `1.0`; claimed/null-evidence skills receive `0.7`. Unavailable when `Opportunity.skills` is empty. |
| `keywordOverlap` | 20 | Lexical token-boundary matching only (non-semantic) across deduplicated non-generic profile terms (`skills`, `projects.technologies`, `interests`, `researchWorks.domain`, `educations.fieldOfStudy`). Excludes `GENERIC_STOP_TERMS` (`ai`, `data`, `research`, `engineering`, etc.). Per-term contribution is `max(1.25 * titleMatch, 1.0 * descriptionMatch)` normalized against saturation target `5.0`. Unavailable when no specific profile terms exist or both `title` and `description` are empty. |
| `preferenceAlignment` | 25 | Soft alignment across populated `preferredCategories`, `preferredWorkModes`, `preferredCountryCodes`, and `preferredLocations`. Unavailable when none are populated. |
| `lifecycleSignal` | 10 | Observed lifecycle and diagnostic signals: `+40` (`status === 'OPEN'`), `+40` (`applicationDeadline > now`), `+20` (diagnostic degree token overlap or exact graduation year match). Does not imply full restriction verification. |

`semanticAlignment` in `componentScores` remains `null` (reserved for `M4.2.3`).

---

## 3. Observed Evidence Coverage & Confidence

- **Observed-evidence coverage (`0.00–1.00`):** Never rewards `null` fields or empty arrays:
  - Profile evidence (`0.35` max): skills (`0.10`), applied evidence (`0.10`), determinable education (`0.05`), populated preference (`0.10`).
  - Opportunity metadata (`0.40` max): structured skills (`0.25`), known category (`0.05`), known workMode (`0.05`), known countryCode (`0.05`).
  - Observed eligibility signals (`0.25` max): `OPEN` status (`0.10`), valid parsed future deadline (`0.10`), diagnostic degree/graduation-year token alignment (`0.05`).
  - `INELIGIBLE` via authoritative status or deadline failure carries `1.00` decisive rejection coverage.
- **Confidence (`HIGH` | `MEDIUM` | `LOW`):** Orthogonal to `overallScore`:
  - `INELIGIBLE`: `HIGH` at `evidenceCoverage >= 0.90`.
  - Non-`INELIGIBLE`: `HIGH` only when `eligibilityStatus === 'ELIGIBLE' && evidenceCoverage >= 0.75 && uniqueOppSkillCount > 0`; `MEDIUM` at `evidenceCoverage >= 0.45` with structured opportunity skills (`uniqueOppSkillCount > 0`) or evaluated keyword overlap with at least one demonstrated skill, project, or experience in the profile; otherwise `LOW`.
