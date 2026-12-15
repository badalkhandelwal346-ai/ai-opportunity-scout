import { prisma as defaultPrisma } from '../../config/prisma.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { createOrUpdateSourceDefinition } from '../../services/opportunity.service.js';
import {
  createSourceDefinitionSchema,
  type CreateSourceDefinitionInput,
} from '../../validators/opportunity.validator.js';
import {
  buildEuraxessFeedUrl,
  EURAXESS_DEFAULT_FEED_URL,
  EURAXESS_DEFAULT_MAX_DESCRIPTION_LENGTH,
  EURAXESS_DEFAULT_MAX_FEED_BYTES,
  EURAXESS_DEFAULT_MAX_ITEMS,
  euraxessSourceConfigSchema,
  type EuraxessSourceConfig,
} from '../adapters/euraxess-rss.adapter.js';

export const EURAXESS_SOURCE_KEY = 'euraxess-rss-job-feed';

export const EURAXESS_SOURCE_DEFINITION_INPUT: CreateSourceDefinitionInput = {
  sourceKey: EURAXESS_SOURCE_KEY,
  name: 'EURAXESS Jobs & Fellowships RSS',
  provider: 'EURAXESS',
  baseUrl: 'https://euraxess.ec.europa.eu',
  boardUrl: 'https://euraxess.ec.europa.eu/jobs',
  // Disabled by default; feed polling is activated explicitly only when scheduling is configured.
  enabled: false,
  pollIntervalMinutes: 360,
  config: {
    feedUrl: EURAXESS_DEFAULT_FEED_URL,
    includeOtherRoles: false,
    maxFeedBytes: EURAXESS_DEFAULT_MAX_FEED_BYTES,
    maxItems: EURAXESS_DEFAULT_MAX_ITEMS,
    maxDescriptionLength: EURAXESS_DEFAULT_MAX_DESCRIPTION_LENGTH,
  },
};

export interface ValidatedEuraxessSourceConfig {
  definition: CreateSourceDefinitionInput;
  adapterConfig: EuraxessSourceConfig;
  feedUrl: string;
}

export function buildEuraxessSourceDefinitionInput(): ValidatedEuraxessSourceConfig {
  const definition = createSourceDefinitionSchema.parse(EURAXESS_SOURCE_DEFINITION_INPUT);
  const adapterConfig = euraxessSourceConfigSchema.parse(definition.config);
  const feedUrl = buildEuraxessFeedUrl(adapterConfig, definition.baseUrl);
  return {
    definition,
    adapterConfig,
    feedUrl,
  };
}

export interface RegisterEuraxessSourceOptions {
  db?: PrismaClient;
  dryRun?: boolean;
}

export interface RegisterEuraxessSourceResult {
  dryRun: boolean;
  action: 'would_create' | 'would_update' | 'created' | 'updated';
  existingSourceId: string | null;
  definition: CreateSourceDefinitionInput;
  adapterConfig: EuraxessSourceConfig;
  feedUrl: string;
  source: Awaited<ReturnType<typeof createOrUpdateSourceDefinition>> | null;
}

/**
 * Idempotently registers or previews the EURAXESS RSS source definition.
 * Does not trigger ingestion or touch opportunities.
 */
export async function registerEuraxessSource(
  options: RegisterEuraxessSourceOptions = {},
): Promise<RegisterEuraxessSourceResult> {
  const db = options.db ?? defaultPrisma;
  const dryRun = options.dryRun ?? false;
  const { definition, adapterConfig, feedUrl } = buildEuraxessSourceDefinitionInput();

  const existing = await db.sourceDefinition.findUnique({
    where: { sourceKey: definition.sourceKey },
    select: { id: true },
  });

  if (dryRun) {
    return {
      dryRun: true,
      action: existing ? 'would_update' : 'would_create',
      existingSourceId: existing?.id ?? null,
      definition,
      adapterConfig,
      feedUrl,
      source: null,
    };
  }

  const source = await createOrUpdateSourceDefinition(definition, db);

  return {
    dryRun: false,
    action: existing ? 'updated' : 'created',
    existingSourceId: existing?.id ?? null,
    definition,
    adapterConfig,
    feedUrl,
    source,
  };
}
