# M3.4.1 — Fellowship & Research Opportunity Source Audit

**Milestone:** M3.4.1 (Research & Architecture Audit — Read-Only, No Code/Schema Changes)  
**Audit Date:** 2026-12-15  
**Target Coverage:** India and International internships, research internships, fellowships, and open-source mentorships.

---

## 1. Existing Repository Architecture Alignment

Before evaluating external sources, the current backend architecture in [schema.prisma](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/prisma/schema.prisma) and [backend/src/ingestion/](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/ingestion/types.ts) establishes strict guardrails that every future source integration must satisfy:

- **Adapter Contract ([types.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/ingestion/types.ts)):** Adapters implement `OpportunitySourceAdapter` (`fetchPublishedRecords`, `extractExternalId`, `normalizeRecord`).
- **Transport & Politeness ([httpClient.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/ingestion/httpClient.ts), [rateLimiter.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/ingestion/rateLimiter.ts)):** Native `fetch` with TLS verification enabled (never disabled), explicit `User-Agent`, bounded response size, conservative per-host rate limiting, `Retry-After` compliance, and no retries on non-transient `4xx` errors.
- **Run Reconciliation ([executor.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/ingestion/executor.ts), [opportunity.service.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/services/opportunity.service.ts)):** Partial or failed runs never trigger missing-record closure. Source-record provenance (`OpportunitySourceRecord`) stores compact snapshots capped at `MAX_RAW_PAYLOAD_BYTES` (16 KB in [opportunity.validator.ts](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/src/validators/opportunity.validator.ts)).
- **Existing Registry Enums (`SourceProviderType` in [schema.prisma](file:///Users/badalkhandelwal/ai-opportunity-scout/backend/prisma/schema.prisma)):**
  `GREENHOUSE`, `LEVER`, `ASHBY`, `SMARTRECRUITERS`, `USAJOBS`, `EURAXESS`, `RSS_ATOM`, `GITHUB_REPO`, `CURATED_PROGRAM`, `OTHER`.
- **Existing Category & Status Enums:**
  - `OpportunityCategory`: `INTERNSHIP`, `FELLOWSHIP`, `OTHER`, `UNKNOWN`
  - `OpportunityWorkMode`: `REMOTE`, `ONSITE`, `HYBRID`, `UNKNOWN`
  - `OpportunityStatus`: `OPEN`, `CLOSED`, `EXPIRED`, `UNKNOWN`
- **Secret Hygiene (`sourceConfigSchema`):** Config JSON forbids credential keys (`secret`, `apiKey`, `token`, `password`, etc.). Any optional API token (e.g., `GITHUB_TOKEN` for higher GitHub REST quotas) must reside in server environment variables, never in `SourceDefinition.config`.

---

## 2. Classification & Evaluation Methodology

### Access Classifications

| Classification | Definition |
|---|---|
| **`API`** | Documented official public REST/JSON API suitable for scheduled polling. |
| **`FEED`** | Official RSS 2.0 or Atom XML feed permitted for automated consumption. |
| **`DATASET`** | Official downloadable structured dataset published for reuse. |
| **`HTML_ALLOWED`** | Public HTML retrieval is technically viable and not prohibited by `robots.txt` / ToS. |
| **`MANUAL`** | Seasonal/cohort portal or gated listing lacking a safe public API/feed; curated via `CURATED_PROGRAM` records linking to official portals. |
| **`BLOCKED`** | Automated retrieval is explicitly disallowed by `robots.txt`, blocked by WAF/bot mitigation (`403`), or breaks strict TLS/HTTPS requirements. |
| **`UNVERIFIED`** | Insufficient primary documentation/ToS evidence to approve automated retrieval safely. |

### Weighted Priority Score (1–5 Scale)

$$\text{Priority} = 0.20(\text{Relevance}) + 0.20(\text{Structured Access}) + 0.20(\text{Access Permission}) + 0.15(\text{Data Completeness}) + 0.15(\text{Update Reliability}) + 0.10(\text{Applicant Coverage})$$

---

## 3. Candidate Source Inventory & Live Verification Evidence

### A. International Candidate Sources

| # | Source & Owner | Official URLs Verified | Classification | Live Technical / Policy Evidence | Availability Cadence |
|---|---|---|---|---|---|
| 1 | **CERN** (SmartRecruiters ATS) | `https://careers.cern` / `https://api.smartrecruiters.com/v1/companies/CERN/postings?destination=PUBLIC` | **`API`** | Live `HTTP 200` JSON verified (`totalFound: 82`, `destination=PUBLIC`). Exposes `customField` Programme metadata (`Early Career Professionals`), `location`, and `unpublishOn` timestamps. Already supported by M3.3.5 `SmartRecruitersAdapter`. | Year-round + seasonal studentships (Technical Students, Openlab) |
| 2 | **CNCF LFX Mentorship** (CNCF / `cncf/mentoring`) | `https://github.com/cncf/mentoring` (`https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/README.md`) | **`API`** | Official primary repository synced with `mentorship.lfx.linuxfoundation.org`. Raw term READMEs return `HTTP 200` with Timeline tables (UTC open/close deadlines), descriptions, outcomes, recommended skills, upstream issues, and stable `mentorship.lfx.linuxfoundation.org/project/{uuid}` URLs. Note: `api.github.com` returned `HTTP 403` when unauthenticated IP rate limit (`60/hr`) was exhausted; authenticated `GITHUB_TOKEN` gives `5,000/hr`, or `raw.githubusercontent.com` + Atom feed can be polled conservatively. **PII Alert:** Term READMEs contain mentor emails (`@handle, email`) that MUST be stripped before persistence. | 3 fixed cohorts/yr (Mar–May, Jun–Aug, Sep–Nov) |
| 3 | **EURAXESS** (European Commission) — RSS Feed vs Detail Pages | `https://euraxess.ec.europa.eu/job-feed` & `https://euraxess.ec.europa.eu/robots.txt` | **`FEED`** (`/job-feed` only) / **`BLOCKED`** (`/jobs/*` & `*/api/*`) | `/job-feed` returns live `HTTP 200` RSS 2.0 XML (`<title>`, `<link>`, `<description>`, `<pubDate>`, `<dc:creator>`, `<guid isPermaLink="false">`). Critically, `/robots.txt` explicitly declares `Disallow: /jobs/*`, `Disallow: */api/*`, `Disallow: */rest/*`, `Disallow: /*?_format=json`, and `Disallow: /*?`, while allowing `/jobs` and not disallowing `/job-feed`. `/funding-feed` returned `HTTP 404`. | Year-round continuous posting |
| 4 | **NSF REU Sites via NSF Awards API** (U.S. NSF) | `https://api.nsf.gov/services/v1/awards.json` | **`API`** (Institutional grant directory only) | Documented official Research.gov API (`ProgEleCode`, `ProgRefCode`, `keyword=REU`). Live query returned `HTTP 200` JSON (`response.award[]`). **Caveat:** Lists active institutional grant awards rather than student application forms/deadlines; many NSF REUs restrict student stipends to U.S. citizens/permanent residents. | Rolling grant awards; student cohorts mostly spring/summer |
| 5 | **Outreachy** (Software Freedom Conservancy) | `https://www.outreachy.org` | **`MANUAL`** | GPLv3 Django/Wagtail web app. No public REST API or project RSS feed exists (`outreachy.org/robots.txt` returns HTML `HTTP 200`). Full project selection list is gated behind approved Initial Applications to protect privacy and eligibility screening for underrepresented applicants globally. Paid `$7,000` USD remote internships. | 2 fixed cohorts/yr (May–Aug, Dec–Mar) |
| 6 | **Google Summer of Code** (Google) | `https://summerofcode.withgoogle.com` | **`MANUAL`** | No official Google public REST API or RSS/Atom feed; `/robots.txt` returned `HTTP 404`. Client-rendered catalog bound by Google GSoC Terms and agreements. Third-party sites (`gsocorganizations.dev`) are unofficial scrapers and must not be treated as official APIs. | 1 annual cohort (orgs ~Jan–Feb; contributor apps ~Mar–Apr) |
| 7 | **Non-CNCF LFX Mentorship Portal** (Linux Foundation) | `https://mentorship.lfx.linuxfoundation.org` | **`UNVERIFIED`** | `/robots.txt` returns `HTTP 200` (`Disallow: `, `Sitemap: https://mentorship.linuxfoundation.org/sitemap_index.xml`), but underlying `api-gw.platform.linuxfoundation.org` lacks public third-party API documentation/rate limits. | Seasonal terms |
| 8 | **DAAD RISE & Research Grants** (DAAD Germany) | `https://www.daad.de` | **`BLOCKED`** (for scraping) / **`MANUAL`** | `/robots.txt` (`HTTP 200`, `Crawl-delay: 2`) explicitly declares `Disallow: /app-rise-pro/`, `Disallow: /app-rise-ww/`, `Disallow: /app-rise/`, `Disallow: /app/bsa/api/`, and `Disallow: /ausland/intern/`. No public applicant API. | 1 annual cycle per track (typically Oct–Dec) |
| 9 | **Mitacs Globalink & Accelerate** (Mitacs Canada) | `https://www.mitacs.ca` | **`MANUAL`** | `/rss.xml` is news/announcements only; internship matching occurs via authenticated applicant portals with no public vacancy API. | Annual Globalink cycle (Aug–Sep) + rolling Accelerate |
| 10 | **jobs.ac.uk** & **AcademicTransfer** | `https://www.jobs.ac.uk`, `https://www.academictransfer.com` | **`UNVERIFIED`** | `jobs.ac.uk/robots.txt` (`HTTP 200`) exposes `/sitemapindex.xml` and allows public listing views, but neither platform provides a documented public unauthenticated read API for fellowships/internships or verified redistribution licensing. | Year-round |
| 11 | **MLH Fellowship** (Major League Hacking) | `https://fellowship.mlh.io` | **`UNVERIFIED`** / **`MANUAL`** | `/robots.txt` returned `HTTP 400`; no public JSON API or RSS feed documented. Runs 3 seasonal remote tracks (Production/OSS/Web3). | 3 cohorts/yr (Spring, Summer, Fall) |

### B. Indian Government, Academic & Public Policy Candidate Sources

| # | Source & Owner | Official URLs Verified | Classification | Live Technical / Policy Evidence | Availability Cadence |
|---|---|---|---|---|---|
| 12 | **Science Academies' SRFP** (IASc / INSA / NASI) | `https://www.ias.ac.in`, `https://webjapps.ias.ac.in` | **`MANUAL`** | Premier Indian summer research fellowship. No public API or RSS feed. `www.ias.ac.in/robots.txt` returned `HTTP 403`; `webjapps.ias.ac.in/robots.txt` returned `HTTP 404` / HTTP/2 protocol error. | 1 annual cohort (applications typically Nov–Feb) |
| 13 | **IIT Summer Research Portals** (Roorkee SPARK, Kanpur SURGE, Gandhinagar SRIP, Madras SFP, Bombay IRCC) | `https://spark.iitr.ac.in/`, `https://surge.iitk.ac.in/`, `https://srip.iitgn.ac.in/`, `https://ssp.iitm.ac.in/`, `https://www.ircc.iitb.ac.in/IRCC-Webpage/IITBInternship/` | **`MANUAL`** (`BLOCKED` for automated fetch) | Live inspection showed zero public APIs/RSS feeds plus critical transport blocks: `spark.iitr.ac.in` failed TLS verification (`curl (60): self-signed certificate in chain`), `surge.iitk.ac.in` issued `301` downgrade to `http://`, and both `srip.iitgn.ac.in` and `ssp.iitm.ac.in` returned `HTTP 403` (`ircc.iitb.ac.in` returned `HTTP 200` HTML only). Single seasonal application window per year. | 1 annual cohort per IIT (typically Jan–Mar for May–Jul) |
| 14 | **RBI Summer Placement Scheme** (Reserve Bank of India) | `https://opportunities.rbi.org.in`, `https://www.rbi.org.in/scripts/RSS.aspx` | **`MANUAL`** | `opportunities.rbi.org.in/robots.txt` returned empty reply (`curl (52)`). While `rbi.org.in` serves 6 official RSS 2.0 feeds (`notifications_rss.xml`, `pressreleases_rss.xml`, `speeches_rss.xml`, `tenders_rss.xml`, `Publication_rss.xml`, `AnnualReportMain_rss.xml`), live feed inspection confirmed those carry regulatory banking circulars rather than `opportunities.rbi.org.in` summer placement postings. | 1 annual cohort (typically Oct 15 – Dec 15 for Apr–Jul) |
| 15 | **PRS Legislative Research — LAMP Fellowship** | `https://prsindia.org/lamp` | **`MANUAL`** | Public policy flagship fellowship (11 months in New Delhi, Indian citizens ≤25 years, ₹23,000/month reported for batch cycle). `/lamp` returned `HTTP 200` HTML, `/feed` returned `HTTP 404`, and `/robots.txt` sets `Crawl-delay: 10`. With no structured feed and only 1 annual cohort, curated manual scheduling is cleaner and safer than HTML parsing. | 1 annual cohort (late Nov – mid Dec) |
| 16 | **NITI Aayog Internship Scheme** | `https://workforbharat.niti.gov.in/`, `https://www.niti.gov.in/opportunities` | **`MANUAL`** | Applications open strictly on the **1st–10th of every month** via Work For Viksit Bharat portal. `niti.gov.in/robots.txt` returned `HTTP 403`; interactive portal lacks any public API/RSS feed. | Monthly recurring window (1st–10th of each month) |
| 17 | **TIFR VSRP** & **JNCASR SRFP** (DAE / DST Research Institutes) | `https://vsrp.ncra.tifr.res.in/`, `https://www.jncasr.ac.in/` | **`MANUAL`** | Prestigious summer research programmes (stipend + travel/accommodation). Institute portals vary per TIFR centre and provide neither public APIs nor RSS feeds. | 1 annual cohort (typically Jan–Mar) |
| 18 | **SBI Youth for India Fellowship** (State Bank of India Foundation) | `https://youthforindia.org/` | **`MANUAL`** | 13-month rural development fellowship. `robots.txt` (`HTTP 200`) exposes WordPress `sitemap.xml` and allows public pages (disallowing `/wp-admin/`, `/api/`), with no vacancy API or RSS job feed; 1 annual rolling cohort. | 1 annual cohort |
| 19 | **PMRF (Prime Minister's Research Fellows)** | `https://www.pmrf.in/` | **`MANUAL`** | Doctoral (PhD) fellowship scheme at IITs/IISc/IISERs. Portal returned `HTTP 403` WAF block on automated requests; no public API/RSS feed. | Periodic institutional cycles |
| 20 | **AICTE National Internship Portal** | `https://internship.aicte-india.org/` | **`UNVERIFIED`** | Large Indian student internship marketplace lacking documented public API specs, open rate limits, or third-party redistribution terms. | Year-round |

---

## 4. Weighted Priority Ranking

Weights: Relevance **20%**, Structured Access **20%**, Access Permission **20%**, Data Completeness **15%**, Update Reliability **15%**, Applicant Coverage **10%**.

| Rank | Source | Class | Rel (20%) | Struct (20%) | Perm (20%) | Data (15%) | Update (15%) | Cov (10%) | Weighted Score | Recommendation |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | **CERN (SmartRecruiters API)** | `API` | 5 | 5 | 5 | 4 | 5 | 5 | **4.85** | **Immediate Seed** (uses existing M3.3.5 adapter) |
| 2 | **CNCF LFX Mentorship (`cncf/mentoring`)** | `API` | 4 | 4 | 5 | 4 | 4 | 5 | **4.30** | **Phase A1** — Build `GitHubMentoringAdapter` |
| 3 | **EURAXESS (`/job-feed` RSS only)** | `FEED` | 4 | 4 | 4 | 2 | 5 | 4 | **3.85** | **Phase B1** — Build generic `RssAtomAdapter` |
| 4 | **NSF REU Sites (`api.nsf.gov`)** | `API` | 3 | 5 | 5 | 2 | 3 | 2 | **3.55** | **Phase A2 (Optional)** — Institutional host links only |
| 5 | **Outreachy** | `MANUAL` | 5 | 1 | 2 | 4 | 4 | 5 | **3.30** | **Phase C** — `CURATED_PROGRAM` biannual schedule |
| 6 | **PRS LAMP Fellowship** | `MANUAL` | 5 | 1 | 3 | 4 | 3 | 4 | **3.25** | **Phase C** — `CURATED_PROGRAM` annual cycle |
| 7 | **SBI Youth for India** | `MANUAL` | 5 | 1 | 3 | 4 | 3 | 4 | **3.25** | **Phase C** — `CURATED_PROGRAM` annual cycle |
| 8 | **TIFR VSRP / JNCASR SRFP** | `MANUAL` | 5 | 1 | 2 | 4 | 3 | 4 | **3.05** | **Phase C** — `CURATED_PROGRAM` annual cycles |
| 9 | **Mitacs Globalink** | `MANUAL` | 5 | 1 | 2 | 4 | 3 | 4 | **3.05** | **Phase C** — `CURATED_PROGRAM` annual cycle |
| 10 | **NITI Aayog Internship** | `MANUAL` | 5 | 1 | 1 | 4 | 4 | 4 | **3.00** | **Phase C** — `CURATED_PROGRAM` monthly 1st–10th |
| 11 | **Google Summer of Code** | `MANUAL` | 4 | 1 | 2 | 4 | 3 | 5 | **2.95** | **Phase C** — `CURATED_PROGRAM` annual cycle |
| 12 | **jobs.ac.uk** | `UNVERIFIED` | 3 | 2 | 3 | 3 | 4 | 3 | **2.95** | **Phase D** — Defer until feed/ToS verified |
| 13 | **Science Academies SRFP** | `MANUAL` | 5 | 1 | 1 | 4 | 3 | 4 | **2.85** | **Phase C** — `CURATED_PROGRAM` annual cycle |
| 14 | **RBI Summer Placement** | `MANUAL` | 5 | 1 | 1 | 4 | 3 | 4 | **2.85** | **Phase C** — `CURATED_PROGRAM` annual cycle |
| 15 | **IIT Research Portals (5 IITs)** | `MANUAL` | 5 | 1 | 1 | 4 | 3 | 4 | **2.85** | **Phase C** — `CURATED_PROGRAM` annual cycles |
| 16 | **DAAD RISE (Germany/Worldwide)** | `BLOCKED`/`MANUAL` | 5 | 1 | 1 | 4 | 3 | 4 | **2.85** | **Phase C** — Link official portal; do NOT crawl |
| 17 | **AICTE Internship Portal** | `UNVERIFIED` | 4 | 1 | 1 | 3 | 4 | 4 | **2.65** | **Phase D** — Defer; no verified public API/ToS |
| 18 | **PMRF (India PhD)** | `MANUAL` | 3 | 1 | 1 | 4 | 3 | 4 | **2.45** | **Phase C (Low Priority)** — Doctoral programme |

---

## 5. Technical Assessments for Approved Automated Sources

### Source 1: CERN Public Postings (`SmartRecruitersAdapter` — Already Implemented)

- **Adapter / Provider:** `SmartRecruitersAdapter` (`SMARTRECRUITERS`)
- **Fetch URLs:** `GET https://api.smartrecruiters.com/v1/companies/CERN/postings?destination=PUBLIC&limit=100&offset={offset}` and `GET .../postings/{id}`
- **Auth / Pagination / Envelope:** Unauthenticated; `offset`/`limit`/`totalFound` envelope validated by existing M3.3.5 adapter.
- **External ID / URLs:** `id` → normalized `applyUrl` / `jobAdUrl`.
- **Future Optional Enhancement:** `customField` (`Programme`) and `unpublishOn` (ISO timestamp) are returned in CERN's SmartRecruiters payload; M3.5+ could optionally preserve `unpublishOn` conservatively when present rather than fabricating deadlines.
- **Classification:** Existing adapter maps Studentships/Interns (`INTERNSHIP`), Fellowships (`FELLOWSHIP`), Early Career/Research Programmes (`UNKNOWN` or filtered unless `includeOtherRoles: true`).
- **Polling / Retry:** `360` minutes; existing `IngestionHttpClient` handles 429/5xx retries.
- **Cohort Handling:** Each recruitment round receives distinct SmartRecruiters `id` + `releasedDate`; disappeared rounds transition cleanly via `reconcileSourceRunCompletion` after `missingThreshold`.

### Source 2: CNCF LFX Mentorship (`GitHubMentoringAdapter` — Proposed Phase A1)

- **Adapter / Provider:** `GitHubMentoringAdapter` (`GITHUB_REPO`)
- **Fetch Endpoints (HTTPS GET):**
  1. Index: `https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/README.md` (or GitHub Contents API `https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship`)
  2. Term file(s): `https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/{year}/{termDir}/README.md` (only active `In progress` or `Upcoming` terms + latest `Completed` term for safe closure transition!).
- **Authentication:** Optional server env `GITHUB_TOKEN` (only used when calling `api.github.com` to avoid the 60 req/hr unauthenticated IP quota observed during testing; `raw.githubusercontent.com` requires no auth when fetching fixed known files). Never store `GITHUB_TOKEN` in `SourceDefinition.config`.
- **Pagination:** Directory listing (bounded max files, e.g. latest 4 terms) rather than unbounded repository cloning.
- **External ID Strategy:** Prefer the canonical LFX UUID extracted from `LFX URL: https://mentorship.lfx.linuxfoundation.org/project/{uuid}` (`lfx:{uuid}`). If missing in an upcoming draft term before LFX UUID assignment, skip or use deterministic `cncf:{year}:{termSlug}:{issueNumber}` (never array index).
- **Application URL Strategy:** `applyUrl` = validated LFX project URL (`https://mentorship.lfx.linuxfoundation.org/project/{uuid}`) normalized via `normalizeApplicationUrl`; `sourceUrl` = term README anchor or upstream GitHub issue URL.
- **Deadline Extraction Strategy:** Parsed from the term Markdown `### Timeline` table (`Mentee Applications Open` range end UTC date) **only** when the table contains an exact parsable year + month/day + UTC date; otherwise `null`. Do NOT assume past years for future terms.
- **Description & PII Stripping:** Concatenate `Description` and `Expected Outcome` blocks, map `Recommended Skills` / `Technologies` to `OpportunitySkill` (`origin: 'SOURCE'`), and **strip the `Mentor(s): ... (email)` lines completely** before persisting `description` or `rawPayload` so personal contributor email addresses are never stored.
- **Country & Work Mode:** LFX Mentorship projects are globally remote -> `workMode: 'REMOTE'`, `countryCode: 'GLOBAL'` (unless explicit regional restriction appears in source text).
- **Classification:** `OTHER` (explicitly distinguished as `Open-Source Mentorship` via metadata/tags rather than mislabeling every CNCF mentorship as `INTERNSHIP` without employment context).
- **Polling / Retry / Failure Modes:** Poll every `720` min (12 hours); standard `IngestionHttpClient` retry + `ETag` conditional requests if using GitHub REST API; failures include unauthenticated `403` rate-limit exhaustion or Markdown heading format drift (parser must reject malformed projects rather than inventing fields).
- **Cohort Lifecycle:** Read term status from root `README.md` (`Upcoming`, `In progress`, `Completed`). Do **not** reopen a `Completed` term's projects even though their historical files remain in `main`! Map `Completed` term records with `explicitClosureEvidence: true` once past `Last Day of Term` so old cohorts expire cleanly instead of endlessly resurrecting.

### Source 3: EURAXESS Jobs RSS Feed (`RssAtomAdapter` — Proposed Phase B1)

- **Adapter / Provider:** `RssAtomAdapter` (`RSS_ATOM` or `EURAXESS`)
- **Fetch Endpoint:** `GET https://euraxess.ec.europa.eu/job-feed`
- **Authentication & Constraints:** Unauthenticated RSS 2.0 XML. **Strictly RSS-only:** never crawl `/jobs/*` detail HTML pages or `*/api/*` endpoints because `euraxess.ec.europa.eu/robots.txt` explicitly disallows them.
- **Pagination & Format:** Single RSS 2.0 XML response (most recent EURAXESS listings); validate XML `<rss><channel><item>` structure strictly with a bounded XML parser (no XXE entity expansion).
- **External ID & URL Strategy:** `<guid>` (numeric ID, e.g., `483921`) or canonical normalized `<link>` (`https://euraxess.ec.europa.eu/jobs/483921`).
- **Deadline / Description / Country:** RSS `<description>` contains a clean summary (truncate/sanitize HTML entities); `<dc:creator>` supplies `organization`. Because RSS `<item>` lacks structured deadlines, work mode, and sometimes country codes, keep `applicationDeadline: null`, `workMode: 'UNKNOWN'`, and extract `countryCode` only when unambiguous country names appear in description/organization — otherwise `UNKNOWN`.
- **Classification Filters:** Pre-filter titles/descriptions conservatively (`FELLOWSHIP` for Fellowship/MSCA/Postdoctoral Fellow; `INTERNSHIP` for explicit Internship/Trainee; `UNKNOWN` for PhD/Doctoral Position; filter out senior faculty/professor/director postings unless `includeOtherRoles: true`).
- **Polling & Failure Modes:** `360` min (6 hours). Note limitation: because `/job-feed` only shows a rolling window of recent postings (not the full board), a posting dropping off the rolling RSS window must **not** trigger immediate `CLOSED` closure on a single run (`missingThreshold` should stay high or RSS feeds should rely on expiration/window safety).

---

## 6. Category Normalization & Distinction Rules

Existing schema enum: `INTERNSHIP | FELLOWSHIP | OTHER | UNKNOWN`. Never invent eligibility, citizenship, graduation year, stipend, or deadline fields when absent in the source.

| Real-World Opportunity Type | Canonical `OpportunityCategory` | Normalization Evidence & Safeguards |
|---|---|---|
| Corporate / Technical **Internship** | `INTERNSHIP` | Explicit intern, co-op, industrial placement, or student trainee designation. |
| Academic **Research Internship** (e.g., IIT SPARK, SRIP, TIFR VSRP) | `INTERNSHIP` | Explicit undergraduate/master's short-term research internship programme. Preserve academic research context in title/description/`rawPayload`. |
| Policy / Practice **Fellowship** (e.g., PRS LAMP, SBI Youth for India) | `FELLOWSHIP` | Explicit fellowship title and structured cohort/service programme. |
| **Research Fellowship** (e.g., IAS/INSA/NASI SRFP, MSCA Fellow) | `FELLOWSHIP` | Explicit "Research Fellow" / "Fellowship" programme designation. |
| **Open-Source Mentorship** (e.g., CNCF LFX, GSoC, Outreachy) | `OTHER` *(or `FELLOWSHIP`/`INTERNSHIP` only if explicitly structured as employment/fellowship by owner, e.g. MLH Fellowship -> `OTHER` or `UNKNOWN` until programme structure confirms)* | **Rule:** Do not auto-map every open-source mentorship to `INTERNSHIP` (most mentorship stipends are grants/independent contracts, not employment internships). Record `programKind: 'OPEN_SOURCE_MENTORSHIP'` inside `rawPayload` cleanly; GSoC -> `OTHER`, CNCF LFX -> `OTHER`, Outreachy -> `INTERNSHIP` *(Outreachy explicitly defines itself as a paid 3-month FOSS "internship")*. |
| **Scholarship / Financial Award** | `OTHER` *(or filtered)* | **Rule:** Never classify tuition scholarships or NSF institutional awards as `FELLOWSHIP` unless the programme directly admits and mentors individual fellows. |
| **Graduate / PhD Research Position** (e.g., EURAXESS PhD, PMRF) | `FELLOWSHIP` *(for funded named doctoral fellowships like PMRF / MSCA)* or `UNKNOWN` *(for generic PhD job vacancies)* | Distinguish salaried PhD job adverts (`UNKNOWN` or filtered) from competitive national fellowship grants (`FELLOWSHIP`). |
| **Full-Time Regular Employment** | Filtered (`filtered` outcome) or `OTHER` when `includeOtherRoles: true` | Blocked by default in all adapters (`Senior`, `Principal`, `Professor`, `Director`). |
