import { getEnv } from './config/env.js';
import { prisma } from './config/prisma.js';
import { createIngestionWorker } from './services/ingestionScheduler.service.js';

async function startWorkerProcess(): Promise<void> {
  const env = getEnv();

  if (!env.INGESTION_WORKER_ENABLED) {
    console.log(
      '[ingestion-worker] Worker disabled (INGESTION_WORKER_ENABLED=false); scheduler not started.',
    );
    return;
  }

  await prisma.$queryRaw`SELECT 1`;
  console.log('[ingestion-worker] Connected to Neon PostgreSQL database.');

  const worker = createIngestionWorker({
    db: prisma,
    enabled: env.INGESTION_WORKER_ENABLED,
    pollIntervalMs: env.INGESTION_WORKER_POLL_INTERVAL_MS,
    batchLimit: env.INGESTION_WORKER_BATCH_LIMIT,
    concurrency: env.INGESTION_WORKER_CONCURRENCY,
    deadlineExpirationIntervalMs: env.INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS,
    leaseDurationMs: env.INGESTION_LEASE_DURATION_MS,
    heartbeatIntervalMs: env.INGESTION_HEARTBEAT_INTERVAL_MS,
    keepEventLoopAlive: true,
  });

  await worker.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[ingestion-worker] Received ${signal}, stopping worker...`);
    await worker.stop();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

startWorkerProcess().catch(async (error) => {
  const message = error instanceof Error ? error.message : 'Unknown worker startup error';
  console.error(`[ingestion-worker] Startup failed: ${message}`);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
