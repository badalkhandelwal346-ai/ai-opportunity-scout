import { ZodError } from 'zod';
import { AppError, BadRequestError } from '../../utils/appError.js';
import { SOURCE_PROVIDER_VALUES } from '../../validators/opportunity.validator.js';
import { ashbyAdapter, resolveAshbySourceConfig } from '../adapters/ashby.adapter.js';
import {
  curatedManifestAdapter,
  resolveCuratedManifestSourceConfig,
} from '../adapters/curated-manifest.adapter.js';
import {
  euraxessRssAdapter,
  resolveEuraxessSourceConfig,
} from '../adapters/euraxess-rss.adapter.js';
import {
  githubMentoringAdapter,
  resolveGitHubMentoringSourceConfig,
} from '../adapters/github-mentoring.adapter.js';
import {
  greenhouseAdapter,
  resolveGreenhouseSourceConfig,
} from '../adapters/greenhouse.adapter.js';
import { leverAdapter, resolveLeverSourceConfig } from '../adapters/lever.adapter.js';
import {
  smartRecruitersAdapter,
  resolveSmartRecruitersSourceConfig,
} from '../adapters/smartrecruiters.adapter.js';
import type { OpportunitySourceAdapter, SourceMetadata, SourceProvider } from '../types.js';

export type SourceConfigValidator<TConfig = unknown> = (source: SourceMetadata) => TConfig;

export interface AdapterRegistration<TRaw = unknown, TConfig = unknown> {
  readonly provider: SourceProvider;
  readonly adapter: OpportunitySourceAdapter<TRaw>;
  readonly validateConfig: SourceConfigValidator<TConfig>;
}

export interface ReadonlyAdapterRegistry {
  has(provider: SourceProvider | string): boolean;
  resolve(provider: SourceProvider | string): OpportunitySourceAdapter<unknown>;
  resolveForSource(source: Pick<SourceMetadata, 'provider'>): OpportunitySourceAdapter<unknown>;
  listProviders(): readonly SourceProvider[];
  listRegistrations(): readonly AdapterRegistration[];
  validateSourceConfig(source: SourceMetadata): unknown;
}

export class UnsupportedSourceProviderError extends AppError {
  public readonly provider: string;
  public readonly supportedProviders: readonly SourceProvider[];

  constructor(provider: string, supportedProviders: readonly SourceProvider[]) {
    const frozenSupported = Object.freeze([...supportedProviders]);
    const listText = frozenSupported.length > 0 ? frozenSupported.join(', ') : 'none';
    super(
      `Unsupported opportunity source provider "${provider}". Supported providers: ${listText}.`,
      400,
      'UNSUPPORTED_SOURCE_PROVIDER',
      {
        provider,
        supportedProviders: frozenSupported,
      },
    );
    this.provider = provider;
    this.supportedProviders = frozenSupported;
  }
}

export class DuplicateAdapterRegistrationError extends AppError {
  public readonly provider: string;

  constructor(provider: string) {
    super(
      `Duplicate adapter registration attempted for provider "${provider}".`,
      500,
      'DUPLICATE_ADAPTER_REGISTRATION',
      { provider },
    );
    this.provider = provider;
  }
}

export class AdapterProviderMismatchError extends AppError {
  public readonly expectedProvider: SourceProvider;
  public readonly actualProvider: SourceProvider;

  constructor(expectedProvider: SourceProvider, actualProvider: SourceProvider) {
    super(
      `Adapter provider mismatch: registration specifies "${expectedProvider}", but adapter reports "${actualProvider}".`,
      500,
      'ADAPTER_PROVIDER_MISMATCH',
      { expectedProvider, actualProvider },
    );
    this.expectedProvider = expectedProvider;
    this.actualProvider = actualProvider;
  }
}

const KNOWN_SOURCE_PROVIDERS = new Set<string>(SOURCE_PROVIDER_VALUES);

function formatZodIssues(error: ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
    .join('; ');
}

function wrapZodConfigValidation<TConfig>(
  provider: SourceProvider,
  validateFn: SourceConfigValidator<TConfig>,
): SourceConfigValidator<TConfig> {
  return (source: SourceMetadata): TConfig => {
    try {
      return validateFn(source);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new BadRequestError(
          `Invalid ${provider} source configuration for "${source.sourceKey}": ${formatZodIssues(error)}`,
          `INVALID_${provider}_CONFIG`,
          error.issues,
        );
      }
      throw error;
    }
  };
}

class ImmutableAdapterRegistry implements ReadonlyAdapterRegistry {
  readonly #entries = new Map<SourceProvider, AdapterRegistration>();
  readonly #providers: readonly SourceProvider[];
  readonly #registrations: readonly AdapterRegistration[];

  constructor(registrations: readonly AdapterRegistration[]) {
    const orderedRegistrations: AdapterRegistration[] = [];

    for (const registration of registrations) {
      if (!KNOWN_SOURCE_PROVIDERS.has(registration.provider)) {
        throw new BadRequestError(
          `Cannot register unknown source provider "${String(registration.provider)}".`,
          'UNKNOWN_SOURCE_PROVIDER',
        );
      }

      if (registration.adapter.provider !== registration.provider) {
        throw new AdapterProviderMismatchError(
          registration.provider,
          registration.adapter.provider,
        );
      }

      if (this.#entries.has(registration.provider)) {
        throw new DuplicateAdapterRegistrationError(registration.provider);
      }

      const frozenEntry: AdapterRegistration = Object.freeze({
        provider: registration.provider,
        adapter: registration.adapter,
        validateConfig: registration.validateConfig,
      });

      this.#entries.set(registration.provider, frozenEntry);
      orderedRegistrations.push(frozenEntry);
    }

    this.#providers = Object.freeze(orderedRegistrations.map((entry) => entry.provider));
    this.#registrations = Object.freeze(orderedRegistrations);
    Object.freeze(this);
  }

  public has(provider: SourceProvider | string): boolean {
    if (!KNOWN_SOURCE_PROVIDERS.has(provider)) {
      return false;
    }
    return this.#entries.has(provider as SourceProvider);
  }

  public resolve(provider: SourceProvider | string): OpportunitySourceAdapter<unknown> {
    return this.getRegistrationOrThrow(provider).adapter;
  }

  public resolveForSource(
    source: Pick<SourceMetadata, 'provider'>,
  ): OpportunitySourceAdapter<unknown> {
    return this.resolve(source.provider);
  }

  public listProviders(): readonly SourceProvider[] {
    return this.#providers;
  }

  public listRegistrations(): readonly AdapterRegistration[] {
    return this.#registrations;
  }

  public validateSourceConfig(source: SourceMetadata): unknown {
    const registration = this.getRegistrationOrThrow(source.provider);
    return registration.validateConfig(source);
  }

  private getRegistrationOrThrow(provider: SourceProvider | string): AdapterRegistration {
    if (!KNOWN_SOURCE_PROVIDERS.has(provider)) {
      throw new UnsupportedSourceProviderError(String(provider), this.#providers);
    }

    const registration = this.#entries.get(provider as SourceProvider);
    if (!registration) {
      throw new UnsupportedSourceProviderError(String(provider), this.#providers);
    }

    return registration;
  }
}

export const DEFAULT_ADAPTER_REGISTRATIONS: readonly AdapterRegistration[] = Object.freeze([
  Object.freeze({
    provider: 'GREENHOUSE',
    adapter: greenhouseAdapter,
    validateConfig: wrapZodConfigValidation('GREENHOUSE', resolveGreenhouseSourceConfig),
  }),
  Object.freeze({
    provider: 'LEVER',
    adapter: leverAdapter,
    validateConfig: wrapZodConfigValidation('LEVER', resolveLeverSourceConfig),
  }),
  Object.freeze({
    provider: 'ASHBY',
    adapter: ashbyAdapter,
    validateConfig: wrapZodConfigValidation('ASHBY', resolveAshbySourceConfig),
  }),
  Object.freeze({
    provider: 'SMARTRECRUITERS',
    adapter: smartRecruitersAdapter,
    validateConfig: wrapZodConfigValidation('SMARTRECRUITERS', resolveSmartRecruitersSourceConfig),
  }),
  Object.freeze({
    provider: 'EURAXESS',
    adapter: euraxessRssAdapter,
    validateConfig: wrapZodConfigValidation('EURAXESS', resolveEuraxessSourceConfig),
  }),
  Object.freeze({
    provider: 'GITHUB_REPO',
    adapter: githubMentoringAdapter,
    validateConfig: wrapZodConfigValidation('GITHUB_REPO', resolveGitHubMentoringSourceConfig),
  }),
  Object.freeze({
    provider: 'CURATED_PROGRAM',
    adapter: curatedManifestAdapter,
    validateConfig: wrapZodConfigValidation('CURATED_PROGRAM', resolveCuratedManifestSourceConfig),
  }),
]);

/**
 * Creates a read-only adapter registry from an explicit list of registrations.
 * Rejects duplicate providers, unknown providers, and adapter/provider mismatches.
 */
export function createAdapterRegistry(
  registrations: readonly AdapterRegistration[],
): ReadonlyAdapterRegistry {
  return new ImmutableAdapterRegistry(registrations);
}

/**
 * Explicit initialization point for the default centralized opportunity adapter registry.
 * Purely in-memory: performs zero database, network, or environment side effects.
 */
export function createDefaultAdapterRegistry(): ReadonlyAdapterRegistry {
  return createAdapterRegistry(DEFAULT_ADAPTER_REGISTRATIONS);
}

export const adapterRegistry: ReadonlyAdapterRegistry = createDefaultAdapterRegistry();

export function resolveOpportunityAdapter(
  provider: SourceProvider | string,
): OpportunitySourceAdapter<unknown> {
  return adapterRegistry.resolve(provider);
}

export function isSupportedOpportunityProvider(provider: SourceProvider | string): boolean {
  return adapterRegistry.has(provider);
}

export function listRegisteredOpportunityProviders(): readonly SourceProvider[] {
  return adapterRegistry.listProviders();
}

export function validateOpportunitySourceConfig(source: SourceMetadata): unknown {
  return adapterRegistry.validateSourceConfig(source);
}
