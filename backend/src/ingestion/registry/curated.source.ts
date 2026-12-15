import { prisma as defaultPrisma } from '../../config/prisma.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { createOrUpdateSourceDefinition } from '../../services/opportunity.service.js';
import {
  createSourceDefinitionSchema,
  type CreateSourceDefinitionInput,
} from '../../validators/opportunity.validator.js';
import {
  curatedManifestSourceConfigSchema,
  type CuratedManifestSourceConfig,
} from '../adapters/curated-manifest.adapter.js';
import { DEFAULT_CURATED_MANIFEST_KEY } from '../manifests/index.js';

export const CURATED_SOURCE_KEY = 'curated-programmes-v1';

export const CURATED_SOURCE_DEFINITION_INPUT: CreateSourceDefinitionInput = {
  sourceKey: CURATED_SOURCE_KEY,
  name: 'Curated India & International Fellowships',
  provider: 'CURATED_PROGRAM',
  baseUrl: null,
  boardUrl: null,
  enabled: false,
  pollIntervalMinutes: 1440,
  config: {
    manifestKey: DEFAULT_CURATED_MANIFEST_KEY,
    maxEntries: 200,
    includeClosedOrExpired: true,
  },
};

export interface ValidatedCuratedSourceConfig {
  definition: CreateSourceDefinitionInput;
  adapterConfig: CuratedManifestSourceConfig;
}

export function buildCuratedSourceDefinitionInput(): ValidatedCuratedSourceConfig {
  const definition = createSourceDefinitionSchema.parse(CURATED_SOURCE_DEFINITION_INPUT);
  const adapterConfig = curatedManifestSourceConfigSchema.parse(definition.config);
  return {
    definition,
    adapterConfig,
  };
}

export interface RegisterCuratedSourceOptions {
  db?: PrismaClient;
  dryRun?: boolean;
}

export interface RegisterCuratedSourceResult {
  dryRun: boolean;
  action: 'would_create' | 'would_update' | 'created' | 'updated';
  existingSourceId: string | null;
  definition: CreateSourceDefinitionInput;
  adapterConfig: CuratedManifestSourceConfig;
  source: Awaited<ReturnType<typeof createOrUpdateSourceDefinition>> | null;
}

/**
 * Idempotently registers or previews the curated manifest SourceDefinition.
 * Does not execute ingestion or touch opportunities.
 */
export async function registerCuratedSource(
  options: RegisterCuratedSourceOptions = {},
): Promise<RegisterCuratedSourceResult> {
  const db = options.db ?? defaultPrisma;
  const dryRun = options.dryRun ?? false;
  const { definition, adapterConfig } = buildCuratedSourceDefinitionInput();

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
    source,
  };
}
