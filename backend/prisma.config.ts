import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'prisma/config';
import {
  buildPrismaMigrationConfig,
  loadDotEnvIntoObjectWithoutOverride,
  resolveMigrationEnvFilePath,
} from './src/config/migrationDatabase.js';

const configDir = path.dirname(fileURLToPath(import.meta.url));
const envFilePath = resolveMigrationEnvFilePath(configDir);
if (envFilePath) {
  loadDotEnvIntoObjectWithoutOverride(envFilePath, process.env);
}

export default defineConfig(buildPrismaMigrationConfig(process.env, process.argv));
