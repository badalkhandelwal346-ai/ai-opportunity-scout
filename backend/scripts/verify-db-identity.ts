import '../src/config/env.js';
import { verifyTargetDatabaseReadiness } from '../src/config/targetIdentityCheck.js';
import { redactDatabaseErrorText } from '../src/config/testDatabase.js';

async function main(): Promise<void> {
  try {
    const result = await verifyTargetDatabaseReadiness(process.env);
    console.log(
      JSON.stringify({
        status:
          result.missingTables.length === 0 && result.failedMigrationsCount === 0
            ? 'READY'
            : 'INCOMPLETE_SCHEMA',
        ...result,
      }),
    );
    if (result.missingTables.length > 0 || result.failedMigrationsCount > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      `[db-verify-target] FAILED: ${redactDatabaseErrorText(error, 'Target verification error.')}`,
    );
    process.exitCode = 1;
  }
}

void main();
