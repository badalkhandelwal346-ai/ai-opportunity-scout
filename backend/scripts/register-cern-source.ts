import { prisma } from '../src/config/prisma.js';
import { registerCernSource } from '../src/ingestion/registry/cern.source.js';
import { AppError } from '../src/utils/appError.js';

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');

  try {
    const result = await registerCernSource({ db: prisma, dryRun });

    console.log(
      [
        `[cern-register] mode=${result.dryRun ? 'dry-run' : 'apply'}`,
        `action=${result.action}`,
        `sourceKey=${result.definition.sourceKey}`,
        `provider=${result.definition.provider}`,
        `companyIdentifier=${result.adapterConfig.companyIdentifier}`,
        `enabled=${String(result.definition.enabled)}`,
        `pageSize=${result.adapterConfig.pageSize}`,
        `maxPages=${result.adapterConfig.maxPages}`,
        `endpoint=${result.postingsUrl}`,
        result.source ? `sourceId=${result.source.id}` : `existingSourceId=${result.existingSourceId ?? 'none'}`,
      ].join(' '),
    );
  } catch (error) {
    if (error instanceof AppError) {
      console.error(`[cern-register] FAILED (${error.statusCode} ${error.code}): ${error.message}`);
    } else {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[cern-register] FAILED: ${message}`);
    }
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main();
