import { PrismaNeon } from '@prisma/adapter-neon';
import { z } from 'zod';
import { PrismaClient } from '../generated/prisma/client.js';
import { AppError, BadRequestError, ForbiddenError } from '../utils/appError.js';

export const DEFAULT_EXPECTED_TEST_DB_NAME = 'neondb';
export const DEFAULT_EXPECTED_TEST_PROJECT_NAME = 'opportunity-scout';
export const DEFAULT_EXPECTED_TEST_BRANCH_NAME = 'aos-m3-6-1-test';
export const NEON_API_BASE_URL = 'https://console.neon.tech/api/v2';
export const DEFAULT_NEON_API_TIMEOUT_MS = 10_000;
const NEON_MAX_BRANCH_PAGES = 10;

export interface ParsedPostgresConnectionInfo {
  endpointId: string;
  hostname: string;
  databaseName: string;
  isPooledHost: boolean;
  redactedUrl: string;
}

export interface ValidatedTestDatabaseConfig {
  testDatabaseUrl: string;
  testDirectUrl: string;
  pooledInfo: ParsedPostgresConnectionInfo;
  directInfo: ParsedPostgresConnectionInfo;
  endpointId: string;
  databaseName: string;
  devEndpointIds: readonly string[];
}

export interface PostgresIdentityMetadata {
  databaseName: string | null;
  schemaName?: string | null;
  neonBranchName?: string | null;
  neonBranchId?: string | null;
  neonEndpointId?: string | null;
}

export type QueryTestDatabaseIdentityFn = (
  testDatabaseUrl: string,
) => Promise<PostgresIdentityMetadata>;

export interface ControlPlaneVerificationRequest {
  apiKey: string;
  projectId: string;
  expectedProjectName: string;
  expectedBranchName: string;
  expectedBranchId?: string;
  expectedEndpointId: string;
  devEndpointIds: readonly string[];
  timeoutMs?: number;
  fetchImpl?: NeonFetchLike;
}

export interface ControlPlaneVerificationResult {
  projectId: string;
  projectName: string;
  branchId: string;
  branchName: string;
  endpointId: string;
}

export type VerifyNeonControlPlaneFn = (
  request: ControlPlaneVerificationRequest,
) => Promise<ControlPlaneVerificationResult>;

export type NeonFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ValidateTestDatabaseConfigOptions {
  expectedDatabaseName?: string;
}

export interface VerifyTestDatabaseIdentityOptions {
  env?: NodeJS.ProcessEnv;
  expectedDatabaseName?: string;
  expectedProjectName?: string;
  expectedBranchName?: string;
  expectedProjectId?: string;
  expectedBranchId?: string;
  expectedEndpointId?: string;
  queryMetadata?: QueryTestDatabaseIdentityFn;
  verifyControlPlane?: VerifyNeonControlPlaneFn;
  neonFetchImpl?: NeonFetchLike;
  neonApiTimeoutMs?: number;
}

export interface VerifiedTestDatabaseIdentity {
  verified: true;
  verificationSource: 'postgres_gucs' | 'neon_control_plane';
  projectId: string | null;
  projectName: string | null;
  endpointId: string;
  databaseName: string;
  branchName: string;
  branchId: string | null;
  pooledRedactedUrl: string;
  directRedactedUrl: string;
  verifiedAt: Date;
}

export class TestDatabaseConfigurationError extends BadRequestError {
  constructor(message: string, code: string) {
    super(message, code);
  }
}

export class TestDatabaseVerificationError extends ForbiddenError {
  constructor(message: string, code: string) {
    super(message, code);
  }
}

const neonProjectResponseSchema = z
  .object({
    project: z
      .object({
        id: z.string().trim().min(1),
        name: z.string().trim().min(1),
      })
      .passthrough(),
  })
  .passthrough();

const neonBranchesResponseSchema = z
  .object({
    branches: z.array(
      z
        .object({
          id: z.string().trim().min(1),
          project_id: z.string().trim().min(1).optional(),
          name: z.string().trim().min(1),
        })
        .passthrough(),
    ),
    pagination: z
      .object({
        cursor: z.string().trim().min(1).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const neonEndpointsResponseSchema = z
  .object({
    endpoints: z.array(
      z
        .object({
          id: z.string().trim().min(1),
          project_id: z.string().trim().min(1).optional(),
          branch_id: z.string().trim().min(1),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const NEON_PROJECT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,120}$/;
export const NEON_BRANCH_ID_PATTERN = /^br-[a-z0-9-]+$/i;
export const NEON_ENDPOINT_ID_PATTERN = /^ep-[a-z0-9-]+$/i;

function redactSinglePostgresUrlToken(rawToken: string): string {
  const queryIdx = rawToken.indexOf('?');
  const hashIdx = rawToken.indexOf('#');
  const cutIdx =
    queryIdx >= 0 && hashIdx >= 0
      ? Math.min(queryIdx, hashIdx)
      : Math.max(queryIdx, hashIdx);

  const basePart = cutIdx >= 0 ? rawToken.slice(0, cutIdx) : rawToken;
  const schemeIdx = basePart.indexOf('://');
  if (schemeIdx < 0) {
    return '[redacted-postgres-url]';
  }

  const schemePrefix = basePart.slice(0, schemeIdx + 3);
  const authorityAndPath = basePart.slice(schemeIdx + 3);
  const lastAtIdx = authorityAndPath.lastIndexOf('@');
  const suffix = cutIdx >= 0 ? '?[REDACTED]' : '';

  if (lastAtIdx >= 0) {
    const hostAndPath = authorityAndPath.slice(lastAtIdx + 1);
    return `${schemePrefix}[REDACTED]@${hostAndPath}${suffix}`;
  }

  return `${schemePrefix}${authorityAndPath}${suffix}`;
}

/**
 * Removes embedded credentials, usernames, passwords, and query strings from a PostgreSQL URL.
 * Handles passwords containing special characters such as `/` and `@`.
 */
export function redactPostgresUrl(rawUrl: string | undefined | null): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return '[missing-url]';
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '[empty-url]';
  }

  // Strip embedded userinfo up to the last '@' before any query/fragment FIRST so unescaped
  // '/' or '@' characters inside passwords can never trick URL parsing into leaking secrets.
  let sanitizedForParse = trimmed;
  if (/^(?:postgres|postgresql):\/\//i.test(trimmed)) {
    const queryIdx = trimmed.indexOf('?');
    const hashIdx = trimmed.indexOf('#');
    const cutIdx =
      queryIdx >= 0 && hashIdx >= 0
        ? Math.min(queryIdx, hashIdx)
        : Math.max(queryIdx, hashIdx);
    const basePart = cutIdx >= 0 ? trimmed.slice(0, cutIdx) : trimmed;
    const schemeIdx = basePart.indexOf('://');
    const authorityAndPath = basePart.slice(schemeIdx + 3);
    const lastAtIdx = authorityAndPath.lastIndexOf('@');
    if (lastAtIdx >= 0) {
      sanitizedForParse = `${basePart.slice(0, schemeIdx + 3)}${authorityAndPath.slice(lastAtIdx + 1)}`;
    } else {
      sanitizedForParse = basePart;
    }
  }

  try {
    const parsed = new URL(sanitizedForParse);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
      return '[invalid-postgres-url]';
    }
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    const dbPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    return `${parsed.protocol}//${parsed.hostname}${portSuffix}${dbPath}`;
  } catch {
    if (/^(?:postgres|postgresql):\/\//i.test(trimmed)) {
      return redactSinglePostgresUrlToken(trimmed);
    }
    return '[invalid-postgres-url]';
  }
}

/**
 * Redacts PostgreSQL connection strings (including passwords with slashes/`@`), libpq
 * key-value credentials (`user=`, `password=`, etc.), Bearer tokens, and query parameters.
 */
export function redactDatabaseErrorText(
  error: unknown,
  fallback = 'Database error occurred.',
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : fallback;

  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }

  return trimmed
    .replace(/(?:postgres|postgresql):\/\/[^\s"'`<>]+/gi, (matchedUrl) =>
      redactSinglePostgresUrlToken(matchedUrl),
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /\b(user(?:name)?|sslpassword|password|passwd|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|token|secret|credential|authorization|cookie)\b(\s*[:=]\s*)(?:'[^']*'|"[^"]*"|[^\s&;,)"']+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\?[^\s"'`)]+/g, '?[REDACTED]');
}

function isNeonPooledHostname(hostname: string): boolean {
  const firstLabel = hostname.split('.')[0] ?? '';
  return /-pooler$/i.test(firstLabel);
}

function extractNeonEndpointId(hostname: string): string {
  const normalized = hostname.trim().toLowerCase();
  const firstLabel = normalized.split('.')[0] ?? '';
  return firstLabel.replace(/-pooler$/i, '');
}

/**
 * Parses and validates a PostgreSQL URL without exposing embedded credentials.
 */
export function parsePostgresConnectionUrl(
  rawUrl: string | undefined,
  envVarName: string,
  requiredCodePrefix: 'TEST_DATABASE' | 'TEST_DIRECT' | 'DEV',
): ParsedPostgresConnectionInfo {
  if (rawUrl === undefined) {
    throw new TestDatabaseConfigurationError(
      `${envVarName} is required and must be set explicitly.`,
      `MISSING_${requiredCodePrefix}_URL`,
    );
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new TestDatabaseConfigurationError(
      `${envVarName} must not be empty.`,
      `EMPTY_${requiredCodePrefix}_URL`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TestDatabaseConfigurationError(
      `${envVarName} is not a valid PostgreSQL connection URL.`,
      `INVALID_${requiredCodePrefix}_URL`,
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new TestDatabaseConfigurationError(
      `${envVarName} must use the postgresql:// or postgres:// scheme.`,
      `INVALID_${requiredCodePrefix}_URL`,
    );
  }

  const hostname = parsed.hostname.trim().toLowerCase();
  if (!hostname) {
    throw new TestDatabaseConfigurationError(
      `${envVarName} must specify a valid database hostname.`,
      `INVALID_${requiredCodePrefix}_URL`,
    );
  }

  const databaseName = parsed.pathname.replace(/^\/+/, '').trim();
  if (!databaseName || databaseName.includes('/')) {
    throw new TestDatabaseConfigurationError(
      `${envVarName} must specify a valid single database name in the path.`,
      `INVALID_${requiredCodePrefix}_URL`,
    );
  }

  const isPooledHost = isNeonPooledHostname(hostname);
  const endpointId = extractNeonEndpointId(hostname);
  if (!endpointId) {
    throw new TestDatabaseConfigurationError(
      `${envVarName} could not derive a valid endpoint identifier from hostname "${hostname}".`,
      `INVALID_${requiredCodePrefix}_URL`,
    );
  }

  return {
    endpointId,
    hostname,
    databaseName,
    isPooledHost,
    redactedUrl: redactPostgresUrl(trimmed),
  };
}

function collectRequiredDevEndpointIds(env: NodeJS.ProcessEnv): string[] {
  const endpointIds = new Set<string>();
  const rawDatabaseUrl = env.DATABASE_URL;
  const rawDirectUrl = env.DIRECT_URL;

  const hasDatabaseUrl = typeof rawDatabaseUrl === 'string' && rawDatabaseUrl.trim().length > 0;
  const hasDirectUrl = typeof rawDirectUrl === 'string' && rawDirectUrl.trim().length > 0;

  if (!hasDatabaseUrl && !hasDirectUrl) {
    throw new TestDatabaseVerificationError(
      'Development database endpoint identity (DATABASE_URL or DIRECT_URL) is required so test/development isolation can be verified fail-closed.',
      'MISSING_DEV_DATABASE_IDENTITY',
    );
  }

  if (hasDatabaseUrl) {
    endpointIds.add(parsePostgresConnectionUrl(rawDatabaseUrl, 'DATABASE_URL', 'DEV').endpointId);
  }
  if (hasDirectUrl) {
    endpointIds.add(parsePostgresConnectionUrl(rawDirectUrl, 'DIRECT_URL', 'DEV').endpointId);
  }

  return Array.from(endpointIds);
}

/**
 * Loads and validates dedicated integration-test URLs strictly from `TEST_DATABASE_URL` and
 * `TEST_DIRECT_URL`. Never falls back to `DATABASE_URL` or `DIRECT_URL`, and requires
 * development endpoint identity so collision checks cannot be silently bypassed.
 */
export function resolveTestDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ValidateTestDatabaseConfigOptions = {},
): ValidatedTestDatabaseConfig {
  const expectedDatabaseName =
    options.expectedDatabaseName ?? DEFAULT_EXPECTED_TEST_DB_NAME;

  const pooledInfo = parsePostgresConnectionUrl(
    env.TEST_DATABASE_URL,
    'TEST_DATABASE_URL',
    'TEST_DATABASE',
  );
  const directInfo = parsePostgresConnectionUrl(
    env.TEST_DIRECT_URL,
    'TEST_DIRECT_URL',
    'TEST_DIRECT',
  );

  if (!pooledInfo.isPooledHost) {
    throw new TestDatabaseConfigurationError(
      `TEST_DATABASE_URL must target a Neon pooled (-pooler) hostname (${pooledInfo.redactedUrl}).`,
      'TEST_DATABASE_URL_NOT_POOLED',
    );
  }

  if (directInfo.isPooledHost) {
    throw new TestDatabaseConfigurationError(
      `TEST_DIRECT_URL must target a non-pooled direct Neon hostname (${directInfo.redactedUrl}).`,
      'TEST_DIRECT_URL_MUST_BE_DIRECT',
    );
  }

  if (pooledInfo.endpointId !== directInfo.endpointId) {
    throw new TestDatabaseConfigurationError(
      `TEST_DATABASE_URL (${pooledInfo.endpointId}) and TEST_DIRECT_URL (${directInfo.endpointId}) must identify the same Neon endpoint.`,
      'TEST_URL_ENDPOINT_MISMATCH',
    );
  }

  if (pooledInfo.databaseName !== directInfo.databaseName) {
    throw new TestDatabaseConfigurationError(
      `TEST_DATABASE_URL database "${pooledInfo.databaseName}" must match TEST_DIRECT_URL database "${directInfo.databaseName}".`,
      'TEST_URL_DATABASE_MISMATCH',
    );
  }

  if (pooledInfo.databaseName !== expectedDatabaseName) {
    throw new TestDatabaseConfigurationError(
      `Test database must be "${expectedDatabaseName}", but configuration targets "${pooledInfo.databaseName}".`,
      'TEST_DATABASE_NAME_MISMATCH',
    );
  }

  const devEndpointIds = collectRequiredDevEndpointIds(env);
  if (
    devEndpointIds.includes(pooledInfo.endpointId) ||
    devEndpointIds.includes(directInfo.endpointId)
  ) {
    throw new TestDatabaseVerificationError(
      `Refusing test database configuration: endpoint "${pooledInfo.endpointId}" matches the configured development database.`,
      'TEST_DEV_ENDPOINT_COLLISION',
    );
  }

  return {
    testDatabaseUrl: env.TEST_DATABASE_URL!.trim(),
    testDirectUrl: env.TEST_DIRECT_URL!.trim(),
    pooledInfo,
    directInfo,
    endpointId: pooledInfo.endpointId,
    databaseName: pooledInfo.databaseName,
    devEndpointIds,
  };
}

function isIntegrationTestOptInEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.INTEGRATION_TEST_DB_ENABLED?.trim().toLowerCase() === 'true';
}

function resolveOptionalProjectNameExpectation(
  env: NodeJS.ProcessEnv,
  explicitName?: string,
): string {
  if (env.TEST_DB_EXPECTED_PROJECT_NAME !== undefined) {
    const envTrimmed = env.TEST_DB_EXPECTED_PROJECT_NAME.trim();
    if (!envTrimmed) {
      throw new TestDatabaseConfigurationError(
        'TEST_DB_EXPECTED_PROJECT_NAME must not be empty when set.',
        'INVALID_TEST_DB_EXPECTED_PROJECT_NAME',
      );
    }
    if (explicitName !== undefined && explicitName.trim() !== envTrimmed) {
      throw new TestDatabaseVerificationError(
        `Configured TEST_DB_EXPECTED_PROJECT_NAME ("${envTrimmed}") does not match expected project "${explicitName.trim()}".`,
        'NEON_PROJECT_MISMATCH',
      );
    }
    return envTrimmed;
  }

  return explicitName?.trim() || DEFAULT_EXPECTED_TEST_PROJECT_NAME;
}

function resolveOptionalBranchIdExpectation(
  env: NodeJS.ProcessEnv,
  explicitBranchId?: string,
): string | undefined {
  let envBranchId: string | undefined;
  if (env.TEST_DB_EXPECTED_BRANCH_ID !== undefined) {
    const trimmed = env.TEST_DB_EXPECTED_BRANCH_ID.trim();
    if (!trimmed || !NEON_BRANCH_ID_PATTERN.test(trimmed)) {
      throw new TestDatabaseConfigurationError(
        'TEST_DB_EXPECTED_BRANCH_ID is invalid (expected br-[a-z0-9-]+).',
        'INVALID_TEST_DB_EXPECTED_BRANCH_ID',
      );
    }
    envBranchId = trimmed;
  }

  let optBranchId: string | undefined;
  if (explicitBranchId !== undefined) {
    const trimmed = explicitBranchId.trim();
    if (!trimmed || !NEON_BRANCH_ID_PATTERN.test(trimmed)) {
      throw new TestDatabaseConfigurationError(
        'expectedBranchId is invalid (expected br-[a-z0-9-]+).',
        'INVALID_TEST_DB_EXPECTED_BRANCH_ID',
      );
    }
    optBranchId = trimmed;
  }

  if (envBranchId && optBranchId && envBranchId !== optBranchId) {
    throw new TestDatabaseVerificationError(
      `Configured TEST_DB_EXPECTED_BRANCH_ID ("${envBranchId}") does not match expected branch ID "${optBranchId}".`,
      'TEST_DB_BRANCH_MISMATCH',
    );
  }

  return optBranchId ?? envBranchId;
}

function resolveOptionalEndpointIdExpectation(
  env: NodeJS.ProcessEnv,
  explicitEndpointId?: string,
): string | undefined {
  let envEndpointId: string | undefined;
  if (env.TEST_DB_EXPECTED_ENDPOINT_ID !== undefined) {
    const trimmed = env.TEST_DB_EXPECTED_ENDPOINT_ID.trim().toLowerCase();
    if (!trimmed || !NEON_ENDPOINT_ID_PATTERN.test(trimmed)) {
      throw new TestDatabaseConfigurationError(
        'TEST_DB_EXPECTED_ENDPOINT_ID is invalid (expected ep-[a-z0-9-]+).',
        'INVALID_TEST_DB_EXPECTED_ENDPOINT_ID',
      );
    }
    envEndpointId = trimmed;
  }

  let optEndpointId: string | undefined;
  if (explicitEndpointId !== undefined) {
    const trimmed = explicitEndpointId.trim().toLowerCase();
    if (!trimmed || !NEON_ENDPOINT_ID_PATTERN.test(trimmed)) {
      throw new TestDatabaseConfigurationError(
        'expectedEndpointId is invalid (expected ep-[a-z0-9-]+).',
        'INVALID_TEST_DB_EXPECTED_ENDPOINT_ID',
      );
    }
    optEndpointId = trimmed;
  }

  if (envEndpointId && optEndpointId && envEndpointId !== optEndpointId) {
    throw new TestDatabaseVerificationError(
      `Configured TEST_DB_EXPECTED_ENDPOINT_ID ("${envEndpointId}") does not match expected endpoint ID "${optEndpointId}".`,
      'TEST_DB_ENDPOINT_MISMATCH',
    );
  }

  return optEndpointId ?? envEndpointId;
}

function resolveOptionalExpectedProjectId(
  env: NodeJS.ProcessEnv,
  explicitProjectId?: string,
): string | undefined {
  let envProjectId: string | undefined;
  if (env.TEST_DB_NEON_PROJECT_ID !== undefined) {
    const trimmed = env.TEST_DB_NEON_PROJECT_ID.trim();
    if (!trimmed || !NEON_PROJECT_ID_PATTERN.test(trimmed)) {
      throw new TestDatabaseConfigurationError(
        'TEST_DB_NEON_PROJECT_ID format is invalid (expected [a-zA-Z0-9_-]).',
        'INVALID_TEST_DB_NEON_PROJECT_ID',
      );
    }
    envProjectId = trimmed;
  }

  let optProjectId: string | undefined;
  if (explicitProjectId !== undefined) {
    const trimmed = explicitProjectId.trim();
    if (!trimmed || !NEON_PROJECT_ID_PATTERN.test(trimmed)) {
      throw new TestDatabaseConfigurationError(
        'expectedProjectId format is invalid (expected [a-zA-Z0-9_-]).',
        'INVALID_TEST_DB_NEON_PROJECT_ID',
      );
    }
    optProjectId = trimmed;
  }

  if (envProjectId && optProjectId && envProjectId !== optProjectId) {
    throw new TestDatabaseVerificationError(
      `Configured TEST_DB_NEON_PROJECT_ID ("${envProjectId}") does not match expected project ID "${optProjectId}".`,
      'NEON_PROJECT_MISMATCH',
    );
  }

  return optProjectId ?? envProjectId;
}

function resolveNeonControlPlaneCredentials(
  env: NodeJS.ProcessEnv,
  explicitProjectId?: string,
): {
  apiKey: string;
  projectId: string;
} {
  const apiKey = env.NEON_API_KEY?.trim() ?? '';
  const testProjectId = resolveOptionalExpectedProjectId(env, explicitProjectId);
  const projectId = testProjectId ?? env.NEON_PROJECT_ID?.trim() ?? '';

  if (!apiKey || /\s/.test(apiKey)) {
    throw new TestDatabaseVerificationError(
      'Authoritative Neon branch/endpoint verification requires a valid NEON_API_KEY.',
      'NEON_CONTROL_PLANE_CONFIG_REQUIRED',
    );
  }

  if (!projectId || !NEON_PROJECT_ID_PATTERN.test(projectId)) {
    throw new TestDatabaseVerificationError(
      'Authoritative Neon branch/endpoint verification requires a valid TEST_DB_NEON_PROJECT_ID or NEON_PROJECT_ID matching [a-zA-Z0-9_-].',
      'NEON_CONTROL_PLANE_CONFIG_REQUIRED',
    );
  }

  return { apiKey, projectId };
}

async function fetchNeonApiJson<T>(
  url: string,
  apiKey: string,
  schema: z.ZodType<T>,
  timeoutMs: number,
  fetchImpl: NeonFetchLike,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    throw new TestDatabaseVerificationError(
      isAbort
        ? `Neon Control Plane verification request timed out after ${timeoutMs}ms.`
        : `Neon Control Plane verification request failed (${redactDatabaseErrorText(error)}).`,
      isAbort ? 'NEON_CONTROL_PLANE_TIMEOUT' : 'NEON_CONTROL_PLANE_UNREACHABLE',
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new TestDatabaseVerificationError(
      `Neon Control Plane API rejected verification request with HTTP ${response.status}.`,
      'NEON_CONTROL_PLANE_HTTP_ERROR',
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new TestDatabaseVerificationError(
      'Neon Control Plane API returned malformed JSON during identity verification.',
      'NEON_CONTROL_PLANE_INVALID_RESPONSE',
    );
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new TestDatabaseVerificationError(
      'Neon Control Plane API returned an unexpected response structure during identity verification.',
      'NEON_CONTROL_PLANE_INVALID_RESPONSE',
    );
  }

  return parsed.data;
}

/**
 * Authoritative, read-only Neon Control Plane API v2 verifier establishing:
 * 1. `project.id` exists and `project.name === expectedProjectName`
 * 2. Exactly one branch exists in that project with `branch.name === expectedBranchName`
 * 3. `expectedEndpointId` belongs to that branch (and does not match any dev endpoint).
 */
export async function defaultVerifyNeonControlPlaneIdentity(
  request: ControlPlaneVerificationRequest,
): Promise<ControlPlaneVerificationResult> {
  const fetchImpl = request.fetchImpl ?? (globalThis.fetch as NeonFetchLike);
  const timeoutMs = request.timeoutMs ?? DEFAULT_NEON_API_TIMEOUT_MS;
  const encodedProjectId = encodeURIComponent(request.projectId);

  const projectData = await fetchNeonApiJson(
    `${NEON_API_BASE_URL}/projects/${encodedProjectId}`,
    request.apiKey,
    neonProjectResponseSchema,
    timeoutMs,
    fetchImpl,
  );

  if (
    projectData.project.id !== request.projectId ||
    projectData.project.name !== request.expectedProjectName
  ) {
    throw new TestDatabaseVerificationError(
      `Neon project "${projectData.project.name}" (${projectData.project.id}) does not match expected project "${request.expectedProjectName}".`,
      'NEON_PROJECT_MISMATCH',
    );
  }

  const matchingBranches: Array<{ id: string; name: string }> = [];
  let cursor: string | undefined;

  for (let page = 0; page < NEON_MAX_BRANCH_PAGES; page += 1) {
    const branchesUrl = new URL(`${NEON_API_BASE_URL}/projects/${encodedProjectId}/branches`);
    if (cursor) {
      branchesUrl.searchParams.set('cursor', cursor);
    }

    const branchesData = await fetchNeonApiJson(
      branchesUrl.toString(),
      request.apiKey,
      neonBranchesResponseSchema,
      timeoutMs,
      fetchImpl,
    );

    for (const branch of branchesData.branches) {
      if (branch.project_id && branch.project_id !== request.projectId) {
        continue;
      }
      if (branch.name === request.expectedBranchName) {
        matchingBranches.push({ id: branch.id, name: branch.name });
      }
    }

    const nextCursor = branchesData.pagination?.cursor;
    if (!nextCursor || nextCursor === cursor) {
      break;
    }
    cursor = nextCursor;
  }

  if (matchingBranches.length === 0) {
    throw new TestDatabaseVerificationError(
      `Neon branch "${request.expectedBranchName}" was not found in project "${request.expectedProjectName}".`,
      'TEST_DB_BRANCH_NOT_FOUND',
    );
  }

  if (matchingBranches.length > 1) {
    throw new TestDatabaseVerificationError(
      `Neon branch lookup for "${request.expectedBranchName}" returned ${matchingBranches.length} ambiguous branches.`,
      'NEON_AMBIGUOUS_BRANCH',
    );
  }

  const targetBranch = matchingBranches[0]!;
  if (request.expectedBranchId && targetBranch.id !== request.expectedBranchId) {
    throw new TestDatabaseVerificationError(
      `Neon branch "${request.expectedBranchName}" resolved to "${targetBranch.id}", which does not match expected branch ID "${request.expectedBranchId}".`,
      'TEST_DB_BRANCH_MISMATCH',
    );
  }
  const endpointsData = await fetchNeonApiJson(
    `${NEON_API_BASE_URL}/projects/${encodedProjectId}/branches/${encodeURIComponent(targetBranch.id)}/endpoints`,
    request.apiKey,
    neonEndpointsResponseSchema,
    timeoutMs,
    fetchImpl,
  );

  for (const endpoint of endpointsData.endpoints) {
    if (request.devEndpointIds.includes(endpoint.id.toLowerCase())) {
      throw new TestDatabaseVerificationError(
        `Branch "${targetBranch.name}" includes development endpoint "${endpoint.id}"; refusing test writes.`,
        'TEST_DEV_ENDPOINT_COLLISION',
      );
    }
  }

  const matchedEndpoint = endpointsData.endpoints.find(
    (ep) =>
      ep.id.toLowerCase() === request.expectedEndpointId.toLowerCase() &&
      ep.branch_id === targetBranch.id &&
      (!ep.project_id || ep.project_id === request.projectId),
  );

  if (!matchedEndpoint) {
    throw new TestDatabaseVerificationError(
      `Neon endpoint "${request.expectedEndpointId}" does not belong to branch "${request.expectedBranchName}" (${targetBranch.id}) in project "${request.expectedProjectName}".`,
      'TEST_DB_ENDPOINT_BRANCH_MISMATCH',
    );
  }

  return {
    projectId: projectData.project.id,
    projectName: projectData.project.name,
    branchId: targetBranch.id,
    branchName: targetBranch.name,
    endpointId: matchedEndpoint.id.toLowerCase(),
  };
}

export function createTestPrismaClient(connectionString: string): PrismaClient {
  const adapter = new PrismaNeon(
    {
      connectionString,
      connectionTimeoutMillis: 15000,
    },
    {
      onPoolError: (err) => {
        console.error(`[test-neon-pool] ${redactDatabaseErrorText(err)}`);
      },
      onConnectionError: (err) => {
        console.error(`[test-neon-connection] ${redactDatabaseErrorText(err)}`);
      },
    },
  );
  return new PrismaClient({ adapter });
}

async function defaultQueryPostgresIdentity(
  testDatabaseUrl: string,
): Promise<PostgresIdentityMetadata> {
  const client = createTestPrismaClient(testDatabaseUrl);
  try {
    const rows = await client.$queryRaw<
      Array<{
        database_name: string | null;
        schema_name: string | null;
        neon_branch_name: string | null;
        neon_branch_id: string | null;
        neon_endpoint_id: string | null;
      }>
    >`
      SELECT
        current_database()::text AS database_name,
        current_schema()::text AS schema_name,
        current_setting('neon.branch_name', true) AS neon_branch_name,
        current_setting('neon.branch_id', true) AS neon_branch_id,
        current_setting('neon.endpoint_id', true) AS neon_endpoint_id
    `;
    const first = rows[0];
    return {
      databaseName: first?.database_name ?? null,
      schemaName: first?.schema_name ?? null,
      neonBranchName: first?.neon_branch_name ?? null,
      neonBranchId: first?.neon_branch_id ?? null,
      neonEndpointId: first?.neon_endpoint_id ?? null,
    };
  } catch (error) {
    throw new TestDatabaseVerificationError(
      `Failed to connect and query test database identity (${redactDatabaseErrorText(error)}).`,
      'TEST_DB_CONNECTION_FAILED',
    );
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * Fail-closed database identity verification gate required before integration-test writes.
 *
 * Trust model:
 * - Never accepts untrusted caller-supplied branch strings/objects.
 * - Requires explicit `INTEGRATION_TEST_DB_ENABLED=true` opt-in, valid isolated pooled/direct URLs,
 *   dev endpoint separation, and verified PostgreSQL `current_database()`.
 * - Validates both PostgreSQL `neon.branch_name` and `neon.endpoint_id` when both are provided.
 * - Whenever either runtime GUC is absent/null, requires authoritative Neon Control Plane API
 *   verification (`NEON_API_KEY` + `NEON_PROJECT_ID`) proving project -> branch -> endpoint ownership.
 */
export async function verifyTestDatabaseIdentity(
  options: VerifyTestDatabaseIdentityOptions = {},
): Promise<{ config: ValidatedTestDatabaseConfig; identity: VerifiedTestDatabaseIdentity }> {
  const env = options.env ?? process.env;
  const expectedDatabaseName =
    options.expectedDatabaseName ?? DEFAULT_EXPECTED_TEST_DB_NAME;
  const expectedProjectName = resolveOptionalProjectNameExpectation(
    env,
    options.expectedProjectName,
  );
  const expectedBranchName =
    options.expectedBranchName ?? DEFAULT_EXPECTED_TEST_BRANCH_NAME;
  const expectedProjectId = resolveOptionalExpectedProjectId(env, options.expectedProjectId);
  const expectedBranchId = resolveOptionalBranchIdExpectation(env, options.expectedBranchId);
  const expectedEndpointId = resolveOptionalEndpointIdExpectation(
    env,
    options.expectedEndpointId,
  );

  if (!isIntegrationTestOptInEnabled(env)) {
    throw new TestDatabaseVerificationError(
      'Explicit opt-in is required: set INTEGRATION_TEST_DB_ENABLED=true before running live integration test database writes.',
      'INTEGRATION_TEST_DB_OPT_IN_REQUIRED',
    );
  }

  const config = resolveTestDatabaseConfig(env, { expectedDatabaseName });
  if (expectedEndpointId) {
    if (config.devEndpointIds.includes(expectedEndpointId)) {
      throw new TestDatabaseVerificationError(
        `Configured TEST_DB_EXPECTED_ENDPOINT_ID ("${expectedEndpointId}") matches development database; writes refused.`,
        'TEST_DEV_ENDPOINT_COLLISION',
      );
    }
    if (expectedEndpointId !== config.endpointId) {
      throw new TestDatabaseVerificationError(
        `Test database URLs target endpoint "${config.endpointId}", which does not match expected "${expectedEndpointId}".`,
        'TEST_DB_ENDPOINT_MISMATCH',
      );
    }
  }
  const queryMetadata = options.queryMetadata ?? defaultQueryPostgresIdentity;

  let metadata: PostgresIdentityMetadata;
  try {
    metadata = await queryMetadata(config.testDatabaseUrl);
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new TestDatabaseVerificationError(
      `Test database identity verification failed: ${redactDatabaseErrorText(error)}`,
      'TEST_DB_CONNECTION_FAILED',
    );
  }

  if (!metadata.databaseName || metadata.databaseName !== expectedDatabaseName) {
    throw new TestDatabaseVerificationError(
      `Connected database "${metadata.databaseName ?? 'unknown'}" does not match expected "${expectedDatabaseName}".`,
      'TEST_DB_DATABASE_MISMATCH',
    );
  }

  const runtimeBranchName = metadata.neonBranchName?.trim() ?? '';
  const runtimeEndpointId = metadata.neonEndpointId?.trim().toLowerCase() ?? '';
  const runtimeBranchId = metadata.neonBranchId?.trim() || null;

  if (runtimeEndpointId.length > 0) {
    if (runtimeEndpointId !== config.endpointId) {
      throw new TestDatabaseVerificationError(
        `Connected Neon endpoint "${runtimeEndpointId}" does not match validated endpoint "${config.endpointId}".`,
        'TEST_DB_ENDPOINT_MISMATCH',
      );
    }
    if (config.devEndpointIds.includes(runtimeEndpointId)) {
      throw new TestDatabaseVerificationError(
        `Connected Neon endpoint "${runtimeEndpointId}" matches development database; writes refused.`,
        'TEST_DEV_ENDPOINT_COLLISION',
      );
    }
  }

  if (runtimeBranchName.length > 0 && runtimeBranchName !== expectedBranchName) {
    throw new TestDatabaseVerificationError(
      `Connected Neon branch "${runtimeBranchName}" does not match expected test branch "${expectedBranchName}".`,
      'TEST_DB_BRANCH_MISMATCH',
    );
  }

  if (expectedBranchId && runtimeBranchId && runtimeBranchId !== expectedBranchId) {
    throw new TestDatabaseVerificationError(
      `Connected Neon branch ID "${runtimeBranchId}" does not match expected test branch ID "${expectedBranchId}".`,
      'TEST_DB_BRANCH_MISMATCH',
    );
  }

  // Both runtime PG GUCs present and no unverified project/branch ID expectations -> establish from PG GUCs.
  const canTrustPostgresGucsOnly =
    runtimeBranchName.length > 0 &&
    runtimeEndpointId.length > 0 &&
    !expectedProjectId &&
    (!expectedBranchId || runtimeBranchId === expectedBranchId);

  if (canTrustPostgresGucsOnly) {
    return {
      config,
      identity: {
        verified: true,
        verificationSource: 'postgres_gucs',
        projectId: null,
        projectName: null,
        endpointId: runtimeEndpointId,
        databaseName: metadata.databaseName,
        branchName: runtimeBranchName,
        branchId: runtimeBranchId,
        pooledRedactedUrl: config.pooledInfo.redactedUrl,
        directRedactedUrl: config.directInfo.redactedUrl,
        verifiedAt: new Date(),
      },
    };
  }

  // Either runtime branch/endpoint metadata is unavailable or explicit project/branch ID verification is configured.
  const { apiKey, projectId } = resolveNeonControlPlaneCredentials(env, expectedProjectId);
  const controlPlaneVerifier =
    options.verifyControlPlane ?? defaultVerifyNeonControlPlaneIdentity;

  const controlPlaneIdentity = await controlPlaneVerifier({
    apiKey,
    projectId,
    expectedProjectName,
    expectedBranchName,
    expectedBranchId,
    expectedEndpointId: expectedEndpointId ?? config.endpointId,
    devEndpointIds: config.devEndpointIds,
    timeoutMs: options.neonApiTimeoutMs,
    fetchImpl: options.neonFetchImpl,
  });

  if (expectedBranchId && controlPlaneIdentity.branchId !== expectedBranchId) {
    throw new TestDatabaseVerificationError(
      `Neon Control Plane branch ID "${controlPlaneIdentity.branchId}" does not match expected branch ID "${expectedBranchId}".`,
      'TEST_DB_BRANCH_MISMATCH',
    );
  }

  if (expectedEndpointId && controlPlaneIdentity.endpointId !== expectedEndpointId) {
    throw new TestDatabaseVerificationError(
      `Neon Control Plane endpoint ID "${controlPlaneIdentity.endpointId}" does not match expected endpoint ID "${expectedEndpointId}".`,
      'TEST_DB_ENDPOINT_MISMATCH',
    );
  }

  if (
    runtimeBranchId &&
    controlPlaneIdentity.branchId &&
    runtimeBranchId !== controlPlaneIdentity.branchId
  ) {
    throw new TestDatabaseVerificationError(
      `PostgreSQL branch ID "${runtimeBranchId}" does not match Neon Control Plane branch ID "${controlPlaneIdentity.branchId}".`,
      'TEST_DB_BRANCH_MISMATCH',
    );
  }

  return {
    config,
    identity: {
      verified: true,
      verificationSource: 'neon_control_plane',
      projectId: controlPlaneIdentity.projectId,
      projectName: controlPlaneIdentity.projectName,
      endpointId: controlPlaneIdentity.endpointId,
      databaseName: metadata.databaseName,
      branchName: controlPlaneIdentity.branchName,
      branchId: controlPlaneIdentity.branchId,
      pooledRedactedUrl: config.pooledInfo.redactedUrl,
      directRedactedUrl: config.directInfo.redactedUrl,
      verifiedAt: new Date(),
    },
  };
}

/**
 * Guarded execution wrapper: verifies test DB identity (fail-closed) BEFORE invoking `action`,
 * ensuring failed verification prevents client instantiation and database writes.
 */
export async function runWithVerifiedTestDatabase<T>(
  action: (ctx: {
    client: PrismaClient;
    identity: VerifiedTestDatabaseIdentity;
    config: ValidatedTestDatabaseConfig;
  }) => Promise<T>,
  options: VerifyTestDatabaseIdentityOptions & {
    createClient?: (connectionString: string) => PrismaClient;
  } = {},
): Promise<T> {
  const { config, identity } = await verifyTestDatabaseIdentity(options);
  const clientFactory = options.createClient ?? createTestPrismaClient;
  const client = clientFactory(config.testDatabaseUrl);

  try {
    return await action({ client, identity, config });
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}
