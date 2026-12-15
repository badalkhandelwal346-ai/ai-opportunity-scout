# M3.4.1 — Opportunity Source Implementation Roadmap

**Milestone:** M3.4.1 (Planning Deliverable — No Code/Schema Changes)  
**Date:** 2026-12-15  

---

## 1. Strategic Principle

Most prestigious academic, government, and policy fellowships run **1–3 seasonal cohorts per year** behind interactive portals, WAFs, or `robots.txt` restrictions without public APIs. Attempting to maintain custom HTML scrapers for 10+ seasonal portals creates high legal/ToS risk, fragile DOM breakage, and frequent `403`/TLS failures for something that changes only once or twice annually.

Instead, M3.4+ prioritizes:
1. **Official structured APIs and feeds first** (where live, documented, and permitted).
2. **Version-controlled curated cohort entries (`CURATED_PROGRAM`)** for flagship annual Indian and international programmes with exact verified dates, stipends, and official portals.
3. **Zero headless browsers, zero bypassing WAFs/`robots.txt`, and zero speculative queue infrastructure** until source count and scheduling volume genuinely require them.

---

## 2. Phased Roadmap

### Phase A — High-Confidence Structured API Sources

| Sequence | Source / Scope | Adapter Name | Status / Action | Complexity | Dependencies |
|---|---|---|---|---|---|
| **A0** *(Ready Now)* | **CERN Early Career & Studentships** (`companyIdentifier: "CERN"`) | `SmartRecruitersAdapter` (`SMARTRECRUITERS`) | **Already implemented in M3.3.5.** Optionally add support for extracting SmartRecruiters `unpublishOn` timestamps and `customField` (`Programme`) metadata cleanly. | Low (config seed + optional minor enhancement) | Existing `SmartRecruitersAdapter`, `IngestionHttpClient`, Zod |
| **A1** *(Next Adapter)* | **CNCF LFX Mentorship (`cncf/mentoring`)** | `GitHubMentoringAdapter` (`GITHUB_REPO`) | Parse term index + active/upcoming term READMEs (`programs/lfx-mentorship/...`), strip mentor PII emails, extract LFX project UUIDs, skills, and term deadlines. | Medium | `IngestionHttpClient`, optional `GITHUB_TOKEN` env var (for REST API `ETag`/listing quotas), Zod |
| **A2** *(Optional)* | **NSF REU Sites (`api.nsf.gov`)** | `NsfReuAdapter` (`OTHER`) | Query `https://api.nsf.gov/services/v1/awards.json` with REU `ProgEleCode` / `ProgRefCode` filters as institutional host directories (`category: OTHER`). | Low–Medium | `IngestionHttpClient`, clear UI caveat distinguishing REU institutional awards from direct student postings |

### Phase B — Official Feeds & Permitted Sources

| Sequence | Source / Scope | Adapter Name | Status / Action | Complexity | Dependencies |
|---|---|---|---|---|---|
| **B1** | **EURAXESS Jobs RSS** (`https://euraxess.ec.europa.eu/job-feed`) & future compliant RSS/Atom portals | `RssAtomAdapter` (`RSS_ATOM` / `EURAXESS`) | Implement a strict XML/RSS 2.0 & Atom 1.0 parser with XXE disabled (`fast-xml-parser` or built-in bounded XML parser), feed URL allowlisting, keyword category filtering, and rolling-window reconciliation protection (`missingThreshold` / expiry safety). **Do NOT crawl `/jobs/*` detail pages.** | Medium | Bounded XML parser (zero browser/DOM automation), existing `IngestionHttpClient`, `urlNormalize.ts` |

### Phase C — Manually Curated Structured Programmes

| Sequence | Target Programmes | Adapter / Provider | Approach & Complexity | Maintenance Cadence |
|---|---|---|---|---|
| **C1** | **Flagship International + Indian Cycles:**<br>• Outreachy (May–Aug, Dec–Mar)<br>• Google Summer of Code (annual)<br>• PRS LAMP Fellowship (annual)<br>• SBI Youth for India (annual)<br>• NITI Aayog Internship (1st–10th monthly)<br>• Science Academies SRFP (`IAS/INSA/NASI`)<br>• IIT Research Internships (`SPARK`, `SURGE`, `SRIP`, `SFP`, `IRCC`)<br>• RBI Summer Placement (`opportunities.rbi.org.in`)<br>• TIFR VSRP & JNCASR SRFP<br>• DAAD RISE Germany / Worldwide<br>• Mitacs Globalink | `CuratedProgramAdapter` (`CURATED_PROGRAM`) | Read validated local/version-controlled JSON/YAML programme manifests through Zod, compute cohort status (`OPEN` / `CLOSED` / `EXPIRED` / `UNKNOWN`) deterministically from verified cycle windows, and link directly to official portals. **Zero external scraping risk; exact citizenship/stipend/deadline accuracy.** | Low (schema validator + small PR/JSON review per cohort season, ~monthly for NITI & biannually for summer/winter batches) |

### Phase D — Deferred / Blocked / Unverified (No Automation Permitted)

| Source | Audit Classification | Explicit Reason for Deferring / Blocking Automation | Conditions Required to Reconsider |
|---|---|---|---|
| **EURAXESS Detail Pages (`/jobs/*`) & Internal REST (`*/api/*`)** | **`BLOCKED`** | `https://euraxess.ec.europa.eu/robots.txt` explicitly declares `Disallow: /jobs/*`, `Disallow: */api/*`, `Disallow: */rest/*`, and `Disallow: /*?_format=json`. | Only if EC publishes an authorized public API with explicit consumer terms. |
| **DAAD RISE & Scholarship Databases** | **`BLOCKED`** | `https://www.daad.de/robots.txt` explicitly disallows `/app-rise-pro/`, `/app-rise-ww/`, `/app-rise/`, `/app/bsa/api/`, and `/ausland/intern/`. | Official DAAD partner API/feed release. |
| **IIT Roorkee SPARK** | **`BLOCKED`** | `https://spark.iitr.ac.in/` fails TLS validation (`self-signed certificate in chain`); `IngestionHttpClient` enforces strict TLS. | Managed via `CURATED_PROGRAM` linking official portal until university fixes cert chain and exposes feed. |
| **IIT Kanpur SURGE, IIT Gandhinagar SRIP, IIT Madras SFP, IAS SRFP, NITI Aayog, PMRF** | **`BLOCKED` / `MANUAL`** | `surge.iitk.ac.in` downgrades to HTTP; `srip.iitgn.ac.in`, `ssp.iitm.ac.in`, `ias.ac.in`, `niti.gov.in`, and `pmrf.in` return `HTTP 403` bot blocks. Single annual/monthly cycles make `CURATED_PROGRAM` far safer. | Official public JSON/RSS feeds published on `.gov.in` / `.ac.in`. |
| **RBI Opportunities Portal (`opportunities.rbi.org.in`)** | **`MANUAL`** | Empty reply on `/robots.txt` and no recruitment RSS feed (`rbi.org.in` RSS feeds are regulatory circulars only). | Explicit RBI recruitment RSS/JSON feed. |
| **Non-CNCF LFX API Gateway (`api-gw.platform.linuxfoundation.org`)** | **`UNVERIFIED`** | Undocumented internal SPA gateway without public API versioning, auth policy, or rate limits. | Official Linux Foundation public Mentoring API documentation. |
| **AICTE National Internship Portal, `jobs.ac.uk`, AcademicTransfer, MLH Fellowship** | **`UNVERIFIED`** | Lack documented public read APIs or clear automated redistribution permissions (`mlh` `/robots.txt` returned `HTTP 400`). | Formal Terms of Service / API approval or verified RSS feed with clear redistribution rights. |

---

## 3. Recommended Sequencing & Technical Risks

1. **First Implementation (M3.4.2): `GitHubMentoringAdapter` + CERN Seed Verification**
   - **Why first:** Already backed by `GITHUB_REPO` in `SourceProviderType`, covers global + Indian remote engineering students via CNCF LFX Mentorship, tests Markdown/cohort lifecycle parsing (`Upcoming` vs `In progress` vs `Completed`), and builds directly on `IngestionHttpClient` without XML parser dependencies.
   - **Key guardrails:** Strip mentor personal emails before persistence; enforce authenticated `GITHUB_TOKEN` support only via `process.env` when calling `api.github.com`; never reopen `Completed` historical term records.

2. **Second Implementation (M3.4.3): `RssAtomAdapter` (Starting with EURAXESS `/job-feed`)**
   - **Why second:** Immediately unlocks European/international PhD, postdoc, and MSCA research fellowships via an official RSS 2.0 XML feed while strictly obeying `robots.txt` (`Disallow: /jobs/*`).
   - **Key guardrails:** Strict XML entity limits (prevent XXE/billion-laughs attacks); never auto-close records dropped from a rolling N-item RSS feed on a single poll (`missingThreshold` must account for sliding-window feeds).

3. **Third Implementation (M3.4.4): `CuratedProgramAdapter` (`CURATED_PROGRAM`)**
   - **Why third:** Covers all top Indian opportunities (Science Academies SRFP, IIT SPARK/SURGE/SRIP/SFP/IRCC, RBI Summer Placement, PRS LAMP, NITI Aayog, TIFR VSRP, JNCASR SRFP, SBI Youth for India) plus Outreachy, GSoC, DAAD RISE, and Mitacs with **high data accuracy and zero fragile HTML scrapers**.
   - **Key guardrails:** Multi-cohort keys (`programKey:cycleYear`, e.g. `prs-lamp:2027-28`, `niti-internship:2027-01`) ensure past cohorts transition to `CLOSED`/`EXPIRED` automatically while opening new cycles cleanly.

4. **Infrastructure Note:** Continue running adapters via explicit CLI/scripted jobs and `executeSourceAdapter` for M3.4–M3.5. Defer background job queues (Redis / BullMQ) until total active `SourceDefinition` polling concurrency exceeds single-process scheduled execution limits.
