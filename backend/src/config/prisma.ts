import { PrismaNeon } from '@prisma/adapter-neon';
import { PrismaClient } from '../generated/prisma/client.js';
import { serializeSafeError } from '../utils/redaction.js';
import { getEnv } from './env.js';
import { defaultApiLogger, type StructuredLogger } from './logger.js';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

export interface CreatePrismaClientOptions {
  logger?: Pick<StructuredLogger, 'error'>;
}

export function createPrismaClient(
  connectionString = getEnv().DATABASE_URL,
  options: CreatePrismaClientOptions = {},
): PrismaClient {
  const logger = options.logger ?? defaultApiLogger;
  const adapter = new PrismaNeon(
    {
      connectionString,
      connectionTimeoutMillis: 15000,
    },
    {
      onPoolError: (err) => {
        logger.error('prisma.pool.error', {
          error: serializeSafeError(err, { includeStack: true }),
        });
      },
      onConnectionError: (err) => {
        logger.error('prisma.connection.error', {
          error: serializeSafeError(err, { includeStack: true }),
        });
      },
    },
  );
  return new PrismaClient({ adapter });
}

let cachedDefaultPrisma: PrismaClient | undefined;

export function getDefaultPrismaClient(): PrismaClient {
  if (cachedDefaultPrisma) {
    return cachedDefaultPrisma;
  }

  if (globalForPrisma.prisma) {
    cachedDefaultPrisma = globalForPrisma.prisma;
    return cachedDefaultPrisma;
  }

  const client = createPrismaClient();
  cachedDefaultPrisma = client;
  if (process.env.NODE_ENV !== 'production') {
    globalForPrisma.prisma = client;
  }
  return client;
}

/**
 * Lazily resolved default application Prisma client.
 * Deferring instantiation until property access prevents modules that only accept `db` via DI
 * from constructing a development database pool merely by being imported in isolated tests.
 */
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop, _receiver) {
    const client = getDefaultPrismaClient();
    const value = Reflect.get(client, prop, client);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});
