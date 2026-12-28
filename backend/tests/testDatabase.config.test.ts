import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateEnv } from '../src/config/env.js';
import {
  defaultVerifyNeonControlPlaneIdentity,
  type NeonFetchLike,
  parsePostgresConnectionUrl,
  redactDatabaseErrorText,
  redactPostgresUrl,
  resolveTestDatabaseConfig,
  runWithVerifiedTestDatabase,
  TestDatabaseConfigurationError,
  TestDatabaseVerificationError,
  verifyTestDatabaseIdentity,
} from '../src/config/testDatabase.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';

const MOCK_DEV_POOLED =
  'postgresql://devUser:devSecretPassword123@ep-dev-mock-001-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
const MOCK_DEV_DIRECT =
  'postgresql://devUser:devSecretPassword123@ep-dev-mock-001.us-east-2.aws.neon.tech/neondb?sslmode=require';

const MOCK_TEST_POOLED =
  'postgresql://testUser:testSecretPassword999@ep-test-mock-002-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
const MOCK_TEST_DIRECT =
  'postgresql://testUser:testSecretPassword999@ep-test-mock-002.us-east-2.aws.neon.tech/neondb?sslmode=require';

const MOCK_NEON_API_KEY = 'napi_mock_super_secret_token_do_not_expose_12345';
const MOCK_NEON_PROJECT_ID = 'proj-mock-opp-scout-01';

function makeEnv(overrides: Partial<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    DATABASE_URL: MOCK_DEV_POOLED,
    DIRECT_URL: MOCK_DEV_DIRECT,
    TEST_DATABASE_URL: MOCK_TEST_POOLED,
    TEST_DIRECT_URL: MOCK_TEST_DIRECT,
    INTEGRATION_TEST_DB_ENABLED: 'true',
    NEON_API_KEY: MOCK_NEON_API_KEY,
    NEON_PROJECT_ID: MOCK_NEON_PROJECT_ID,
  };

  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  return base;
}

function createMockNeonFetch(options?: {
  projectName?: string;
  branches?: Array<{ id: string; project_id: string; name: string }>;
  endpoints?: Array<{ id: string; project_id: string; branch_id: string }>;
  status?: number;
  malformedJson?: boolean;
}): NeonFetchLike {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const authHeader = new Headers(init?.headers).get('Authorization');
    expect(authHeader).toBe(`Bearer ${MOCK_NEON_API_KEY}`);

    if (options?.status && options.status >= 400) {
      return new Response(
        JSON.stringify({
          code: 'UNAUTHORIZED',
          message: `Denied for token ${MOCK_NEON_API_KEY}`,
        }),
        { status: options.status, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (options?.malformedJson) {
      return new Response('{bad-json', { status: 200 });
    }

    const url = String(input);
    if (url.endsWith(`/projects/${MOCK_NEON_PROJECT_ID}`)) {
      return new Response(
        JSON.stringify({
          project: {
            id: MOCK_NEON_PROJECT_ID,
            name: options?.projectName ?? 'opportunity-scout',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes(`/projects/${MOCK_NEON_PROJECT_ID}/branches/br-test/endpoints`)) {
      return new Response(
        JSON.stringify({
          endpoints: options?.endpoints ?? [
            {
              id: 'ep-test-mock-002',
              project_id: MOCK_NEON_PROJECT_ID,
              branch_id: 'br-test',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes(`/projects/${MOCK_NEON_PROJECT_ID}/branches`)) {
      return new Response(
        JSON.stringify({
          branches: options?.branches ?? [
            { id: 'br-main', project_id: MOCK_NEON_PROJECT_ID, name: 'main' },
            { id: 'br-test', project_id: MOCK_NEON_PROJECT_ID, name: 'aos-m3-6-1-test' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ unexpectedUrl: url }), { status: 404 });
  }) as unknown as NeonFetchLike;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('M3.6.0 & M3.6.0.1 — Hardened Isolated Test Database Configuration & Identity Gate', () => {
  it('1-3. rejects missing or empty TEST_DATABASE_URL / TEST_DIRECT_URL without falling back to development URLs', () => {
    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DATABASE_URL: undefined })),
    ).toThrowError(TestDatabaseConfigurationError);

    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DATABASE_URL: undefined })),
    ).toThrowError(/TEST_DATABASE_URL is required/);

    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DIRECT_URL: undefined })),
    ).toThrowError(/TEST_DIRECT_URL is required/);

    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DATABASE_URL: '   ' })),
    ).toThrowError(/TEST_DATABASE_URL must not be empty/);

    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DIRECT_URL: '' })),
    ).toThrowError(/TEST_DIRECT_URL must not be empty/);

    // Application env config remains unchanged and uses DATABASE_URL independently
    const appEnv = validateEnv({
      DATABASE_URL: MOCK_DEV_POOLED,
      NVIDIA_API_KEY: 'nvapi-test-key',
      NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      JWT_SECRET: 'a'.repeat(32),
    });
    expect(appEnv.DATABASE_URL).toBe(MOCK_DEV_POOLED);
  });

  it('4-5. rejects invalid PostgreSQL URLs, TEST_URL_DATABASE_MISMATCH, and swapped pooled/direct hostnames', () => {
    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DATABASE_URL: 'not-a-valid-url' })),
    ).toThrowError(TestDatabaseConfigurationError);

    expect(() =>
      resolveTestDatabaseConfig(
        makeEnv({ TEST_DATABASE_URL: 'mysql://testUser:pw@ep-test-mock-002-pooler.aws.neon.tech/neondb' }),
      ),
    ).toThrowError(/postgresql:\/\/ or postgres:\/\//);

    expect(() =>
      resolveTestDatabaseConfig(
        makeEnv({ TEST_DATABASE_URL: 'postgresql://testUser:pw@ep-test-mock-002-pooler.aws.neon.tech/' }),
      ),
    ).toThrowError(/valid single database name/);

    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DATABASE_URL: MOCK_TEST_DIRECT })),
    ).toThrowError(/pooled \(-pooler\) hostname/);

    expect(() =>
      resolveTestDatabaseConfig(makeEnv({ TEST_DIRECT_URL: MOCK_TEST_POOLED })),
    ).toThrowError(/non-pooled direct Neon hostname/);

    // Distinct database names between pooled and direct URLs -> TEST_URL_DATABASE_MISMATCH
    let mismatchErr: unknown;
    try {
      resolveTestDatabaseConfig(
        makeEnv({
          TEST_DIRECT_URL:
            'postgresql://testUser:testSecretPassword999@ep-test-mock-002.us-east-2.aws.neon.tech/otherdb',
        }),
      );
    } catch (error) {
      mismatchErr = error;
    }
    expect(mismatchErr).toBeInstanceOf(TestDatabaseConfigurationError);
    expect((mismatchErr as TestDatabaseConfigurationError).code).toBe('TEST_URL_DATABASE_MISMATCH');
  });

  it('6. rejects endpoint mismatch between test URLs, collisions with dev endpoints, and missing dev endpoint configuration', () => {
    expect(() =>
      resolveTestDatabaseConfig(
        makeEnv({
          TEST_DIRECT_URL:
            'postgresql://testUser:testSecretPassword999@ep-other-endpoint-003.us-east-2.aws.neon.tech/neondb',
        }),
      ),
    ).toThrowError(/must identify the same Neon endpoint/);

    // Collision with DATABASE_URL or DIRECT_URL rejected
    expect(() =>
      resolveTestDatabaseConfig(
        makeEnv({
          TEST_DATABASE_URL: MOCK_DEV_POOLED,
          TEST_DIRECT_URL: MOCK_DEV_DIRECT,
        }),
      ),
    ).toThrowError(/matches the configured development database/);

    // Missing both DATABASE_URL and DIRECT_URL MUST fail closed instead of skipping collision checks
    let missingDevErr: unknown;
    try {
      resolveTestDatabaseConfig(
        makeEnv({ DATABASE_URL: undefined, DIRECT_URL: undefined }),
      );
    } catch (error) {
      missingDevErr = error;
    }
    expect(missingDevErr).toBeInstanceOf(TestDatabaseVerificationError);
    expect((missingDevErr as TestDatabaseVerificationError).code).toBe(
      'MISSING_DEV_DATABASE_IDENTITY',
    );
  });

  it('7. removes untrusted caller branchEvidence fallback and requires authoritative verification when either runtime GUC is unavailable', async () => {
    // Untrusted caller-supplied branchEvidence (without endpointId or with it) cannot bypass verification
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({ NEON_API_KEY: undefined, NEON_PROJECT_ID: undefined }),
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: null,
          neonEndpointId: 'ep-test-mock-002',
        }),
        ...({ branchEvidence: { branchName: 'aos-m3-6-1-test' } } as Record<string, unknown>),
      }),
    ).rejects.toMatchObject({
      code: 'NEON_CONTROL_PLANE_CONFIG_REQUIRED',
    });

    // Missing neon.endpoint_id (even if neonBranchName is present) MUST trigger Control Plane verification rather than skipping endpoint validation
    const controlPlaneSpy = vi.fn(async () => ({
      projectId: MOCK_NEON_PROJECT_ID,
      projectName: 'opportunity-scout',
      branchId: 'br-test',
      branchName: 'aos-m3-6-1-test',
      endpointId: 'ep-test-mock-002',
    }));

    const verified = await verifyTestDatabaseIdentity({
      env: makeEnv(),
      queryMetadata: async () => ({
        databaseName: 'neondb',
        neonBranchName: 'aos-m3-6-1-test',
        neonEndpointId: null,
      }),
      verifyControlPlane: controlPlaneSpy,
    });

    expect(controlPlaneSpy).toHaveBeenCalledTimes(1);
    expect(verified.identity.verificationSource).toBe('neon_control_plane');
    expect(verified.identity.endpointId).toBe('ep-test-mock-002');

    // Runtime endpoint mismatch rejected immediately even before Control Plane call
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: 'aos-m3-6-1-test',
          neonEndpointId: 'ep-dev-mock-001',
        }),
      }),
    ).rejects.toMatchObject({
      code: 'TEST_DB_ENDPOINT_MISMATCH',
    });

    // Missing INTEGRATION_TEST_DB_ENABLED opt-in refused even when NODE_ENV=test
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({ NODE_ENV: 'test', INTEGRATION_TEST_DB_ENABLED: undefined }),
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: 'aos-m3-6-1-test',
          neonEndpointId: 'ep-test-mock-002',
        }),
      }),
    ).rejects.toMatchObject({
      code: 'INTEGRATION_TEST_DB_OPT_IN_REQUIRED',
    });
  });

  it('8. fails closed on Neon Control Plane API errors, timeouts, malformed responses, wrong project, wrong branch, and wrong endpoint', async () => {
    const basePg = async () => ({
      databaseName: 'neondb',
      neonBranchName: null,
      neonEndpointId: null,
    });

    // HTTP error (401)
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: basePg,
        neonFetchImpl: createMockNeonFetch({ status: 401 }),
      }),
    ).rejects.toMatchObject({ code: 'NEON_CONTROL_PLANE_HTTP_ERROR' });

    // Timeout / AbortError
    vi.useFakeTimers();
    const hangingFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Timed out');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as unknown as NeonFetchLike;

    const timeoutPromise = verifyTestDatabaseIdentity({
      env: makeEnv(),
      queryMetadata: basePg,
      neonFetchImpl: hangingFetch,
      neonApiTimeoutMs: 50,
    });
    const assertion = expect(timeoutPromise).rejects.toMatchObject({
      code: 'NEON_CONTROL_PLANE_TIMEOUT',
    });
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
    vi.useRealTimers();

    // Malformed JSON
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: basePg,
        neonFetchImpl: createMockNeonFetch({ malformedJson: true }),
      }),
    ).rejects.toMatchObject({ code: 'NEON_CONTROL_PLANE_INVALID_RESPONSE' });

    // Wrong project name
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: basePg,
        neonFetchImpl: createMockNeonFetch({ projectName: 'wrong-project' }),
      }),
    ).rejects.toMatchObject({ code: 'NEON_PROJECT_MISMATCH' });

    // Branch not found
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: basePg,
        neonFetchImpl: createMockNeonFetch({
          branches: [{ id: 'br-main', project_id: MOCK_NEON_PROJECT_ID, name: 'main' }],
        }),
      }),
    ).rejects.toMatchObject({ code: 'TEST_DB_BRANCH_NOT_FOUND' });

    // Ambiguous duplicate branch names
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: basePg,
        neonFetchImpl: createMockNeonFetch({
          branches: [
            { id: 'br-1', project_id: MOCK_NEON_PROJECT_ID, name: 'aos-m3-6-1-test' },
            { id: 'br-2', project_id: MOCK_NEON_PROJECT_ID, name: 'aos-m3-6-1-test' },
          ],
        }),
      }),
    ).rejects.toMatchObject({ code: 'NEON_AMBIGUOUS_BRANCH' });

    // Endpoint belongs to another branch / absent from target branch
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: basePg,
        neonFetchImpl: createMockNeonFetch({
          endpoints: [
            {
              id: 'ep-different-branch-999',
              project_id: MOCK_NEON_PROJECT_ID,
              branch_id: 'br-test',
            },
          ],
        }),
      }),
    ).rejects.toMatchObject({ code: 'TEST_DB_ENDPOINT_BRANCH_MISMATCH' });

    // Branch ID returned by PG disagrees with Control Plane branch ID
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: null,
          neonBranchId: 'br-other-spoofed',
          neonEndpointId: null,
        }),
        neonFetchImpl: createMockNeonFetch(),
      }),
    ).rejects.toMatchObject({ code: 'TEST_DB_BRANCH_MISMATCH' });
  });

  it('9. redacts connection URLs (including slashes/special chars), driver credentials, Bearer tokens, and queryMetadata failures', async () => {
    const complexUrl =
      'postgresql://dbAdmin:p@ss/with/slashes!@ep-test-mock-002-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&token=topSecretTok';

    const redactedUrl = redactPostgresUrl(complexUrl);
    expect(redactedUrl).toBe(
      'postgresql://ep-test-mock-002-pooler.us-east-2.aws.neon.tech/neondb',
    );
    expect(redactedUrl).not.toContain('dbAdmin');
    expect(redactedUrl).not.toContain('slashes');
    expect(redactedUrl).not.toContain('topSecretTok');

    const redactedDriver = redactDatabaseErrorText(
      new Error(
        `Driver failed for ${complexUrl} user=alice username='bobAdmin' password="pw/123" passwd=xyz sslpassword=ssl_p Bearer ${MOCK_NEON_API_KEY} api_key=leakKey999`,
      ),
    );
    expect(redactedDriver).not.toContain('dbAdmin');
    expect(redactedDriver).not.toContain('slashes');
    expect(redactedDriver).not.toContain('alice');
    expect(redactedDriver).not.toContain('bobAdmin');
    expect(redactedDriver).not.toContain('pw/123');
    expect(redactedDriver).not.toContain('ssl_p');
    expect(redactedDriver).not.toContain(MOCK_NEON_API_KEY);
    expect(redactedDriver).not.toContain('leakKey999');
    expect(redactedDriver).toContain('[REDACTED]');

    // queryMetadata throwing raw connection string must also be redacted cleanly
    let caughtMetadataErr: unknown;
    try {
      await verifyTestDatabaseIdentity({
        env: makeEnv(),
        queryMetadata: async () => {
          throw new Error(
            `pg fail ${complexUrl} user=driverUser password=driverPassword Bearer ${MOCK_NEON_API_KEY}`,
          );
        },
      });
    } catch (error) {
      caughtMetadataErr = error;
    }
    const errMsg =
      caughtMetadataErr instanceof Error ? caughtMetadataErr.message : String(caughtMetadataErr);
    expect(errMsg).not.toContain('dbAdmin');
    expect(errMsg).not.toContain('driverUser');
    expect(errMsg).not.toContain('driverPassword');
    expect(errMsg).not.toContain(MOCK_NEON_API_KEY);

    // Control plane HTTP failure must never echo NEON_API_KEY
    let cpError: unknown;
    try {
      await defaultVerifyNeonControlPlaneIdentity({
        apiKey: MOCK_NEON_API_KEY,
        projectId: MOCK_NEON_PROJECT_ID,
        expectedProjectName: 'opportunity-scout',
        expectedBranchName: 'aos-m3-6-1-test',
        expectedEndpointId: 'ep-test-mock-002',
        devEndpointIds: ['ep-dev-mock-001'],
        fetchImpl: createMockNeonFetch({ status: 403 }),
      });
    } catch (error) {
      cpError = error;
    }
    const cpMsg = cpError instanceof Error ? cpError.message : String(cpError);
    expect(cpMsg).not.toContain(MOCK_NEON_API_KEY);
    expect(() =>
      parsePostgresConnectionUrl(complexUrl, 'TEST_DATABASE_URL', 'TEST_DATABASE'),
    ).toThrowError(TestDatabaseConfigurationError);

    const encodedSpecialUrl =
      'postgresql://dbAdmin:p%40ss%2Fwith%2Fslashes!@ep-test-mock-002-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&token=topSecretTok';
    expect(
      parsePostgresConnectionUrl(encodedSpecialUrl, 'TEST_DATABASE_URL', 'TEST_DATABASE').redactedUrl,
    ).toBe(redactedUrl);
  });

  it('10. prevents writes on failed verification, succeeds with authoritative Control Plane verification, and always disconnects even when action throws', async () => {
    const actionSpy = vi.fn(async () => 'should-not-run');
    const createClientSpy = vi.fn();

    await expect(
      runWithVerifiedTestDatabase(actionSpy, {
        env: makeEnv({ NEON_API_KEY: undefined }),
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: null,
          neonEndpointId: null,
        }),
        createClient: createClientSpy,
      }),
    ).rejects.toThrowError(TestDatabaseVerificationError);

    expect(createClientSpy).not.toHaveBeenCalled();
    expect(actionSpy).not.toHaveBeenCalled();

    // Mocked authoritative Neon Control Plane verification permits controlled callback cleanly
    const disconnectSpy = vi.fn(async () => undefined);
    const mockClient = {
      $disconnect: disconnectSpy,
    } as unknown as PrismaClient;
    const verifiedClientFactory = vi.fn(() => mockClient);

    const outcome = await runWithVerifiedTestDatabase(
      async ({ client, identity, config }) => {
        expect(client).toBe(mockClient);
        expect(identity.verified).toBe(true);
        expect(identity.verificationSource).toBe('neon_control_plane');
        expect(identity.projectId).toBe(MOCK_NEON_PROJECT_ID);
        expect(identity.projectName).toBe('opportunity-scout');
        expect(identity.branchId).toBe('br-test');
        expect(identity.branchName).toBe('aos-m3-6-1-test');
        expect(identity.endpointId).toBe('ep-test-mock-002');
        expect(config.testDatabaseUrl).toBe(MOCK_TEST_POOLED);
        expect(JSON.stringify(identity)).not.toContain(MOCK_NEON_API_KEY);
        return { wroteControlledTestRow: true };
      },
      {
        env: makeEnv(),
        queryMetadata: async () => ({
          databaseName: 'neondb',
          schemaName: 'public',
          neonBranchName: null,
          neonBranchId: 'br-test',
          neonEndpointId: null,
        }),
        neonFetchImpl: createMockNeonFetch(),
        createClient: verifiedClientFactory,
      },
    );

    expect(outcome).toEqual({ wroteControlledTestRow: true });
    expect(verifiedClientFactory).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Must still call $disconnect() even if action callback throws
    await expect(
      runWithVerifiedTestDatabase(
        async () => {
          throw new Error('Test assertion failure inside action');
        },
        {
          env: makeEnv(),
          queryMetadata: async () => ({
            databaseName: 'neondb',
            neonBranchName: 'aos-m3-6-1-test',
            neonEndpointId: 'ep-test-mock-002',
          }),
          createClient: verifiedClientFactory,
        },
      ),
    ).rejects.toThrowError('Test assertion failure inside action');

    expect(disconnectSpy).toHaveBeenCalledTimes(2);
  });

  it('enforces configurable fail-closed TEST_DB_NEON_PROJECT_ID, TEST_DB_EXPECTED_PROJECT_NAME, TEST_DB_EXPECTED_BRANCH_ID, and TEST_DB_EXPECTED_ENDPOINT_ID', async () => {
    const dedicatedTestProjectId = 'proj-dedicated-test-99';

    // Rejects invalid branch ID format, invalid endpoint ID format, and empty project name
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({ TEST_DB_EXPECTED_BRANCH_ID: 'not-a-branch-id' }),
        queryMetadata: async () => ({ databaseName: 'neondb' }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TEST_DB_EXPECTED_BRANCH_ID' });

    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({ TEST_DB_EXPECTED_ENDPOINT_ID: 'bad-endpoint' }),
        queryMetadata: async () => ({ databaseName: 'neondb' }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TEST_DB_EXPECTED_ENDPOINT_ID' });

    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({ TEST_DB_EXPECTED_PROJECT_NAME: '   ' }),
        queryMetadata: async () => ({ databaseName: 'neondb' }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TEST_DB_EXPECTED_PROJECT_NAME' });

    // Rejects TEST_DB_EXPECTED_ENDPOINT_ID colliding with dev endpoint or differing from TEST_DATABASE_URL
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({ TEST_DB_EXPECTED_ENDPOINT_ID: 'ep-dev-mock-001' }),
        queryMetadata: async () => ({ databaseName: 'neondb' }),
      }),
    ).rejects.toMatchObject({ code: 'TEST_DEV_ENDPOINT_COLLISION' });

    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({ TEST_DB_EXPECTED_ENDPOINT_ID: 'ep-other-test-999' }),
        queryMetadata: async () => ({ databaseName: 'neondb' }),
      }),
    ).rejects.toMatchObject({ code: 'TEST_DB_ENDPOINT_MISMATCH' });

    // Verifies dedicated TEST_DB_NEON_PROJECT_ID (without using dev NEON_PROJECT_ID) and enforces branchId match
    const customNeonFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).not.toContain(MOCK_NEON_PROJECT_ID);
      if (url.endsWith(`/projects/${dedicatedTestProjectId}`)) {
        return new Response(
          JSON.stringify({
            project: { id: dedicatedTestProjectId, name: 'opportunity-scout-test' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/projects/${dedicatedTestProjectId}/branches/br-test-new/endpoints`)) {
        return new Response(
          JSON.stringify({
            endpoints: [
              {
                id: 'ep-test-mock-002',
                project_id: dedicatedTestProjectId,
                branch_id: 'br-test-new',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/projects/${dedicatedTestProjectId}/branches`)) {
        return new Response(
          JSON.stringify({
            branches: [
              { id: 'br-test-new', project_id: dedicatedTestProjectId, name: 'aos-m3-6-1-test' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ unexpectedUrl: url }), { status: 404 });
    }) as unknown as NeonFetchLike;

    // Fails closed if resolved Control Plane branchId does not match TEST_DB_EXPECTED_BRANCH_ID
    await expect(
      verifyTestDatabaseIdentity({
        env: makeEnv({
          TEST_DB_NEON_PROJECT_ID: dedicatedTestProjectId,
          TEST_DB_EXPECTED_PROJECT_NAME: 'opportunity-scout-test',
          TEST_DB_EXPECTED_BRANCH_ID: 'br-wrong-expected-id',
          TEST_DB_EXPECTED_ENDPOINT_ID: 'ep-test-mock-002',
        }),
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: 'aos-m3-6-1-test',
          neonEndpointId: 'ep-test-mock-002',
        }),
        neonFetchImpl: customNeonFetch,
      }),
    ).rejects.toMatchObject({ code: 'TEST_DB_BRANCH_MISMATCH' });

    // Succeeds only when dedicated project, project name, branch ID, branch name, and endpoint ID all match
    const verified = await verifyTestDatabaseIdentity({
      env: makeEnv({
        TEST_DB_NEON_PROJECT_ID: dedicatedTestProjectId,
        TEST_DB_EXPECTED_PROJECT_NAME: 'opportunity-scout-test',
        TEST_DB_EXPECTED_BRANCH_ID: 'br-test-new',
        TEST_DB_EXPECTED_ENDPOINT_ID: 'ep-test-mock-002',
      }),
      queryMetadata: async () => ({
        databaseName: 'neondb',
        neonBranchName: 'aos-m3-6-1-test',
        neonBranchId: 'br-test-new',
        neonEndpointId: 'ep-test-mock-002',
      }),
      neonFetchImpl: customNeonFetch,
    });

    expect(verified.identity.verificationSource).toBe('neon_control_plane');
    expect(verified.identity.projectId).toBe(dedicatedTestProjectId);
    expect(verified.identity.projectName).toBe('opportunity-scout-test');
    expect(verified.identity.branchId).toBe('br-test-new');
    expect(verified.identity.endpointId).toBe('ep-test-mock-002');
  });
});
