import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type MigrationSafetyFindingSeverity = 'error' | 'warning';

export interface MigrationSafetyFinding {
  migrationName: string;
  filePath: string;
  severity: MigrationSafetyFindingSeverity;
  code:
    | 'INVALID_MIGRATION_LOCK'
    | 'MISSING_MIGRATION_SQL'
    | 'UNSORTED_MIGRATION_PREFIX'
    | 'UNGUARDED_DROP_TABLE'
    | 'UNGUARDED_DROP_COLUMN'
    | 'UNGUARDED_TRUNCATE'
    | 'UNGUARDED_DELETE_ALL'
    | 'UNGUARDED_DROP_SCHEMA_OR_DB';
  line: number;
  message: string;
}

export interface AuditMigrationsResult {
  migrationsDir: string;
  migrationCount: number;
  checkedFiles: string[];
  findings: MigrationSafetyFinding[];
  ok: boolean;
}

const DESTRUCTIVE_ALLOW_MARKER = '-- migration-safety: allow-destructive';

const DESTRUCTIVE_RULES: Array<{
  pattern: RegExp;
  code: MigrationSafetyFinding['code'];
  description: string;
}> = [
  {
    pattern: /\bDROP\s+TABLE\b/i,
    code: 'UNGUARDED_DROP_TABLE',
    description: 'DROP TABLE detected without explicit "-- migration-safety: allow-destructive" justification.',
  },
  {
    pattern: /\bDROP\s+COLUMN\b/i,
    code: 'UNGUARDED_DROP_COLUMN',
    description: 'DROP COLUMN detected without explicit "-- migration-safety: allow-destructive" justification.',
  },
  {
    pattern: /\bTRUNCATE\s+(?:TABLE\s+)?["`\w.]+/i,
    code: 'UNGUARDED_TRUNCATE',
    description: 'TRUNCATE detected without explicit "-- migration-safety: allow-destructive" justification.',
  },
  {
    pattern: /\bDROP\s+(?:SCHEMA|DATABASE)\b/i,
    code: 'UNGUARDED_DROP_SCHEMA_OR_DB',
    description: 'DROP SCHEMA/DATABASE detected without explicit "-- migration-safety: allow-destructive" justification.',
  },
  {
    pattern: /^\s*DELETE\s+FROM\b(?![\s\S]*\bWHERE\b)/im,
    code: 'UNGUARDED_DELETE_ALL',
    description: 'DELETE FROM without WHERE clause detected without justification.',
  },
];

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_DIR = path.resolve(currentDir, '../../prisma/migrations');

/**
 * Strips SQL comments line-by-line while preserving line indices for reporting, returning
 * whether each line is preceded or tagged with an explicit destructive override marker.
 */
export function auditMigrationSqlContent(
  migrationName: string,
  filePath: string,
  sqlContent: string,
): MigrationSafetyFinding[] {
  const findings: MigrationSafetyFinding[] = [];
  const lines = sqlContent.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('--')) {
      continue;
    }

    const prevLine = idx > 0 ? (lines[idx - 1] ?? '') : '';
    const hasOverride =
      rawLine.includes(DESTRUCTIVE_ALLOW_MARKER) ||
      prevLine.includes(DESTRUCTIVE_ALLOW_MARKER);

    if (hasOverride) {
      continue;
    }

    for (const rule of DESTRUCTIVE_RULES) {
      if (rule.pattern.test(rawLine)) {
        findings.push({
          migrationName,
          filePath,
          severity: 'error',
          code: rule.code,
          line: idx + 1,
          message: rule.description,
        });
      }
    }
  }

  return findings;
}

/**
 * Runs offline, non-destructive static safety checks across Prisma migrations on disk.
 */
export function auditPrismaMigrationsDirectory(
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): AuditMigrationsResult {
  const findings: MigrationSafetyFinding[] = [];
  const checkedFiles: string[] = [];

  const lockFilePath = path.join(migrationsDir, 'migration_lock.toml');
  if (!fs.existsSync(lockFilePath)) {
    findings.push({
      migrationName: 'migration_lock.toml',
      filePath: lockFilePath,
      severity: 'error',
      code: 'INVALID_MIGRATION_LOCK',
      line: 1,
      message: 'Missing migration_lock.toml in Prisma migrations directory.',
    });
  } else {
    const lockContent = fs.readFileSync(lockFilePath, 'utf8');
    if (!/provider\s*=\s*"postgresql"/.test(lockContent)) {
      findings.push({
        migrationName: 'migration_lock.toml',
        filePath: lockFilePath,
        severity: 'error',
        code: 'INVALID_MIGRATION_LOCK',
        line: 1,
        message: 'migration_lock.toml must lock provider = "postgresql".',
      });
    }
  }

  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  let previousTimestamp = '';
  for (const dirName of entries) {
    const prefixMatch = dirName.match(/^(\d{14})_/);
    if (!prefixMatch) {
      findings.push({
        migrationName: dirName,
        filePath: path.join(migrationsDir, dirName),
        severity: 'warning',
        code: 'UNSORTED_MIGRATION_PREFIX',
        line: 1,
        message: `Migration folder "${dirName}" does not begin with a 14-digit timestamp prefix.`,
      });
    } else {
      const ts = prefixMatch[1]!;
      if (previousTimestamp && ts < previousTimestamp) {
        findings.push({
          migrationName: dirName,
          filePath: path.join(migrationsDir, dirName),
          severity: 'warning',
          code: 'UNSORTED_MIGRATION_PREFIX',
          line: 1,
          message: `Migration timestamp ${ts} is out of chronological order.`,
        });
      }
      previousTimestamp = ts;
    }

    const migrationSqlPath = path.join(migrationsDir, dirName, 'migration.sql');
    if (!fs.existsSync(migrationSqlPath)) {
      findings.push({
        migrationName: dirName,
        filePath: migrationSqlPath,
        severity: 'error',
        code: 'MISSING_MIGRATION_SQL',
        line: 1,
        message: `Migration directory "${dirName}" is missing migration.sql.`,
      });
      continue;
    }

    checkedFiles.push(migrationSqlPath);
    const sqlContent = fs.readFileSync(migrationSqlPath, 'utf8');
    findings.push(...auditMigrationSqlContent(dirName, migrationSqlPath, sqlContent));
  }

  const hasErrors = findings.some((f) => f.severity === 'error');
  return {
    migrationsDir,
    migrationCount: entries.length,
    checkedFiles,
    findings,
    ok: !hasErrors,
  };
}
