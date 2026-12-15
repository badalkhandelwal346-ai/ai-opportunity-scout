# M3.4.1 — Proposed Source Registry Entries

**Milestone:** M3.4.1 (Registry Design Proposal — No Database Seed / No Schema Changes)  
**Validation Compatibility:** All proposals below conform strictly to `createSourceDefinitionSchema` and `sourceConfigSchema` in [opportunity.validator.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/validators/opportunity.validator.ts) and existing `SourceProviderType` enum values in [schema.prisma](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/prisma/schema.prisma).

> **Important Security Rule:** No API tokens, passwords, or secrets are ever placed inside `SourceDefinition.config`. Optional server credentials (e.g., `GITHUB_TOKEN` for GitHub API rate limits) must come exclusively from backend environment variables (`process.env`).

---

## 1. Ready-Now & Phase A Automated Sources

### A0. CERN Early Career / Technical Studentships (Uses Existing M3.3.5 `SmartRecruitersAdapter`)

```json
{
  "sourceKey": "sr-cern",
  "name": "CERN Careers (Early Career & Studentships)",
  "provider": "SMARTRECRUITERS",
  "baseUrl": "https://api.smartrecruiters.com/v1/companies",
  "boardUrl": "https://careers.smartrecruiters.com/CERN",
  "enabled": true,
  "pollIntervalMinutes": 360,
  "config": {
    "companyIdentifier": "CERN",
    "organizationName": "CERN",
    "defaultCountryCode": "CH",
    "includeOtherRoles": false,
    "pageSize": 100,
    "maxPages": 10,
    "maxDescriptionLength": 16000
  }
}
```

### A1. CNCF LFX Mentorship (`cncf/mentoring` Official GitHub Repository)

- **Proposed Provider ID:** `GITHUB_REPO` (already present in `SourceProviderType`)
- **Proposed Adapter:** `GitHubMentoringAdapter` (Phase A1)
- **Auth Note:** Optional `GITHUB_TOKEN` read from `process.env.GITHUB_TOKEN` at runtime; omitted from `config`.

```json
{
  "sourceKey": "github-cncf-lfx-mentorship",
  "name": "CNCF LFX Mentorship",
  "provider": "GITHUB_REPO",
  "baseUrl": "https://raw.githubusercontent.com",
  "boardUrl": "https://github.com/cncf/mentoring/tree/main/programs/lfx-mentorship",
  "enabled": true,
  "pollIntervalMinutes": 720,
  "config": {
    "owner": "cncf",
    "repo": "mentoring",
    "branch": "main",
    "programPath": "programs/lfx-mentorship",
    "maxTermFiles": 4,
    "includeCompletedTermsForClosure": true,
    "stripContributorEmails": true,
    "defaultCategory": "OTHER",
    "programKind": "OPEN_SOURCE_MENTORSHIP",
    "defaultWorkMode": "REMOTE",
    "defaultCountryCode": "GLOBAL"
  }
}
```

### A2. NSF REU Sites Directory (Optional — Host Institution Awards Only)

- **Proposed Provider ID:** `OTHER` *(distinct `adapterType` inside `config`, avoiding premature Prisma migration)*
- **Proposed Adapter:** `NsfReuAdapter` (Phase A2, optional)
- **Scope Caveat:** Maps university REU host grants, not direct student application deadlines; most REU stipends restrict eligibility to U.S. citizens/permanent residents (`eligibilityNoteRequired: true`).

```json
{
  "sourceKey": "nsf-reu-sites-api",
  "name": "NSF Research Experiences for Undergraduates (REU Sites)",
  "provider": "OTHER",
  "baseUrl": "https://api.nsf.gov",
  "boardUrl": "https://www.nsf.gov/funding/initiatives/reu",
  "enabled": false,
  "pollIntervalMinutes": 1440,
  "config": {
    "adapterType": "NSF_AWARDS_API",
    "keyword": "REU Site",
    "resultsPerPage": 50,
    "maxPages": 10,
    "defaultCategory": "OTHER",
    "defaultCountryCode": "US"
  }
}
```

---

## 2. Phase B Official Feed Sources

### B1. EURAXESS Research Jobs RSS Feed (Feed-Only Compliance)

- **Proposed Provider ID:** `EURAXESS` (or `RSS_ATOM` — both exist in `SourceProviderType`)
- **Proposed Adapter:** `RssAtomAdapter` (Phase B1)
- **Robots Compliance:** Fetches **only** `/job-feed`. Individual `/jobs/*` HTML crawling is explicitly disabled (`fetchDetailPages: false`) per `https://euraxess.ec.europa.eu/robots.txt` (`Disallow: /jobs/*`).

```json
{
  "sourceKey": "euraxess-rss-job-feed",
  "name": "EURAXESS Jobs & Fellowships RSS",
  "provider": "EURAXESS",
  "baseUrl": "https://euraxess.ec.europa.eu",
  "boardUrl": "https://euraxess.ec.europa.eu/jobs",
  "enabled": true,
  "pollIntervalMinutes": 360,
  "config": {
    "feedUrl": "https://euraxess.ec.europa.eu/job-feed",
    "feedFormat": "RSS_2_0",
    "fetchDetailPages": false,
    "isRollingFeedWindow": true,
    "includeKeywords": ["fellow", "fellowship", "intern", "internship", "msca", "phd", "doctoral", "postdoc", "trainee"],
    "excludeKeywords": ["full professor", "head of department", "chief financial officer"],
    "includeOtherRoles": false,
    "defaultCountryCode": "UNKNOWN"
  }
}
```

---

## 3. Phase C Manually Curated Programme Registries (`CURATED_PROGRAM`)

- **Proposed Provider ID:** `CURATED_PROGRAM` (already present in `SourceProviderType`)
- **Proposed Adapter:** `CuratedProgramAdapter` (Phase C1)
- **Poll Interval:** `1440` minutes (daily local manifest reconciliation to automatically flip `OPEN` → `EXPIRED` when curated `applicationDeadline` passes, without hammering external portals).

### International Curated Manifest Group

```json
{
  "sourceKey": "curated-international-fellowships",
  "name": "Curated International Fellowships & Mentorships",
  "provider": "CURATED_PROGRAM",
  "baseUrl": null,
  "boardUrl": null,
  "enabled": true,
  "pollIntervalMinutes": 1440,
  "config": {
    "manifestKey": "international-fellowships-v1",
    "enforceVerifiedOfficialUrls": true,
    "programs": [
      "outreachy",
      "google-summer-of-code",
      "daad-rise-germany",
      "daad-rise-worldwide",
      "mitacs-globalink"
    ]
  }
}
```

### India Curated Manifest Group

```json
{
  "sourceKey": "curated-india-research-policy",
  "name": "Curated India Research & Policy Fellowships",
  "provider": "CURATED_PROGRAM",
  "baseUrl": null,
  "boardUrl": null,
  "enabled": true,
  "pollIntervalMinutes": 1440,
  "config": {
    "manifestKey": "india-research-policy-v1",
    "enforceVerifiedOfficialUrls": true,
    "programs": [
      "science-academies-srfp",
      "iitr-spark",
      "iitk-surge",
      "iitgn-srip",
      "iitm-sfp",
      "iitb-ircc-internship",
      "rbi-summer-placement",
      "prs-lamp-fellowship",
      "niti-aayog-internship",
      "tifr-vsrp",
      "jncasr-srfp",
      "sbi-youth-for-india",
      "pmrf-india"
    ]
  }
}
```

### Curated Entry Governance Requirements

Every record inside a `CURATED_PROGRAM` manifest must pass Zod validation requiring:
- Deterministic cohort ID (`{programSlug}:{cycleTag}`, e.g. `prs-lamp:2027-28`, `niti-aayog:2027-01`) so expired cycles never silently overwrite active cycles.
- Verified official `applicationUrl` (`outreachy.org/apply/`, `summerofcode.withgoogle.com`, `prsindia.org/lamp`, `opportunities.rbi.org.in`, `workforbharat.niti.gov.in`, `ias.ac.in`, etc.) — **no third-party aggregator links**.
- Explicit `lastVerifiedAt` date and `explicitDatesOnly: true` (unknown dates remain `null`, never estimated).
- Accurate `OpportunityCategory` distinction (`INTERNSHIP` vs `FELLOWSHIP` vs `OTHER`) without inventing citizenship or graduation-year rules where unstated.

---

## 4. Schema Impact Verification

- All proposed providers (`SMARTRECRUITERS`, `GITHUB_REPO`, `EURAXESS`, `RSS_ATOM`, `CURATED_PROGRAM`, `OTHER`) already exist in [schema.prisma](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/prisma/schema.prisma).
- **Zero Prisma schema edits or database migrations** are required for this registry proposal or for Phase A–C rollout.
