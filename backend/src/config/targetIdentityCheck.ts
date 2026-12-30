import { resolveMigrationDatabaseConfig } from './migrationDatabase.js';
import {
  createTestPrismaClient,
  defaultVerifyNeonControlPlaneIdentity,
  parsePostgresConnectionUrl,
  redactDatabaseErrorText,
} from './testDatabase.js';

export const EXPECTED_CORE_TABLES = [
  '_prisma_migrations',
  'User',
  'Profile',
  'ProfilePreference',
  'Education',
  'Skill',
  'Project',
  'Experience',
  'Achievement',
  'Interest',
  'ProfileLink',
  'ResearchWork',
  'LeadershipRole',
  'ExtracurricularActivity',
  'CompetitiveProgrammingProfile',
  'SourceDefinition',
  'IngestionRun',
  'Opportunity',
  'OpportunitySkill',
  'OpportunitySourceRecord',
  'OpportunityMatch',
  'MatchFanoutRequest',
  'MatchRecalculationJob',
  'MatchFallbackSuppression',
  'MatchSuppressionResetEvent',
  'MatchSuppressionState',
  'AiProviderBudgetState',
  'AiProviderRequestLease',
] as const;

export interface TargetDatabaseVerificationResult {
  pooledRedactedUrl: string;
  directRedactedUrl: string;
  endpointId: string;
  databaseName: string;
  neonBranchName: string | null;
  neonEndpointId: string | null;
  controlPlaneVerified: boolean;
  presentTablesCount: number;
  missingTables: string[];
  appliedMigrationsCount: number;
  failedMigrationsCount: number;
}

/**
 * Performs read-only identity, schema table presence, and migration status verification against
 * the target PostgreSQL database (`DATABASE_URL` + mandatory non-pooler `DIRECT_URL`), without
 * exposing secrets or mutating data.
 */
export async function verifyTargetDatabaseReadiness(
  env: NodeJS.ProcessEnv = process.env,
): Promise<TargetDatabaseVerificationResult> {
  const runtimeRaw = env.DATABASE_URL?.trim();
  if (!runtimeRaw) {
    throw new Error('DATABASE_URL is required for target verification.');
  }

  const pooledInfo = parsePostgresConnectionUrl(runtimeRaw, 'DATABASE_URL', 'DEV');
  const directConfig = resolveMigrationDatabaseConfig(env);

  if (pooledInfo.endpointId !== directConfig.endpointId) {
    throw new Error(
      `DATABASE_URL endpoint (${pooledInfo.endpointId}) does not match DIRECT_URL endpoint (${directConfig.endpointId}).`,
    );
  }
  if (pooledInfo.databaseName !== directConfig.databaseName) {
    throw new Error(
      `DATABASE_URL database (${pooledInfo.databaseName}) does not match DIRECT_URL database (${directConfig.databaseName}).`,
    );
  }

  const testRuntimeUrl = env.TEST_DATABASE_URL?.trim();
  if (testRuntimeUrl) {
    const testInfo = parsePostgresConnectionUrl(
      testRuntimeUrl,
      'TEST_DATABASE_URL',
      'TEST_DATABASE',
    );
    if (testInfo.endpointId === pooledInfo.endpointId) {
      throw new Error(
        `Safety block: target endpoint (${pooledInfo.endpointId}) matches TEST_DATABASE_URL endpoint.`,
      );
    }
  }

  let controlPlaneVerified = false;
  const expectedProjectId = env.TARGET_NEON_PROJECT_ID?.trim() || env.NEON_PROJECT_ID?.trim();
  const expectedProjectName = env.TARGET_NEON_PROJECT_NAME?.trim();
  const expectedBranchName = env.TARGET_NEON_BRANCH_NAME?.trim();
  const expectedBranchId = env.TARGET_NEON_BRANCH_ID?.trim();
  const neonApiKey = env.NEON_API_KEY?.trim();

  if (neonApiKey && expectedProjectId && expectedProjectName && expectedBranchName) {
    await defaultVerifyNeonControlPlaneIdentity({
      apiKey: neonApiKey,
      projectId: expectedProjectId,
      expectedProjectName,
      expectedBranchName,
      expectedBranchId,
      expectedEndpointId: directConfig.endpointId,
      devEndpointIds: [],
    });
    controlPlaneVerified = true;
  }

  const db = createTestPrismaClient(directConfig.directUrl);
  try {
    const gucRows = await db.$queryRaw<
      Array<{
        dbName: string | null;
        branchName: string | null;
        endpointId: string | null;
      }>
    >`
      SELECT
        current_database()::text AS "dbName",
        current_setting('neon.branch_name', true)::text AS "branchName",
        current_setting('neon.endpoint_id', true)::text AS "endpointId"
    `;
    const meta = gucRows[0];

    const tableRows = await db.$queryRaw<Array<{ tableName: string }>>`
      SELECT table_name::text AS "tableName"
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
    `;
    const tableSet = new Set(tableRows.map((row) => row.tableName));
    const missingTables = EXPECTED_CORE_TABLES.filter((tbl) => !tableSet.has(tbl));

    let appliedMigrationsCount = 0;
    let failedMigrationsCount = 0;
    if (tableSet.has('_prisma_migrations')) {
      const migRows = await db.$queryRaw<
        Array<{ appliedCount: number; failedCount: number }>
      >`
        SELECT
          COUNT(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)::int AS "appliedCount",
          COUNT(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL)::int AS "failedCount"
        FROM "_prisma_migrations"
      `;
      appliedMigrationsCount = migRows[0]?.appliedCount ?? 0;
      failedMigrationsCount = migRows[0]?.failedCount ?? 0;
    }

    return {
      pooledRedactedUrl: pooledInfo.redactedUrl,
      directRedactedUrl: directConfig.redactedUrl,
      endpointId: directConfig.endpointId,
      databaseName: meta?.dbName ?? directConfig.databaseName,
      neonBranchName: meta?.branchName || null,
      neonEndpointId: meta?.endpointId || null,
      controlPlaneVerified,
      presentTablesCount: tableSet.size,
      missingTables,
      appliedMigrationsCount,
      failedMigrationsCount,
    };
  } catch (error) {
    throw new Error(
      redactDatabaseErrorText(error, 'Failed read-only target database identity verification.'),
    );
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}
