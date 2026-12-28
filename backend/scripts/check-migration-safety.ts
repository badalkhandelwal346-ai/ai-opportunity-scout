import {
  auditPrismaMigrationsDirectory,
  DEFAULT_MIGRATIONS_DIR,
} from '../src/config/migrationSafety.js';

function main(): void {
  const customDir = process.argv[2];
  const targetDir = customDir ? customDir : DEFAULT_MIGRATIONS_DIR;
  const result = auditPrismaMigrationsDirectory(targetDir);

  console.log(
    `[migration-audit] Audited ${result.migrationCount} migration(s) (${result.checkedFiles.length} SQL files) in ${result.migrationsDir}.`,
  );

  for (const finding of result.findings) {
    const prefix = finding.severity === 'error' ? 'ERROR' : 'WARN';
    console.error(
      `[migration-audit] ${prefix} (${finding.code}) ${finding.migrationName}:${finding.line} - ${finding.message}`,
    );
  }

  if (!result.ok) {
    process.exitCode = 1;
    return;
  }

  console.log('[migration-audit] PASS: Zero unguarded destructive migration findings.');
}

main();
