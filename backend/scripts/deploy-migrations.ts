import {
  MigrationConfigurationError,
  redactMigrationErrorText,
} from '../src/config/migrationDatabase.js';
import {
  MigrationExecutionError,
  type PrismaMigrationMode,
  runPrismaMigrations,
} from '../src/config/migrationRunner.js';

function parseCliArguments(argv: readonly string[]): {
  mode: PrismaMigrationMode;
  extraArgs: string[];
} {
  const args = argv.slice(2);
  if (args[0] === '--dev') {
    return {
      mode: 'dev',
      extraArgs: args.slice(1),
    };
  }

  return {
    mode: 'deploy',
    extraArgs: args,
  };
}

async function main(): Promise<void> {
  const { mode, extraArgs } = parseCliArguments(process.argv);

  try {
    const result = await runPrismaMigrations({
      mode,
      extraArgs,
    });
    console.log(
      [
        `[db-migrate] Prisma migrate ${result.mode} succeeded:`,
        `endpoint=${result.config.endpointId}`,
        `database=${result.config.databaseName}`,
        `targetDirect=${result.config.redactedUrl}`,
      ].join(' '),
    );
  } catch (error) {
    if (error instanceof MigrationConfigurationError) {
      console.error(`[db-migrate] BLOCKED (${error.code}): ${error.message}`);
      process.exitCode = 1;
      return;
    }

    if (error instanceof MigrationExecutionError) {
      console.error(`[db-migrate] FAILED (${error.code}): ${error.message}`);
      process.exitCode = error.exitCode;
      return;
    }

    console.error(
      `[db-migrate] FAILED: ${redactMigrationErrorText(error, 'Unexpected migration error.')}`,
    );
    process.exitCode = 1;
  }
}

void main();
