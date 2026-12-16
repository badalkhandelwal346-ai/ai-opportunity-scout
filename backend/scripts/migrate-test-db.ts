import { redactDatabaseErrorText } from '../src/config/testDatabase.js';
import {
  runIsolatedTestMigrations,
  TestMigrationExecutionError,
} from '../src/config/testMigrationRunner.js';
import { AppError } from '../src/utils/appError.js';

async function main(): Promise<void> {
  try {
    const result = await runIsolatedTestMigrations();
    console.log(
      [
        '[test-migrate] Isolated Prisma migration deploy succeeded:',
        `branch=${result.identity.branchName}`,
        `endpoint=${result.identity.endpointId}`,
        `database=${result.identity.databaseName}`,
        `verificationSource=${result.identity.verificationSource}`,
        `targetDirect=${result.identity.directRedactedUrl}`,
      ].join(' '),
    );
  } catch (error) {
    if (error instanceof TestMigrationExecutionError) {
      console.error(`[test-migrate] FAILED (${error.code}): ${error.message}`);
      process.exitCode = error.exitCode;
      return;
    }

    if (error instanceof AppError) {
      console.error(
        `[test-migrate] BLOCKED (${error.statusCode} ${error.code}): ${error.message}`,
      );
      process.exitCode = 1;
      return;
    }

    console.error(
      `[test-migrate] FAILED: ${redactDatabaseErrorText(error, 'Unexpected migration runner error.')}`,
    );
    process.exitCode = 1;
  }
}

void main();
