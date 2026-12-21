import { createApp } from './app.js';
import { getEnv, parseAdminEmails } from './config/env.js';
import { prisma } from './config/prisma.js';

async function startServer(): Promise<void> {
  const env = getEnv();

  await prisma.$queryRaw`SELECT 1`;
  console.log('Connected to Neon PostgreSQL database.');

  const app = createApp({
    frontendUrl: env.FRONTEND_URL,
    publicBackendUrl: env.PUBLIC_BACKEND_URL,
    nodeEnv: env.NODE_ENV,
    trustedProxyHops: env.TRUSTED_PROXY_HOPS,
    jwtSecret: env.JWT_SECRET,
    jwtExpiresIn: env.JWT_EXPIRES_IN,
    cookieName: env.AUTH_COOKIE_NAME,
    adminEmails: parseAdminEmails(env.ADMIN_EMAILS),
  });
  const server = app.listen(env.PORT, () => {
    console.log(
      `Backend listening on http://localhost:${env.PORT} (env=${env.NODE_ENV}, cors=${env.FRONTEND_URL})`,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

startServer().catch(async (error) => {
  const message = error instanceof Error ? error.message : 'Unknown startup error';
  console.error(`Backend startup failed: ${message}`);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
