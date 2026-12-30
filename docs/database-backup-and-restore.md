# Database Backup, Snapshot, and Restoration Runbook

This runbook defines mandatory pre-migration backup, target-identity verification, restoration, post-restore checks, and rollback procedures for AI Opportunity Scout PostgreSQL databases hosted on Neon.

> **Security rule:** Never print, paste, or commit `DATABASE_URL`, `DIRECT_URL`, `TEST_DATABASE_URL`, `TEST_DIRECT_URL`, `NEON_API_KEY`, passwords, or query tokens into logs, terminal transcripts, or documentation.

---

## 1. Connection Roles and Safety Boundaries

- **`DATABASE_URL` (Pooled Runtime URL):** Used by the Express backend via `@prisma/adapter-neon` (`PrismaNeon`) in `backend/src/config/prisma.ts`. Contains `-pooler` in the Neon endpoint hostname.
- **`DIRECT_URL` (Direct Migration URL):** Used exclusively for Prisma schema migrations (`backend/prisma.config.ts`, `npm --prefix backend run db:migrate:deploy`, and `npm --prefix backend run db:migrate`). Must point to a direct (non-`-pooler`) endpoint. Missing, empty, malformed, or `-pooler` values fail closed before Prisma CLI runs, and migration commands never fall back to `DATABASE_URL`.
- **`TEST_DATABASE_URL` / `TEST_DIRECT_URL` (Isolated Test Branch):** Reserved solely for isolated integration testing and `npm --prefix backend run db:migrate:test` with explicit `INTEGRATION_TEST_DB_ENABLED=true` and Neon branch/endpoint identity verification.

---

## 2. Identifying the Correct Project, Branch, Endpoint, and Database

Before taking a backup, running `db:migrate:deploy`, or restoring data, verify all four identifiers match your intended environment (staging vs. production — never development unless explicitly intended):

1. **Neon Project (`NEON_PROJECT_ID`):** Confirm the target Neon project matches `opportunity-scout` (or the target production Neon project configured for the release).
2. **Branch & Endpoint Identity:**
   - Extract the endpoint ID from `DIRECT_URL` (the first DNS label of the hostname, e.g., `ep-<endpoint-id>.<region>.aws.neon.tech` — verify no `-pooler` suffix).
   - Extract the endpoint ID from `DATABASE_URL` and confirm removing `-pooler` produces the exact same endpoint ID and database name (`neondb`).
   - Confirm the target endpoint ID is **not** your local development endpoint and **not** the integration-test branch endpoint (`aos-m3-6-1-test`).
3. **Authoritative Neon Control Plane / SQL Verification (Optional Read-Only Check):**
   - If Neon Control Plane API credentials (`NEON_API_KEY`, `NEON_PROJECT_ID`) are available for that environment, operators can query `GET https://console.neon.tech/api/v2/projects/{projectId}`, `/branches`, and `/endpoints` (as used by `backend/src/config/testDatabase.ts`) to verify which branch owns the endpoint before proceeding.
   - Read-only SQL check against `DIRECT_URL` (never print URL):
     ```sql
     SELECT current_database(),
            current_schema(),
            current_setting('neon.branch_name', true) AS neon_branch_name,
            current_setting('neon.endpoint_id', true) AS neon_endpoint_id;
     ```
     *(Operator verification step: confirm `current_database()` is `neondb` and, if populated by Neon, `neon_branch_name` and `neon_endpoint_id` match the intended branch and endpoint.)*

---

## 3. Pre-Migration Backup & Snapshot Procedure

Execute a recoverable backup **before** running any production or staging migration (`npm --prefix backend run db:migrate:deploy`).

### Option A — Neon Branch / Instant Restore Checkpoint (Operator Verification Steps)

Neon provides branching and Point-in-Time Restore (PITR) / history retention:

1. **[Operator Verification Step]** In the Neon Console for the verified target project, inspect the active retention/restore window for the target branch (`main` or the production branch) to confirm PITR coverage extends prior to the upcoming deployment window.
2. **[Operator Verification Step]** Create a pre-migration recovery branch or snapshot from the current head of the target branch (for example, naming it `backup-pre-<release-tag>-YYYYMMDD-HHMM`), and record:
   - Exact UTC timestamp immediately before running the migration.
   - Branch ID, parent branch ID, and endpoint ID displayed in the Neon Console.
3. **[Operator Verification Step]** Confirm the backup branch points to the same database (`neondb`) and has the expected row counts before proceeding.

### Option B — Logical Backup via `pg_dump` (Direct Connection Only)

When a portable logical archive is also required (for example, before non-trivial schema or data changes), dump using `DIRECT_URL` (never the `-pooler` `DATABASE_URL`):

```bash
# Run in a secure operator shell with DIRECT_URL already exported (do not echo DIRECT_URL).
pg_dump --format=custom --no-owner --no-privileges --file="aos-pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).dump" "$DIRECT_URL"
```

Verify the dump archive is readable and non-empty without exposing data:

```bash
pg_restore --list "aos-pre-migrate-<timestamp>.dump" | head -n 40
```

### Confirming the Backup Belongs to the Intended Database

Before accepting a backup/snapshot as valid:
1. Verify `pg_restore --list` shows the project's Prisma tables (`"User"`, `"Profile"`, `"SourceDefinition"`, `"IngestionRun"`, `"Opportunity"`, `"OpportunitySourceRecord"`, `"_prisma_migrations"`).
2. Compare key row counts in `_prisma_migrations` and core domain tables (`"User"`, `"Profile"`, `"SourceDefinition"`, `"Opportunity"`) against the live target database immediately prior to migration.
3. Record the latest applied migration name from `_prisma_migrations`:
   ```sql
   SELECT migration_name, finished_at, rolled_back_at
   FROM "_prisma_migrations"
   ORDER BY started_at DESC
   LIMIT 5;
   ```

---

## 4. Operator Approval Checkpoints

Do not proceed across any boundary below without explicit operator sign-off:

- **Checkpoint 1 — Pre-Backup Verification:** Project, branch, endpoint ID, database name (`neondb`), and pending migration SQL (`backend/prisma/migrations/*/migration.sql`) reviewed for additive vs. destructive operations (`DROP`, `TRUNCATE`, `ALTER COLUMN` type/nullability changes).
- **Checkpoint 2 — Pre-Migration Gate:** Neon recovery branch/snapshot created (or PITR timestamp recorded) AND logical `pg_dump` verified (when required). `DIRECT_URL` confirmed non-`-pooler`. Approved to execute:
  ```bash
  npm --prefix backend run db:migrate:deploy
  ```
- **Checkpoint 3 — Pre-Restore Gate (Incident Only):** Before restoring data or switching branches, confirm incident scope (schema-only vs. data loss), estimate RPO/data-loss window between backup timestamp and failure time, and obtain explicit approval to quiesce/stop application traffic (`api` and any ingestion worker) during restoration.

---

## 5. Restoration Procedure

1. **Quiesce Writers First:** Stop or scale down backend API/worker processes writing to the target database so partial transactions and ingestion runs do not race with restoration.
2. **Choose Restoration Path:**
   - **Neon Branch / PITR Restore ([Operator Verification Steps]):**
     1. In the Neon Console for the verified project, either restore the target branch to the recorded pre-migration UTC timestamp / pre-migration backup branch, or promote the pre-migration backup branch cleanly per your Neon project settings.
     2. Confirm `DATABASE_URL` (pooled) and `DIRECT_URL` (direct) point to the restored endpoint and verify credentials have not rotated unexpectedly.
   - **Logical `pg_restore` into Clean Target Database / Fresh Recovery Branch:**
     1. Target a fresh recovery branch/empty `neondb` via its non-`-pooler` `DIRECT_URL` (avoid restoring in place over partially migrated tables without cleaning conflicting schema objects first).
     2. Execute:
        ```bash
        pg_restore --no-owner --no-privileges --clean --if-exists --dbname="$TARGET_RESTORE_DIRECT_URL" "aos-pre-migrate-<timestamp>.dump"
        ```
3. **Re-verify Prisma Client Compatibility:** Ensure deployed backend build version matches the restored schema's migration state (`_prisma_migrations`).

---

## 6. Post-Restore Verification Checklist

Run every check below **before** restoring user or worker traffic:

1. **Database Connectivity (Direct & Pooled):**
   - Confirm `SELECT 1;` succeeds against both `DIRECT_URL` and runtime `DATABASE_URL`.
2. **Prisma Migration Status:**
   ```bash
   # Uses DIRECT_URL via backend/prisma.config.ts
   npm --prefix backend exec prisma migrate status
   ```
   Confirm migration history matches the intended pre-incident baseline with zero failed/pending inconsistencies.
3. **Critical Table Existence (All 28 Core Tables + `_prisma_migrations`):**
   ```sql
   SELECT table_name
   FROM information_schema.tables
   WHERE table_schema = 'public'
     AND table_type = 'BASE TABLE'
   ORDER BY table_name;
   ```
   Confirm presence of `_prisma_migrations` and all application tables (`User`, `Profile`, `ProfilePreference`, `Education`, `Skill`, `Project`, `Experience`, `Achievement`, `Interest`, `ProfileLink`, `ResearchWork`, `LeadershipRole`, `ExtracurricularActivity`, `CompetitiveProgrammingProfile`, `SourceDefinition`, `IngestionRun`, `Opportunity`, `OpportunitySkill`, `OpportunitySourceRecord`, `OpportunityMatch`, `MatchFanoutRequest`, `MatchRecalculationJob`, `MatchFallbackSuppression`, `MatchSuppressionResetEvent`, `MatchSuppressionState`, `AiProviderBudgetState`, `AiProviderRequestLease`) matching `EXPECTED_CORE_TABLES` in `backend/src/config/targetIdentityCheck.ts`.
   > **Current Operational Status (`M4.7`):** While this procedure and `npm --prefix backend run db:verify-target` are verified, an end-to-end backup & restore drill remains **BLOCKED** until a dedicated staging database project/branch and `pg_dump`/`pg_restore` CLI tooling are provisioned.
4. **Row-Count Verification:**
   Compare row counts against the pre-migration baseline recorded in Checkpoint 1:
   ```sql
   SELECT 'User' AS table_name, COUNT(*) AS row_count FROM "User"
   UNION ALL SELECT 'Profile', COUNT(*) FROM "Profile"
   UNION ALL SELECT 'SourceDefinition', COUNT(*) FROM "SourceDefinition"
   UNION ALL SELECT 'IngestionRun', COUNT(*) FROM "IngestionRun"
   UNION ALL SELECT 'Opportunity', COUNT(*) FROM "Opportunity"
   UNION ALL SELECT 'OpportunitySourceRecord', COUNT(*) FROM "OpportunitySourceRecord";
   ```
5. **Application Health Verification:**
   - Start backend server (`npm --prefix backend run start`) and verify `GET /api/v1/health` returns HTTP `200` (`{ "success": true, "data": { "status": "ok" } }`).
   - Check startup log reports `Connected to Neon PostgreSQL database.` (`SELECT 1` passes on pooled `DATABASE_URL`).
   - Perform one authenticated smoke check (e.g., `GET /api/v1/auth/me` or `GET /api/v1/profile`) and confirm no `RUNNING` ingestion run was left stuck.

---

## 7. Migration Failure Rollback Strategy: Schema Rollback vs. Data Restoration

Operators must distinguish **schema rollback** from **database data restoration**; Prisma does **not** execute automatic down-migrations (`down.sql`).

### Schema Rollback (DDL Failure Before Commit or Non-Destructive Additive Failure)
Because PostgreSQL executes single-file Prisma migrations inside a transaction by default (unless disabled or partially committed externally):
- **Case 1 — Migration failed and rolled back cleanly inside PostgreSQL transaction:**
  1. Confirm database schema objects match the prior migration and inspect `_prisma_migrations` (`rolled_back_at` / `finished_at IS NULL`).
  2. Fix or revert the forward migration code in Git, mark the failed migration entry rolled back after verifying DDL did not apply:
     ```bash
     npm --prefix backend exec prisma migrate resolve --rolled-back "<failed_migration_name>"
     ```
  3. Re-deploy application code matching the prior schema.
- **Case 2 — Additive migration succeeded, but new application release has a bug:**
  - Often safest to leave harmless additive columns/indexes in place while rolling back application binaries, OR deploy a **new forward corrective migration** rather than editing already-applied migration SQL.

### Restoring Database Data (Destructive DDL / Bad Data Backfill / Partial Non-Transactional Change)
If a migration dropped columns/tables (`DROP TABLE`, `DROP COLUMN`), rewrote rows destructively, or corrupted data:
- **`prisma migrate resolve` CANNOT bring back lost rows or dropped data.**
- You **must** execute **Section 5 (Restoration Procedure)** using the Neon branch/PITR snapshot or pre-migration `pg_dump` archive recorded in Section 3, then run **Section 6 (Post-Restore Verification)** before reopening traffic.
