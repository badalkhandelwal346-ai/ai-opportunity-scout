import { PrismaNeon } from '@prisma/adapter-neon';
import { PrismaClient } from '../generated/prisma/client.js';
import { getEnv } from './env.js';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

export function createPrismaClient(connectionString = getEnv().DATABASE_URL): PrismaClient {
  const adapter = new PrismaNeon(
    {
      connectionString,
      connectionTimeoutMillis: 15000,
    },
    {
      onPoolError: (err) => {
        console.error(`[neon-pool] ${err.message}`);
      },
      onConnectionError: (err) => {
        console.error(`[neon-connection] ${err.message}`);
      },
    },
  );
  return new PrismaClient({ adapter });
}

export const prisma: PrismaClient =
  globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
