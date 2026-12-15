import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ashbyAdapter } from '../src/ingestion/adapters/ashby.adapter.js';
import { curatedManifestAdapter } from '../src/ingestion/adapters/curated-manifest.adapter.js';
import { euraxessRssAdapter } from '../src/ingestion/adapters/euraxess-rss.adapter.js';
import { githubMentoringAdapter } from '../src/ingestion/adapters/github-mentoring.adapter.js';
import { greenhouseAdapter } from '../src/ingestion/adapters/greenhouse.adapter.js';
import { leverAdapter } from '../src/ingestion/adapters/lever.adapter.js';
import { smartRecruitersAdapter } from '../src/ingestion/adapters/smartrecruiters.adapter.js';
import {
  AdapterProviderMismatchError,
  adapterRegistry,
  createAdapterRegistry,
  createDefaultAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
  DuplicateAdapterRegistrationError,
  isSupportedOpportunityProvider,
  listRegisteredOpportunityProviders,
  resolveOpportunityAdapter,
  UnsupportedSourceProviderError,
  validateOpportunitySourceConfig,
} from '../src/ingestion/registry/adapterRegistry.js';
import { CERN_SOURCE_DEFINITION_INPUT } from '../src/ingestion/registry/cern.source.js';
import { CURATED_SOURCE_DEFINITION_INPUT } from '../src/ingestion/registry/curated.source.js';
import { EURAXESS_SOURCE_DEFINITION_INPUT } from '../src/ingestion/registry/euraxess.source.js';
import type { SourceMetadata, SourceProvider } from '../src/ingestion/types.js';
import { AppError, BadRequestError } from '../src/utils/appError.js';
import { SOURCE_PROVIDER_VALUES } from '../src/validators/opportunity.validator.js';

function makeSource(
  provider: SourceProvider,
  config: Record<string, unknown> | null,
  overrides: Partial<SourceMetadata> = {},
): SourceMetadata {
  return {
    id: `src-${provider.toLowerCase()}`,
    sourceKey: `test-${provider.toLowerCase()}`,
    name: `Test ${provider}`,
    provider,
    baseUrl: null,
    boardUrl: null,
    pollIntervalMinutes: 360,
    config,
    ...overrides,
  };
}

describe('Central Ingestion Adapter Registry (M3.5.1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../src/config/prisma.js');
    vi.doUnmock('../src/config/env.js');
    vi.doUnmock('@prisma/adapter-neon');
    vi.doUnmock('dotenv');
    vi.resetModules();
  });

  it('resolves every implemented provider to its exact adapter instance in deterministic order', () => {
    const expectedEntries = [
      ['GREENHOUSE', greenhouseAdapter],
      ['LEVER', leverAdapter],
      ['ASHBY', ashbyAdapter],
      ['SMARTRECRUITERS', smartRecruitersAdapter],
      ['EURAXESS', euraxessRssAdapter],
      ['GITHUB_REPO', githubMentoringAdapter],
      ['CURATED_PROGRAM', curatedManifestAdapter],
    ] as const;

    const providers = adapterRegistry.listProviders();
    expect(providers).toEqual(expectedEntries.map(([provider]) => provider));
    expect(listRegisteredOpportunityProviders()).toEqual(providers);

    for (const [provider, expectedAdapter] of expectedEntries) {
      expect(adapterRegistry.has(provider)).toBe(true);
      expect(isSupportedOpportunityProvider(provider)).toBe(true);
      expect(adapterRegistry.resolve(provider)).toBe(expectedAdapter);
      expect(resolveOpportunityAdapter(provider)).toBe(expectedAdapter);
      expect(adapterRegistry.resolveForSource({ provider })).toBe(expectedAdapter);
      expect(adapterRegistry.resolve(provider).provider).toBe(provider);
    }

    // Initialization helper builds an identical deterministic registry without global state coupling
    const freshRegistry = createDefaultAdapterRegistry();
    expect(freshRegistry.listProviders()).toEqual(providers);
    for (const [provider, expectedAdapter] of expectedEntries) {
      expect(freshRegistry.resolve(provider)).toBe(expectedAdapter);
    }
  });

  it('registers every implemented adapter module exactly once and leaves no adapter unregistered', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const adaptersDir = path.resolve(testDir, '../src/ingestion/adapters');
    const adapterFiles = fs
      .readdirSync(adaptersDir)
      .filter((filename) => filename.endsWith('.adapter.ts'))
      .sort();

    const registrations = adapterRegistry.listRegistrations();
    const providers = registrations.map((entry) => entry.provider);
    const adapters = registrations.map((entry) => entry.adapter);

    expect(adapterFiles).toHaveLength(7);
    expect(registrations).toHaveLength(adapterFiles.length);
    expect(new Set(providers).size).toBe(providers.length);
    expect(new Set(adapters).size).toBe(adapters.length);
  });

  it('resolves adapters independently of individual source configuration', () => {
    // Only provider identity is needed to resolve an adapter; no SourceMetadata or config required
    expect(adapterRegistry.resolve('GREENHOUSE')).toBe(greenhouseAdapter);
    expect(adapterRegistry.resolveForSource({ provider: 'LEVER' })).toBe(leverAdapter);
    expect(adapterRegistry.resolveForSource({ provider: 'SMARTRECRUITERS' })).toBe(
      smartRecruitersAdapter,
    );
  });

  it('rejects unsupported providers with UnsupportedSourceProviderError', () => {
    const unimplementedKnownProviders = SOURCE_PROVIDER_VALUES.filter(
      (provider) => !adapterRegistry.has(provider),
    );
    expect(unimplementedKnownProviders).toEqual(['USAJOBS', 'RSS_ATOM', 'OTHER']);

    for (const provider of [...unimplementedKnownProviders, 'WORKDAY', '', '__proto__', 'constructor', 'toString']) {
      expect(adapterRegistry.has(provider)).toBe(false);
      expect(isSupportedOpportunityProvider(provider)).toBe(false);

      let caught: unknown;
      try {
        adapterRegistry.resolve(provider);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(UnsupportedSourceProviderError);
      expect(caught).toBeInstanceOf(AppError);
      const err = caught as UnsupportedSourceProviderError;
      expect(err.statusCode).toBe(400);
      expect(err.code).toBe('UNSUPPORTED_SOURCE_PROVIDER');
      expect(err.provider).toBe(provider);
      expect(err.supportedProviders).toEqual(adapterRegistry.listProviders());
      expect(Object.isFrozen(err.supportedProviders)).toBe(true);
    }

    expect(() =>
      adapterRegistry.validateSourceConfig(makeSource('USAJOBS', {})),
    ).toThrow(UnsupportedSourceProviderError);
  });

  it('rejects duplicate provider registrations, unknown providers, and adapter/provider mismatches', () => {
    const [greenhouseReg, leverReg] = DEFAULT_ADAPTER_REGISTRATIONS;
    expect(greenhouseReg).toBeDefined();
    expect(leverReg).toBeDefined();
    if (!greenhouseReg || !leverReg) return;

    let duplicateError: unknown;
    try {
      createAdapterRegistry([greenhouseReg, greenhouseReg]);
    } catch (error) {
      duplicateError = error;
    }

    expect(duplicateError).toBeInstanceOf(DuplicateAdapterRegistrationError);
    expect(duplicateError).toBeInstanceOf(AppError);
    expect((duplicateError as DuplicateAdapterRegistrationError).code).toBe(
      'DUPLICATE_ADAPTER_REGISTRATION',
    );
    expect((duplicateError as DuplicateAdapterRegistrationError).provider).toBe('GREENHOUSE');

    let mismatchError: unknown;
    try {
      createAdapterRegistry([
        {
          provider: 'GREENHOUSE',
          adapter: leverReg.adapter,
          validateConfig: greenhouseReg.validateConfig,
        },
      ]);
    } catch (error) {
      mismatchError = error;
    }

    expect(mismatchError).toBeInstanceOf(AdapterProviderMismatchError);
    expect((mismatchError as AdapterProviderMismatchError).code).toBe(
      'ADAPTER_PROVIDER_MISMATCH',
    );
    expect((mismatchError as AdapterProviderMismatchError).expectedProvider).toBe('GREENHOUSE');
    expect((mismatchError as AdapterProviderMismatchError).actualProvider).toBe('LEVER');

    expect(() =>
      createAdapterRegistry([
        {
          provider: 'NOT_A_REAL_PROVIDER' as SourceProvider,
          adapter: greenhouseReg.adapter,
          validateConfig: greenhouseReg.validateConfig,
        },
      ]),
    ).toThrow(BadRequestError);
  });

  it('validates valid and invalid source configurations via existing adapter schemas', () => {
    const validSources: SourceMetadata[] = [
      makeSource('GREENHOUSE', { boardSlug: 'example-board' }),
      makeSource('LEVER', { siteSlug: 'example-site', region: 'global' }),
      makeSource('ASHBY', { boardName: 'example-ashby' }),
      makeSource('SMARTRECRUITERS', CERN_SOURCE_DEFINITION_INPUT.config ?? null, {
        sourceKey: CERN_SOURCE_DEFINITION_INPUT.sourceKey,
        name: CERN_SOURCE_DEFINITION_INPUT.name,
        baseUrl: CERN_SOURCE_DEFINITION_INPUT.baseUrl ?? null,
        boardUrl: CERN_SOURCE_DEFINITION_INPUT.boardUrl ?? null,
      }),
      makeSource('EURAXESS', EURAXESS_SOURCE_DEFINITION_INPUT.config ?? null, {
        sourceKey: EURAXESS_SOURCE_DEFINITION_INPUT.sourceKey,
        name: EURAXESS_SOURCE_DEFINITION_INPUT.name,
        baseUrl: EURAXESS_SOURCE_DEFINITION_INPUT.baseUrl ?? null,
        boardUrl: EURAXESS_SOURCE_DEFINITION_INPUT.boardUrl ?? null,
      }),
      makeSource('GITHUB_REPO', { owner: 'cncf', repo: 'mentoring' }),
      makeSource('CURATED_PROGRAM', CURATED_SOURCE_DEFINITION_INPUT.config ?? null, {
        sourceKey: CURATED_SOURCE_DEFINITION_INPUT.sourceKey,
        name: CURATED_SOURCE_DEFINITION_INPUT.name,
      }),
    ];

    for (const source of validSources) {
      expect(() => adapterRegistry.validateSourceConfig(source)).not.toThrow();
      expect(() => validateOpportunitySourceConfig(source)).not.toThrow();
    }

    const invalidSources: SourceMetadata[] = [
      makeSource('GREENHOUSE', { boardSlug: 'bad slug with spaces!' }),
      makeSource('LEVER', { siteSlug: '', region: 'ap' }),
      makeSource('ASHBY', { boardName: 'valid-board', apiKey: 'forbidden-secret' }),
      makeSource('SMARTRECRUITERS', { companyIdentifier: 'CERN', pageSize: 500 }),
      makeSource('EURAXESS', { feedUrl: 'https://euraxess.ec.europa.eu/api/jobs' }),
      makeSource('GITHUB_REPO', { owner: 'cncf', repo: 'mentoring' }, { baseUrl: 'https://evil.example.com' }),
      makeSource('CURATED_PROGRAM', { manifestKey: '../escape-attempt' }),
    ];

    for (const source of invalidSources) {
      expect(() => adapterRegistry.validateSourceConfig(source)).toThrow(BadRequestError);
    }
  });

  it('prevents consumers from mutating the registry, registration entries, or provider lists', () => {
    expect(Object.isFrozen(adapterRegistry)).toBe(true);

    const providers = adapterRegistry.listProviders();
    const registrations = adapterRegistry.listRegistrations();
    expect(Object.isFrozen(providers)).toBe(true);
    expect(Object.isFrozen(registrations)).toBe(true);
    expect(registrations.every((entry) => Object.isFrozen(entry))).toBe(true);

    expect(() => {
      (providers as string[]).push('USAJOBS');
    }).toThrow(TypeError);

    expect(() => {
      (registrations as unknown[]).pop();
    }).toThrow(TypeError);

    expect(() => {
      (registrations[0] as { adapter: unknown }).adapter = leverAdapter;
    }).toThrow(TypeError);

    expect(() => {
      (adapterRegistry as unknown as Record<string, unknown>).resolve = () => leverAdapter;
    }).toThrow(TypeError);

    // Mutating caller-owned input array after creation does not affect custom registry
    const mutableRegistrations = [DEFAULT_ADAPTER_REGISTRATIONS[0]!];
    const customRegistry = createAdapterRegistry(mutableRegistrations);
    mutableRegistrations.push(DEFAULT_ADAPTER_REGISTRATIONS[1]!);

    expect(customRegistry.listProviders()).toEqual(['GREENHOUSE']);
    expect(customRegistry.has('LEVER')).toBe(false);
    expect(adapterRegistry.resolve('GREENHOUSE')).toBe(greenhouseAdapter);
  });

  it('performs no database, network, or environment initialization during module import', async () => {
    vi.resetModules();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected fetch call during registry import');
    });
    const dotenvConfigSpy = vi.fn(() => {
      throw new Error('Unexpected dotenv.config call during registry import');
    });

    vi.doMock('dotenv', () => ({
      default: { config: dotenvConfigSpy },
      config: dotenvConfigSpy,
    }));
    vi.doMock('@prisma/adapter-neon', () => {
      throw new Error('Unexpected Neon adapter load during registry import');
    });
    vi.doMock('../src/config/prisma.js', () => {
      throw new Error('Unexpected prisma module load during registry import');
    });
    vi.doMock('../src/config/env.js', () => {
      throw new Error('Unexpected env module load during registry import');
    });

    const imported = await import('../src/ingestion/registry/adapterRegistry.js');

    expect(imported.adapterRegistry.listProviders()).toHaveLength(7);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dotenvConfigSpy).not.toHaveBeenCalled();
  });
});
