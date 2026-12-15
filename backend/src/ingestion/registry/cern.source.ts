import { prisma as defaultPrisma } from '../../config/prisma.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { createOrUpdateSourceDefinition } from '../../services/opportunity.service.js';
import {
  createSourceDefinitionSchema,
  type CreateSourceDefinitionInput,
} from '../../validators/opportunity.validator.js';
import {
  buildSmartRecruitersPostingsUrl,
  smartRecruitersSourceConfigSchema,
  type SmartRecruitersSourceConfig,
} from '../adapters/smartrecruiters.adapter.js';

export const CERN_SOURCE_KEY = 'sr-cern';

export const CERN_SOURCE_DEFINITION_INPUT: CreateSourceDefinitionInput = {
  sourceKey: CERN_SOURCE_KEY,
  name: 'CERN',
  provider: 'SMARTRECRUITERS',
  baseUrl: 'https://api.smartrecruiters.com/v1/companies',
  boardUrl: 'https://careers.smartrecruiters.com/CERN',
  // Keep enabled=false until a scheduled ingestion runner exists.
  enabled: false,
  pollIntervalMinutes: 360,
  config: {
    companyIdentifier: 'CERN',
    organizationName: 'CERN',
    includeOtherRoles: false,
    pageSize: 100,
    maxPages: 5,
  },
};

export interface ValidatedCernSourceConfig {
  definition: CreateSourceDefinitionInput;
  adapterConfig: SmartRecruitersSourceConfig;
  postingsUrl: string;
}

export function buildCernSourceDefinitionInput(): ValidatedCernSourceConfig {
  const definition = createSourceDefinitionSchema.parse(CERN_SOURCE_DEFINITION_INPUT);
  const adapterConfig = smartRecruitersSourceConfigSchema.parse(definition.config);
  const postingsUrl = buildSmartRecruitersPostingsUrl(adapterConfig, definition.baseUrl);
  return {
    definition,
    adapterConfig,
    postingsUrl,
  };
}

export interface RegisterCernSourceOptions {
  db?: PrismaClient;
  dryRun?: boolean;
}

export interface RegisterCernSourceResult {
  dryRun: boolean;
  action: 'would_create' | 'would_update' | 'created' | 'updated';
  existingSourceId: string | null;
  definition: CreateSourceDefinitionInput;
  adapterConfig: SmartRecruitersSourceConfig;
  postingsUrl: string;
  source: Awaited<ReturnType<typeof createOrUpdateSourceDefinition>> | null;
}

/**
 * Idempotently registers or previews the CERN SmartRecruiters source definition.
 * Does not execute ingestion or modify opportunity records.
 */
export async function registerCernSource(
  options: RegisterCernSourceOptions = {},
): Promise<RegisterCernSourceResult> {
  const db = options.db ?? defaultPrisma;
  const dryRun = options.dryRun ?? false;
  const { definition, adapterConfig, postingsUrl } = buildCernSourceDefinitionInput();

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
      postingsUrl,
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
    postingsUrl,
    source,
  };
}
