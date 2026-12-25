# Semantic Evidence Engine (`M4.2.3.2`)

This document describes the semantic prompt construction, outbound sanitization, deterministic evidence catalogs, and closed-world citation verification implemented under `backend/src/matching/` for **M4.2.3.2**.

*(Hybrid scoring composition and `NemotronGateway` invocation belong to **M4.2.3.3** and are not implemented here.)*

---

## 1. Module Overview

- **[semanticTypes.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/matching/semanticTypes.ts):** Strict Zod schemas (`semanticMatchModelOutputSchema`, `.strict()` on all objects, bounded integer scores and lengths), OpenAI-compatible strict JSON Schema (`SEMANTIC_MATCH_RESPONSE_JSON_SCHEMA`), `parseSemanticModelOutput()`, request/catalog budget constants, and verified output contracts (`promptVersion: "m4.2.3-prompt-v1"`).
- **[outboundSanitizer.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/matching/outboundSanitizer.ts):** Strips control characters, neutralizes delimiter lookalikes (`<UNTRUSTED_*>`), and applies defense-in-depth scrubbing over secrets, emails, URLs, social `@handle`s, and `>=10`-digit / formatted phone numbers while preserving technical tokens (`Node.js`, `C++`), years (`2025`, `2024-2026`), ratings (`1600+`), and counts (`300+`).
- **[evidenceCatalog.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/matching/evidenceCatalog.ts):** Deterministically projects sanitized `ProfileContentDigestInput` and `OpportunityContentDigestInput` records into closed-world synthetic IDs (`O-*` and `P-*`).
- **[semanticPrompt.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/matching/semanticPrompt.ts):** Wraps sanitized catalogs inside explicit untrusted-data blocks (`<UNTRUSTED_OPPORTUNITY_DATA>`, `<UNTRUSTED_CANDIDATE_PROFILE_DATA>`), enforces byte and heuristic token budgets, and exports `toSemanticGatewayRequest()`.
- **[semanticVerifier.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/matching/semanticVerifier.ts):** Performs context-specific citation allowlist enforcement, duplicate-aware citation accounting, two-sided provenance construction, and whole-response ungrounded rejection (`AI_UNGROUNDED_OUTPUT`).

---

## 2. Deterministic Evidence Catalog & Truncation Policy

### Hard Limits
- Total admitted catalog entries: **`80`** (`MAX_CATALOG_ENTRIES_TOTAL`)
- Opportunity entries (allocated first): **`44`** max (`MAX_OPPORTUNITY_CATALOG_ENTRIES`), **`12,288`** UTF-8 bytes max (`HARD_MAX_OPP_PACKET_BYTES`)
- Profile entries (allocated from remaining slot capacity): **`80 - oppEntries.length`** entries max, **`16,384`** UTF-8 bytes max (`HARD_MAX_PROFILE_PACKET_BYTES`)

### Deterministic Allocation Priority
1. **Opportunity (first):**
   1. `O-META` (mandatory, `<= 400` chars)
   2. `O-ELIG` (mandatory, `<= 4,000` chars; clamped only if needed to respect packet limits, setting `opportunityEligibilityTruncated: true`)
   3. `O-SKL-1..30` (canonically deduplicated/sorted `Opportunity.skills`, `<= 100` chars each)
   4. `O-DESC-1..12` (sentence/word-split description chunks, `<= 700` chars each, `<= 6,000` chars total)
2. **Profile (second):**
   1. Demonstrated skills (`P-SKL-*`, sharing `<= 25` total `P-SKL` cap)
   2. Projects (`P-PRJ-1..6`) & Experiences (`P-EXP-1..6`), ranked by opportunity token overlap descending + canonical tuple tie-breaker, interleaved round-robin
   3. Education (`P-EDU-1..4`) & Research (`P-RES-1..4`), ranked by degree/domain overlap descending + canonical tuple tie-breaker, interleaved round-robin
   4. Preferences (`P-PREF`)
   5. Claimed skills (`P-SKL-*`), Leadership (`P-LED-1..2`), Achievements (`P-ACH-1..2`), Competitive Programming (`P-CP-1..2`, excluding `handle`/`profileUrl`), Extracurriculars (`P-EXT-1..2`), Interests (`P-INT-1..2`)
   6. General Profile Metadata (`P-META`, last)

Opportunity skill/catalog truncation never changes the `M4.2.2` deterministic engine: `evaluateDeterministicMatch` continues evaluating the complete `Opportunity.skills` array.

---

## 3. Serialized Request Budgets

`buildSemanticMatchPrompt` measures the complete serialized HTTP POST JSON object and prompt+schema payload simultaneously:

- **`fullRequestBodyBytes`** (`Buffer.byteLength(JSON.stringify(fullRequestPayload), 'utf8')`): capped at **`40,960`** UTF-8 bytes (`HARD_MAX_REQUEST_BODY_BYTES`).
- **`estimatedPromptBytes`**: UTF-8 byte sum of system prompt + user message + serialized `response_format` JSON schema, capped at **`21,000`** bytes (`ESTIMATED_PROMPT_BYTE_TARGET`).
- **`estimatedInputTokens`** (`Math.ceil(estimatedPromptBytes / 3.5)`): advisory heuristic (`<= 6,000`), not a provider tokenizer guarantee.
- **Fixed-overhead guard:** Before admitting catalog items, if empty-shell request or prompt overhead leaves `< 6,000` bytes (`MIN_RESERVED_CATALOG_BYTES`), `buildSemanticMatchPrompt` fails loudly with `LOCAL_BUDGET_CONFIG_INVALID`.

---

## 4. Citation Verification & Grounding Rules

`verifySemanticOutput` evaluates every citation across all 6 output sections independently against each section's exact allowlist (`admittedProfileCatalog` / `admittedOpportunityCatalog`):

| Section | Allowed Profile IDs | Allowed Opportunity IDs | Notes |
| :--- | :--- | :--- | :--- |
| `projectExperienceAlignment` | `P-PRJ-*`, `P-EXP-*`, `P-SKL-*[demonstrated]` | `O-DESC-*`, `O-SKL-*` | If `!catalogEligible`, marked `UNAVAILABLE` without grounding failure |
| `domainResearchAlignment` | `P-RES-*`, `P-EDU-*`, `P-PRJ-*`, `P-EXP-*` | `O-DESC-*`, `O-SKL-*`, `O-ELIG` | If `!catalogEligible`, marked `UNAVAILABLE` without grounding failure |
| `proseEligibilityAssessment` | `P-EDU-*`, `P-PREF`, `P-EXP-*`, `P-PRJ-*`, `P-RES-*`, `P-ACH-*` | `O-ELIG`, `O-DESC-*` | Diagnostic only; forced `'UNVERIFIED'` if truncated, absent, or missing either side |
| `skillEvidenceSignals[]` | `P-SKL-*`, `P-PRJ-*`, `P-EXP-*`, `P-RES-*` | `O-SKL-*` matching canonical `skillName` | Item dropped unless `skillName` maps to admitted `O-SKL-*` and both sides remain non-empty |
| `strengths[]` | Any `P-*` except `P-META` | `O-DESC-*`, `O-SKL-*`, `O-ELIG` | Item dropped unless both sides have `>= 1` valid citation |
| `weaknesses[]` | `P-PRJ-*`, `P-EXP-*`, `P-RES-*`, `P-EDU-*`, `P-PREF`, `P-SKL-*` | `O-DESC-*`, `O-ELIG`, `O-SKL-*` | Item dropped unless both sides have `>= 1` valid citation |

- `totalCitedCount` counts every supplied citation occurrence (including duplicates) across all 6 sections.
- `fabricatedCitationCount` counts every unknown, truncated/omitted, or context-disallowed citation occurrence across all 6 sections; invalid citations are stripped before verified provenance links are built.
- Throws `BadGatewayError(..., 'AI_UNGROUNDED_OUTPUT')` if:
  1. `fabricatedCitationCount > 2`, OR
  2. `totalCitedCount > 0 && fabricatedCitationCount / totalCitedCount > 0.5`, OR
  3. `overallAssessment` is empty/whitespace after sanitization, OR
  4. `eligibleComponentCount >= 1 && componentGroundingFailures === eligibleComponentCount`.
