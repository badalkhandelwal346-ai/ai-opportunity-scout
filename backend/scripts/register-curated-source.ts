import { prisma } from '../src/config/prisma.js';
import { registerCuratedSource } from '../src/ingestion/registry/curated.source.js';
import { AppError } from '../src/utils/appError.js';

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');

  try {
    const result = await registerCuratedSource({ db: prisma, dryRun });

    console.log(
      [
        `[curated-register] mode=${result.dryRun ? 'dry-run' : 'apply'}`,
        `action=${result.action}`,
        `sourceKey=${result.definition.sourceKey}`,
        `provider=${result.definition.provider}`,
        `enabled=${String(result.definition.enabled)}`,
        `manifestKey=${result.adapterConfig.manifestKey}`,
        `maxEntries=${result.adapterConfig.maxEntries}`,
        result.source ? `sourceId=${result.source.id}` : `existingSourceId=${result.existingSourceId ?? 'none'}`,
      ].join(' '),
    );
  } catch (error) {
    if (error instanceof AppError) {
      console.error(
        `[curated-register] FAILED (${error.statusCode} ${error.code}): ${error.message}`,
      );
    } else {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[curated-register] FAILED: ${message}`);
    }
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main();
